'use strict';

const Bet = require('../models/Bet');
const Match = require('../models/Match');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const redisCache = require('./upstashRedisCache');
const userCreationPipeline = require('./userCreationPipeline');
const { generateFinalSheet } = require('./finalSheetEngine');
const { getAllDescendants } = require('./hierarchyHelper');
const { getExposureGroup, computeGroupExposure } = require('./exposureEngine');

const REPORT_TYPES = [
  'COMMISSION_SHARE',
  'PLATFORM_COMMISSION',
  'BOOK_SHARE',
  'SETTLEMENT',
  'CASH_DEPOSIT',
  'CASH_WITHDRAWAL',
  'LOAD_BALANCE',
  'WITHDRAW',
];

const REPORT_CACHE_TTL_MS = 5 * 60 * 1000;
const DOWNLINE_ACCOUNTS_TTL_MS = 5 * 60 * 1000;
const ADMIN_ROLES = new Set(['superadmin', 'admin', 'supermaster', 'master']);

function buildReportKey(kind, username, params = {}) {
  const userKey = String(username || '').toLowerCase().trim();
  const reportType = String(params.reportType || (kind === 'daily-report' ? 'daily' : 'all')).toLowerCase();
  const dateKey =
    params.date ||
    params.month ||
    params.year ||
    (params.startDate && params.endDate ? `${params.startDate}_${params.endDate}` : 'default');
  return `v2:${userKey}:${kind}:${reportType}:${dateKey}`;
}

function buildFinalSheetDateFilter(params = {}) {
  const { date, month, year, reportType, startDate: sDate, endDate: eDate } = params;
  if (reportType === 'monthly' && month) {
    const [y, m] = String(month).split('-').map(Number);
    return { $gte: new Date(y, m - 1, 1, 0, 0, 0, 0), $lte: new Date(y, m, 0, 23, 59, 59, 999) };
  }
  if (reportType === 'yearly' && year) {
    const y = parseInt(year, 10);
    return { $gte: new Date(y, 0, 1, 0, 0, 0, 0), $lte: new Date(y, 11, 31, 23, 59, 59, 999) };
  }
  if (reportType === 'range' && sDate && eDate) {
    const [sy, sm, sd] = String(sDate).split('-').map(Number);
    const [ey, em, ed] = String(eDate).split('-').map(Number);
    return { $gte: new Date(sy, sm - 1, sd, 0, 0, 0, 0), $lte: new Date(ey, em - 1, ed, 23, 59, 59, 999) };
  }
  if (reportType === 'daily' && date) {
    const [y, m, d] = String(date).split('-').map(Number);
    return { $gte: new Date(y, m - 1, d, 0, 0, 0, 0), $lte: new Date(y, m - 1, d, 23, 59, 59, 999) };
  }
  return null;
}

function buildDailyReportDateRange(params = {}) {
  const { date, month, year, reportType = 'daily' } = params;
  if (reportType === 'all') {
    return { startDate: new Date(0), endDate: new Date(9999, 11, 31, 23, 59, 59, 999) };
  }
  if (reportType === 'monthly' && month) {
    const [y, m] = String(month).split('-').map(Number);
    return { startDate: new Date(y, m - 1, 1, 0, 0, 0, 0), endDate: new Date(y, m, 0, 23, 59, 59, 999) };
  }
  if (reportType === 'yearly' && year) {
    const y = parseInt(year, 10);
    return { startDate: new Date(y, 0, 1, 0, 0, 0, 0), endDate: new Date(y, 11, 31, 23, 59, 59, 999) };
  }
  if (reportType === 'range' && params.startDate && params.endDate) {
    const [sy, sm, sd] = String(params.startDate).split('-').map(Number);
    const [ey, em, ed] = String(params.endDate).split('-').map(Number);
    return { startDate: new Date(sy, sm - 1, sd, 0, 0, 0, 0), endDate: new Date(ey, em - 1, ed, 23, 59, 59, 999) };
  }
  if (date) {
    const [y, m, d] = String(date).split('-').map(Number);
    return { startDate: new Date(y, m - 1, d, 0, 0, 0, 0), endDate: new Date(y, m - 1, d, 23, 59, 59, 999) };
  }
  const startDate = new Date();
  startDate.setHours(0, 0, 0, 0);
  const endDate = new Date();
  endDate.setHours(23, 59, 59, 999);
  return { startDate, endDate };
}

async function buildSharesMap(txs, descendants = []) {
  const sharesMap = {};
  const byUsername = new Map();
  for (const d of descendants) {
    if (d?.username) byUsername.set(d.username, d);
  }
  const missingNames = [];
  const uniqueUsernames = [...new Set(txs.map((tx) => tx.downline || tx.bettor).filter(Boolean))];
  for (const uname of uniqueUsernames) {
    const known = byUsername.get(uname);
    if (known) {
      sharesMap[uname] = { role: known.role, share: known.share || 0 };
    } else {
      missingNames.push(uname);
    }
  }
  if (missingNames.length > 0) {
    const users = await User.find({ username: { $in: missingNames } }).select('username role share').lean();
    for (const u of users) {
      sharesMap[u.username] = { role: u.role, share: u.share || 0 };
    }
  }
  return sharesMap;
}

async function computeDirectBettorExposureMap(currentUser, descendants) {
  const directBettors = (descendants || [])
    .filter((u) => u && u.role === 'user' && u.parentId && u.parentId.toString() === currentUser._id.toString())
    .map((u) => u.username)
    .filter(Boolean);

  const bettorExposureMap = {};
  if (directBettors.length === 0) return bettorExposureMap;

  const activeBets = await Bet.find({
    userId: { $in: directBettors },
    status: { $in: ['MATCHED', 'matched', 'pending', 'OPEN', 'open', 'unmatched'] },
  }).lean();
  if (activeBets.length === 0) return bettorExposureMap;

  const activeMatchIds = [...new Set(activeBets.map((b) => b.matchId).filter(Boolean))];
  const matchDocs = activeMatchIds.length > 0
    ? await Match.find({ matchId: { $in: activeMatchIds } })
        .select('matchId teamA teamB isTestMatch backOddsDraw bookmakerBackDraw')
        .lean()
    : [];
  const matchMap = {};
  for (const m of matchDocs) matchMap[String(m.matchId)] = m;

  const byUserGroups = {};
  const openLockedByUser = {};
  for (const b of activeBets) {
    const uname = b.userId;
    const stLower = String(b.status || '').toLowerCase();
    if (stLower === 'open' || stLower === 'unmatched') {
      openLockedByUser[uname] = (openLockedByUser[uname] || 0) + Math.max(0, Number(b.lockedAmount || 0));
    } else {
      const mDoc = matchMap[String(b.matchId)] || null;
      const grp = b.exposureGroup || getExposureGroup(b.matchId, b.marketType, b.runner, mDoc);
      const fullKey = `${b.matchId}::${grp}`;
      if (!byUserGroups[uname]) byUserGroups[uname] = {};
      if (!byUserGroups[uname][fullKey]) byUserGroups[uname][fullKey] = { grp, mDoc, bets: [] };
      byUserGroups[uname][fullKey].bets.push(b);
    }
  }

  for (const uname of directBettors) {
    let totalExp = openLockedByUser[uname] || 0;
    const userGroups = byUserGroups[uname] || {};
    for (const entry of Object.values(userGroups)) {
      totalExp += computeGroupExposure(entry.bets, entry.grp, entry.mDoc);
    }
    bettorExposureMap[uname] = Math.round(totalExp * 100) / 100;
  }

  return bettorExposureMap;
}

async function getCachedFinalSheet(currentUser, params = {}, options = {}) {
  const key = buildReportKey('final-sheet', currentUser.username, params);
  if (!options.forceRefresh) {
    const cached = await redisCache.getReportData(key).catch(() => null);
    if (cached) return { ...cached, fromCache: true };
  }

  const descendants = await getAllDescendants(currentUser._id, '_id username role share parentId status walletBalance credit');
  const allowedUsernames = [currentUser.username, ...descendants.map((d) => d.username)];
  const query = {
    $or: [
      { userId: { $in: allowedUsernames } },
      { downline: { $in: allowedUsernames } },
    ],
    type: { $in: REPORT_TYPES },
  };
  const dateFilter = buildFinalSheetDateFilter(params);
  if (dateFilter) query.createdAt = dateFilter;

  const [txs, bettorExposureMap] = await Promise.all([
    Transaction.find(query).sort({ createdAt: -1 }).lean(),
    dateFilter ? Promise.resolve({}) : computeDirectBettorExposureMap(currentUser, descendants),
  ]);
  const [finalSheetData, sharesMap] = await Promise.all([
    generateFinalSheet(currentUser, txs, false, {
      allUsersInDb: descendants,
      bettorExposureMap,
      isDateFiltered: Boolean(dateFilter),
    }),
    buildSharesMap(txs, descendants),
  ]);

  const payload = { ...finalSheetData, sharesMap };
  redisCache.setReportData(key, payload, REPORT_CACHE_TTL_MS).catch(() => {});
  return payload;
}

async function getCachedDailyReport(currentUser, params = {}, options = {}) {
  const effectiveParams = { ...params, reportType: params.reportType || 'daily' };
  const key = buildReportKey('daily-report', currentUser.username, effectiveParams);
  if (!options.forceRefresh) {
    const cached = await redisCache.getReportData(key).catch(() => null);
    if (cached) return { ...cached, fromCache: true };
  }

  const descendants = await getAllDescendants(currentUser._id, '_id username role share parentId status');
  const allowedUsernames = [currentUser.username, ...descendants.map((d) => d.username)];
  const { startDate, endDate } = buildDailyReportDateRange(effectiveParams);
  const query = {
    $or: [
      { userId: { $in: allowedUsernames } },
      { downline: { $in: allowedUsernames } },
    ],
    type: { $in: REPORT_TYPES },
    createdAt: { $gte: startDate, $lte: endDate },
  };

  const txs = await Transaction.find(query).sort({ createdAt: -1 }).lean();
  const [finalSheetData, sharesMap] = await Promise.all([
    generateFinalSheet(currentUser, txs, true, { allUsersInDb: descendants }),
    buildSharesMap(txs, descendants),
  ]);

  const payload = { ...finalSheetData, sharesMap };
  redisCache.setReportData(key, payload, REPORT_CACHE_TTL_MS).catch(() => {});
  return payload;
}

async function warmFastDownlineAccounts(targetParent) {
  if (!targetParent?._id) return null;
  const targetParentIdStr = targetParent._id.toString();
  const existing = await redisCache.getDownlineAccounts(targetParentIdStr).catch(() => null);
  if (existing) return existing;

  const [dbUsers, pendingChildren] = await Promise.all([
    User.find({ parentId: targetParent._id })
      .select('_id username role status share allowSettlement parentId createdAt')
      .sort({ createdAt: -1 })
      .lean(),
    userCreationPipeline.getPendingChildren(targetParent._id),
  ]);

  const seenUsernames = new Set(dbUsers.map((u) => String(u.username || '').toLowerCase()));
  const mergedPending = (pendingChildren || [])
    .filter((p) => p && p.username && !seenUsernames.has(String(p.username).toLowerCase()))
    .map((p) => ({
      _id: p._id?.toString ? p._id.toString() : p._id,
      username: p.username,
      role: p.role,
      status: p.status || 'active',
      share: p.share || 0,
      allowSettlement: p.allowSettlement !== false,
      downlineCount: 0,
      createdAt: p.createdAt,
    }));

  const allUsers = [...mergedPending, ...dbUsers];
  const userIds = allUsers.map((u) => u._id).filter(Boolean);
  const counts = userIds.length > 0
    ? await User.aggregate([
        { $match: { parentId: { $in: userIds } } },
        { $group: { _id: '$parentId', count: { $sum: 1 } } },
      ])
    : [];
  const countMap = {};
  for (const c of counts) countMap[c._id.toString()] = c.count;

  const fastPayload = {
    balancesIncluded: false,
    users: allUsers.map((u) => ({
      _id: u._id?.toString ? u._id.toString() : u._id,
      username: u.username,
      role: u.role,
      status: u.status || 'active',
      share: u.share || 0,
      allowSettlement: u.allowSettlement !== false,
      downlineCount: countMap[String(u._id)] || 0,
      createdAt: u.createdAt,
    })),
    parentInfo: {
      username: targetParent.username,
      role: targetParent.role,
      _id: targetParent._id,
      share: targetParent.share || 0,
      credit: 0,
      creditReceived: 0,
      walletBalance: 0,
      clientPL: 0,
      balanceUpline: 0,
      sharePL: 0,
      plDownline: 0,
      availableBalance: 0,
    },
    breadcrumbs: [{
      username: targetParent.username,
      role: targetParent.role,
      _id: targetParent._id.toString(),
    }],
  };

  redisCache.setDownlineAccounts(targetParentIdStr, fastPayload, DOWNLINE_ACCOUNTS_TTL_MS).catch(() => {});
  return fastPayload;
}

/**
 * Background workspace pre-warmer: runs immediately after login so Accounts, Final Sheet,
 * and Today's Daily Report are already hot in Redis/L1 when the dashboard opens.
 */
async function warmAdminWorkspace(userDoc) {
  try {
    if (!userDoc || !ADMIN_ROLES.has(userDoc.role) || User.db?.readyState !== 1) return;
    const today = new Date().toISOString().split('T')[0];
    await Promise.allSettled([
      warmFastDownlineAccounts(userDoc),
      getCachedFinalSheet(userDoc, { reportType: 'all' }),
      getCachedDailyReport(userDoc, { reportType: 'daily', date: today }),
    ]);
  } catch (err) {
    console.warn('[ReportCache] Workspace pre-warm notice:', err.message);
  }
}

module.exports = {
  buildReportKey,
  getCachedFinalSheet,
  getCachedDailyReport,
  warmFastDownlineAccounts,
  warmAdminWorkspace,
};
