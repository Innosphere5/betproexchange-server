const User = require('../models/User');

/**
 * Generate a normalized Final Sheet or Daily Report data structure.
 * @param {Object} currentUser - The user who is viewing the report.
 * @param {Array} txs - The list of transactions to process.
 * @param {Boolean} isDailyReport - Whether this is for Daily Report (P/L only) or Final Sheet (cumulative with cash).
 * @returns {Object} { viewer, greenEntries, redEntries, totalGreen, totalRed, netAmount, platformFee, masterInfo }
 */
async function generateFinalSheet(currentUser, txs, isDailyReport = false, preloaded = null) {
  const PLATFORM_FEE_RATE = 0.015; // 1.5% platform fee

  const USER_PROJECTION = '_id username role share parentId status walletBalance credit';
  const bettorExposureMap = preloaded?.bettorExposureMap || {};
  const isDateFiltered = Boolean(preloaded?.isDateFiltered);
  let allUsersInDb = Array.isArray(preloaded?.allUsersInDb) ? preloaded.allUsersInDb : null;
  let uniqueUsersInDb = Array.isArray(preloaded?.uniqueUsersInDb) ? preloaded.uniqueUsersInDb : null;

  const VIRTUAL_ACCOUNTS = new Set(['cash', 'BOOK', 'PLATFORM', 'PLATFORM FEE']);
  if (!allUsersInDb) {
    const uniqueBettorNames = [...new Set(txs.map(tx => tx.bettor).filter(Boolean))];
    const uniqueUsernamesFromTxs = [...new Set(txs.map(tx => tx.downline || tx.bettor).filter(n => n && !VIRTUAL_ACCOUNTS.has(n)))];
    const allUsernamesToLoad = [...new Set([...uniqueBettorNames, ...uniqueUsernamesFromTxs, currentUser.username])];

    uniqueUsersInDb = await User.find({ username: { $in: allUsernamesToLoad } }).select(USER_PROJECTION).lean();

    allUsersInDb = [];
    let parentsToFetch = [currentUser._id];
    while (parentsToFetch.length > 0) {
      const children = await User.find({ parentId: { $in: parentsToFetch } }).select(USER_PROJECTION).lean();
      if (!children || children.length === 0) break;
      allUsersInDb.push(...children);
      parentsToFetch = children.map(c => c._id);
    }
  } else if (!uniqueUsersInDb) {
    const loadedNames = new Set(allUsersInDb.map((u) => u?.username).filter(Boolean));
    loadedNames.add(currentUser.username);
    const missingNames = [...new Set(
      txs.map(tx => tx.downline || tx.bettor).filter(n => n && !VIRTUAL_ACCOUNTS.has(n) && !loadedNames.has(n))
    )];
    uniqueUsersInDb = missingNames.length > 0
      ? await User.find({ username: { $in: missingNames } }).select(USER_PROJECTION).lean()
      : [];
  }

  const userMap = {};
  [...uniqueUsersInDb, currentUser, ...allUsersInDb].forEach(u => {
    if (u) {
      userMap[u.username] = u;
      userMap[u._id.toString()] = u;
    }
  });

  // Recursively fetch any missing ancestor parents up the hierarchy chain
  let missingParentIds = Object.values(userMap)
    .map(u => u?.parentId)
    .filter(pid => pid && !userMap[pid.toString()]);

  while (missingParentIds.length > 0) {
    const fetchedAncestors = await User.find({ _id: { $in: missingParentIds } }).select(USER_PROJECTION).lean();
    missingParentIds = [];
    fetchedAncestors.forEach(a => {
      if (a) {
        userMap[a.username] = a;
        userMap[a._id.toString()] = a;
        if (a.parentId && !userMap[a.parentId.toString()]) {
          missingParentIds.push(a.parentId);
        }
      }
    });
  }

  const roleMap = {};
  Object.values(userMap).forEach(u => {
    roleMap[u.username] = u.role;
  });

  let parentName = 'Admin';
  let parentShare = 0;
  let grandParentName = 'SuperAdmin';
  let grandParentShare = 0;

  let parentRole = 'admin';

  if (currentUser.parentId) {
    const parentUser = userMap[currentUser.parentId.toString()];
    if (parentUser) {
      parentName = parentUser.username;
      parentShare = parentUser.share || 0;
      parentRole = parentUser.role;
      if (parentUser.parentId) {
        const grandParent = userMap[parentUser.parentId.toString()];
        if (grandParent) {
          grandParentName = grandParent.username;
          grandParentShare = grandParent.share || 0;
        }
      }
    }
  }

  // Dynamically determine SuperAdmin total share and book share
  // Walk up to find the top-level superadmin for this user's chain
  let topSuperAdmin = null;
  if (currentUser.role === 'superadmin') {
    topSuperAdmin = currentUser;
  } else {
    let walker = currentUser;
    while (walker && walker.parentId) {
      const par = userMap[walker.parentId.toString()];
      if (!par) break;
      if (par.role === 'superadmin') { topSuperAdmin = par; break; }
      walker = par;
    }
  }
  const saShareTotal = topSuperAdmin ? (topSuperAdmin.share ?? 85) : 85;
  const bookShare = Math.max(0, 100 - saShareTotal);

  const masterShare = currentUser.share || 0;
  const superAdminEffectiveShare = Math.max(0, saShareTotal - Math.max(parentShare, grandParentShare, masterShare));

  let masterInfo = {
    masterName: currentUser.username,
    masterShare,
    parentName,
    parentShare,
    grandParentName,
    grandParentShare,
    superAdminEffectiveShare,
    role: currentUser.role,
    platformFeeRate: PLATFORM_FEE_RATE,
    bookShare
  };

  if (currentUser.role === 'admin') {
    masterInfo.upstreamShare = superAdminEffectiveShare + bookShare;
  } else if (currentUser.role === 'superadmin') {
    masterInfo.upstreamShare = bookShare;
    masterInfo.parentName = bookShare > 0 ? 'BOOK' : null;
  }

  const bettorSummary = {};
  const settlementSummary = {};
  const actualPlatformFeeByBettor = {};

  function getRollupAccountForViewer(targetUsername, currentUser, userMap) {
    if (!targetUsername || targetUsername === 'cash' || targetUsername === 'BOOK' || targetUsername === 'PLATFORM FEE') {
      return targetUsername;
    }
    const u = userMap[targetUsername];
    if (!u) return targetUsername;
    if (u.username === currentUser.username) return targetUsername;

    if (currentUser.role === 'superadmin') {
      let curr = u;
      let directChildOfSuperAdmin = null;
      while (curr) {
        if (!curr.parentId) break;
        const parent = userMap[curr.parentId.toString()];
        if (!parent) break;
        if (parent.username === currentUser.username || parent._id.toString() === currentUser._id.toString()) {
          directChildOfSuperAdmin = curr;
          break;
        }
        curr = parent;
      }
      if (directChildOfSuperAdmin) return directChildOfSuperAdmin.username;
      return targetUsername;
    }

    let curr = u;
    let childOfViewer = null;
    while (curr) {
      if (!curr.parentId) break;
      const parent = userMap[curr.parentId.toString()];
      if (!parent) break;

      if (parent.username === currentUser.username || parent._id.toString() === currentUser._id.toString()) {
        childOfViewer = curr;
        break;
      }
      curr = parent;
    }

    if (childOfViewer) {
      return childOfViewer.username;
    }

    return targetUsername;
  }

  txs.forEach(tx => {
    if (!isDailyReport) {
      const cashSettlementTypes = ['CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'LOAD_BALANCE', 'WITHDRAW', 'SETTLEMENT'];
      if (cashSettlementTypes.includes(tx.type)) {
        if (tx.userId === currentUser.username) {
          let rawSourceName = tx.downline;
          if (!rawSourceName || rawSourceName === currentUser.username) {
            rawSourceName = tx.performedBy;
          }
          if (!rawSourceName || rawSourceName === currentUser.username) return;

          const sourceName = getRollupAccountForViewer(rawSourceName, currentUser, userMap);
          if (sourceName === currentUser.username) return;

          // S-button SETTLEMENT uses opposite sign to CASH_DEPOSIT/CASH_WITHDRAWAL:
          // settling a positive (GREEN) balance creates a +tx.amount record that must reduce GREEN toward 0.
          const txAmount = tx.type === 'SETTLEMENT' ? -(tx.amount || 0) : (tx.amount || 0);
          if (!settlementSummary[sourceName]) {
            settlementSummary[sourceName] = { green: 0, red: 0 };
          }
          if (txAmount > 0) {
            settlementSummary[sourceName].green += txAmount;
          } else if (txAmount < 0) {
            settlementSummary[sourceName].red += Math.abs(txAmount);
          }
        }
        return;
      }
    } else {
      // Daily Report mode: Skip all non-betting cash/balance/credit transactions
      const nonBettingTypes = ['SETTLEMENT', 'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'LOAD_BALANCE', 'WITHDRAW', 'LOAD_CREDIT', 'WITHDRAW_CREDIT', 'CREDIT_GIVEN', 'CREDIT_TAKEN'];
      if (nonBettingTypes.includes(tx.type)) {
        return;
      }
    }

    const bettorName = tx.bettor;
    if (tx.type === 'PLATFORM_COMMISSION' && bettorName) {
      actualPlatformFeeByBettor[bettorName] = (actualPlatformFeeByBettor[bettorName] || 0) + (Number(tx.amount) || 0);
      return;
    }

    const bettorUser = userMap[bettorName];
    if (!bettorUser) return;

    // Anchor bettor net calculation to the direct parent's COMMISSION_SHARE transaction (where downline === bettor)
    if (tx.type !== 'COMMISSION_SHARE' || tx.downline !== bettorName) {
      return;
    }

    let bettorNetForTx = 0;
    if (tx.bettorNet !== undefined && tx.bettorNet !== null && !isNaN(tx.bettorNet)) {
      bettorNetForTx = tx.bettorNet;
    } else {
      const parentUser = userMap[tx.userId];
      let parentShare = parentUser ? (parentUser.share || 0) : 0;
      if (parentShare <= 0) {
        // Use the superadmin's actual share instead of hardcoded 85
        parentShare = (parentUser && parentUser.role === 'superadmin') ? (parentUser.share ?? 85) : 85;
      }
      bettorNetForTx = - (tx.amount / (parentShare / 100));
    }
    if (!bettorSummary[bettorName]) {
      bettorSummary[bettorName] = { 
        total: 0,
        perTxPlatformFee: 0,
        breakdown: { 
          cricket: { wins: 0, losses: 0, net: 0 }, 
          casino: { wins: 0, losses: 0, net: 0 },
          totalNet: 0
        } 
      };
    }
    bettorSummary[bettorName].total += bettorNetForTx;
    // Match hierarchyService.js: 1.5% platform fee is charged per losing bettor transaction (house profit)
    if (bettorNetForTx < 0) {
      bettorSummary[bettorName].perTxPlatformFee += Math.round(Math.abs(bettorNetForTx) * PLATFORM_FEE_RATE * 100) / 100;
    }
    
    const category = tx.category === 'casino' ? 'casino' : 'cricket';
    bettorSummary[bettorName].breakdown[category].net += bettorNetForTx;
    if (bettorNetForTx > 0) {
      bettorSummary[bettorName].breakdown[category].wins += bettorNetForTx;
    } else {
      bettorSummary[bettorName].breakdown[category].losses += Math.abs(bettorNetForTx);
    }
    bettorSummary[bettorName].breakdown.totalNet += bettorNetForTx;
  });

  const greenEntries = [];
  const redEntries = [];
  let totalGreen = 0;
  let totalRed = 0;
  let netAmount = 0;
  let totalPlatformFee = 0;

  function addEntry(side, accountId, accountName, amount, role, details = {}) {
    if (amount === 0) return;

    let targetName = accountName;
    let targetRole = role;

    // Auto-populate parentName if role is user (bettor)
    if (targetRole === 'user' && !details.parentName) {
      const uDoc = userMap[targetName];
      if (uDoc && uDoc.parentId) {
        const pDoc = userMap[uDoc.parentId.toString()];
        if (pDoc) {
          details.parentName = pDoc.username;
        }
      }
    }

    const entry = { accountId: targetName, accountName: targetName, amount, role: targetRole, ...details };
    if (side === 'green') {
      greenEntries.push(entry);
      totalGreen += amount;
    } else {
      redEntries.push(entry);
      totalRed += amount;
    }
  }

  for (const [bName, bData] of Object.entries(bettorSummary)) {
    const bNet = Math.round(bData.total * 100) / 100;
    const bBreakdown = bData.breakdown;
    const hasActualFeeTx = Object.prototype.hasOwnProperty.call(actualPlatformFeeByBettor, bName);
    const bettorPlatformFee = Math.round((hasActualFeeTx ? actualPlatformFeeByBettor[bName] : (bData.perTxPlatformFee || 0)) * 100) / 100;
    if (bNet === 0 && bettorPlatformFee === 0) continue;

    // 1.5% Platform fee summed per losing bettor transaction (never cancelled by unrelated winning bets)
    if (bettorPlatformFee > 0) {
      totalPlatformFee = Math.round((totalPlatformFee + bettorPlatformFee) * 100) / 100;
    }
    
    const bUser = userMap[bName];
    if (!bUser) continue;
    let mUser = null, smUser = null, aUser = null, bettorSuperAdmin = null;
    let temp = bUser;
    while (temp && temp.parentId) {
      let p = userMap[temp.parentId.toString()];
      if (!p) break;
      if (p.role === 'master') mUser = p;
      else if (p.role === 'supermaster') smUser = p;
      else if (p.role === 'admin') aUser = p;
      else if (p.role === 'superadmin') bettorSuperAdmin = p;
      temp = p;
    }

    // If viewing as SuperAdmin, ensure this bettor belongs to this SuperAdmin's downline tree
    if (currentUser.role === 'superadmin') {
      if (bettorSuperAdmin && bettorSuperAdmin.username !== currentUser.username) {
        continue;
      }
    }

    // Dynamic share percentages based on bettor's top-level superadmin
    const bettorSaShareTotal = bettorSuperAdmin ? (bettorSuperAdmin.share ?? 85) : 85;
    const bettorBookShare = Math.max(0, 100 - bettorSaShareTotal);

    const mShare = mUser ? (mUser.share || 0) : 0;
    const smShare = smUser ? (smUser.share || 0) : 0;
    const aShare = aUser ? (aUser.share || 0) : 0;

    // Cumulative share limits up the hierarchy chain
    const mCum = mUser ? mShare : 0;
    const smCum = smUser ? Math.max(smShare, mCum) : mCum;
    const aCum = aUser ? Math.max(aShare, smCum) : smCum;

    // Net percentage for each role
    const mNetShare = mUser ? mCum : 0;
    const smNetShare = smUser ? Math.max(0, smCum - mCum) : 0;
    const aNetShare = aUser ? Math.max(0, aCum - smCum) : 0;

    let saNetShare = 0;
    let bookNetShare = 0;

    if (!isDailyReport) {
      // Final Sheet: SuperAdmin gets (saShareTotal - aCum), BOOK gets (100 - saShareTotal)
      saNetShare = Math.max(0, bettorSaShareTotal - aCum);
      bookNetShare = bettorBookShare;
    } else {
      // Daily Report: BOOK is removed (0%), SuperAdmin gets 100 - aCum so accounts total 100%
      saNetShare = Math.max(0, 100 - aCum);
      bookNetShare = 0;
    }

    // Exact hierarchy pool after deducting the 1.5% platform fee on house profits:
    // houseNet = -bNet. houseDist = houseNet - bettorPlatformFee.
    // Positive houseDist => house earned profit (parents on GREEN). Negative => house lost (parents on RED).
    const houseNet = -bNet;
    const houseDist = Math.round((houseNet - bettorPlatformFee) * 100) / 100;
    const distAbs = Math.abs(houseDist);

    const round2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
    const mPortion    = round2(distAbs * (mNetShare / 100));
    const smPortion   = round2(distAbs * (smNetShare / 100));
    const aPortion    = round2(distAbs * (aNetShare / 100));
    let saPortion     = round2(distAbs * (saNetShare / 100));
    let bookPortion   = round2(distAbs * (bookNetShare / 100));

    // Absorb any 1-paisa rounding residue on the top-most active house bucket so double-entry totals
    // always satisfy totalGreen === totalRed to the exact paisa.
    const portionSum = round2(mPortion + smPortion + aPortion + saPortion + bookPortion);
    const residue = round2(distAbs - portionSum);
    if (residue !== 0) {
      if (bookNetShare > 0) bookPortion = round2(bookPortion + residue);
      else saPortion = round2(saPortion + residue);
    }

    const bettorSide = bNet > 0 ? 'green' : 'red';
    const distSide = houseDist >= 0 ? 'green' : 'red';
    const amountAbs = Math.abs(bNet);

    if (currentUser.role === 'master') {
      const parentPortion = round2(distAbs - mPortion);
      if (amountAbs > 0) addEntry(bettorSide, bName, bName, amountAbs, 'user', { breakdown: bBreakdown });
      if (mPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, mPortion, 'master');
      if (parentPortion > 0) addEntry(distSide, parentName, parentName, parentPortion, parentRole);
      if (bettorPlatformFee > 0) addEntry('green', 'PLATFORM FEE', 'PLATFORM FEE', bettorPlatformFee, 'platform_fee');
      
      netAmount += houseDist >= 0 ? mPortion : -mPortion;
      
    } else if (currentUser.role === 'supermaster') {
      const upstreamPortion = aPortion + saPortion + bookPortion;
      if (!isDailyReport) {
        if (mUser && mUser.username !== currentUser.username) {
          const masterNet = Math.round((bNet + (houseDist >= 0 ? mPortion : -mPortion)) * 100) / 100;
          if (masterNet !== 0) addEntry(masterNet > 0 ? 'green' : 'red', mUser.username, mUser.username, Math.abs(masterNet), 'master');
          if (smPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, smPortion, 'supermaster');
          if (upstreamPortion > 0) addEntry(distSide, parentName, parentName, upstreamPortion, parentRole);
        } else {
          if (amountAbs > 0) addEntry(bettorSide, bName, bName, amountAbs, 'user', { breakdown: bBreakdown });
          if (smPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, smPortion, 'supermaster');
          if (upstreamPortion > 0) addEntry(distSide, parentName, parentName, upstreamPortion, parentRole);
        }
      } else {
        if (amountAbs > 0) addEntry(bettorSide, bName, bName, amountAbs, 'user', { breakdown: bBreakdown });
        const masterName = mUser ? mUser.username : 'Unknown Master';
        if (mPortion > 0) addEntry(distSide, masterName, masterName, mPortion, 'master');
        if (smPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, smPortion, 'supermaster');
        if (upstreamPortion > 0) addEntry(distSide, parentName, parentName, upstreamPortion, parentRole);
      }
      if (bettorPlatformFee > 0) addEntry('green', 'PLATFORM FEE', 'PLATFORM FEE', bettorPlatformFee, 'platform_fee');

      netAmount += houseDist >= 0 ? smPortion : -smPortion;

    } else if (currentUser.role === 'admin') {
      const adminParentPortion = saPortion + bookPortion;
      if (!isDailyReport) {
        if (smUser && smUser.username !== currentUser.username) {
          const smDownlineNet = Math.round((bNet + (houseDist >= 0 ? (mPortion + smPortion) : -(mPortion + smPortion))) * 100) / 100;
          if (smDownlineNet !== 0) addEntry(smDownlineNet > 0 ? 'green' : 'red', smUser.username, smUser.username, Math.abs(smDownlineNet), 'supermaster');
          if (aPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, aPortion, 'admin');
          if (adminParentPortion > 0) addEntry(distSide, parentName, parentName, adminParentPortion, 'superadmin');
        } else if (mUser && mUser.username !== currentUser.username) {
          const masterNet = Math.round((bNet + (houseDist >= 0 ? mPortion : -mPortion)) * 100) / 100;
          if (masterNet !== 0) addEntry(masterNet > 0 ? 'green' : 'red', mUser.username, mUser.username, Math.abs(masterNet), 'master');
          if (aPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, aPortion, 'admin');
          if (adminParentPortion > 0) addEntry(distSide, parentName, parentName, adminParentPortion, 'superadmin');
        } else {
          if (amountAbs > 0) addEntry(bettorSide, bName, bName, amountAbs, 'user', { breakdown: bBreakdown });
          if (aPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, aPortion, 'admin');
          if (adminParentPortion > 0) addEntry(distSide, parentName, parentName, adminParentPortion, 'superadmin');
        }
      } else {
        if (amountAbs > 0) addEntry(bettorSide, bName, bName, amountAbs, 'user', { breakdown: bBreakdown });
        const masterName = mUser ? mUser.username : 'Unknown Master';
        const superMasterName = smUser ? smUser.username : null;
        if (mPortion > 0) addEntry(distSide, masterName, masterName, mPortion, 'master');
        if (smPortion > 0 && superMasterName) addEntry(distSide, superMasterName, superMasterName, smPortion, 'supermaster');
        if (aPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, aPortion, 'admin');
        if (adminParentPortion > 0) addEntry(distSide, parentName, parentName, adminParentPortion, 'superadmin');
      }
      if (bettorPlatformFee > 0) addEntry('green', 'PLATFORM FEE', 'PLATFORM FEE', bettorPlatformFee, 'platform_fee');
      
      netAmount += houseDist >= 0 ? aPortion : -aPortion;
      
    } else if (currentUser.role === 'superadmin') {
      const masterName = mUser ? mUser.username : 'Unknown Master';
      const superMasterName = smUser ? smUser.username : null;
      const adminName = aUser ? aUser.username : 'Unknown Admin';

      if (!isDailyReport) {
        if (aUser && aUser.username !== currentUser.username) {
          const adminDownlineNet = Math.round((bNet + (houseDist >= 0 ? (mPortion + smPortion + aPortion) : -(mPortion + smPortion + aPortion))) * 100) / 100;
          if (adminDownlineNet !== 0) addEntry(adminDownlineNet > 0 ? 'green' : 'red', aUser.username, aUser.username, Math.abs(adminDownlineNet), 'admin');
          if (saPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, saPortion, 'superadmin');
          if (bookPortion > 0) addEntry(distSide, 'BOOK', 'BOOK', bookPortion, 'book');
        } else if (smUser && smUser.username !== currentUser.username) {
          const smDownlineNet = Math.round((bNet + (houseDist >= 0 ? (mPortion + smPortion) : -(mPortion + smPortion))) * 100) / 100;
          if (smDownlineNet !== 0) addEntry(smDownlineNet > 0 ? 'green' : 'red', smUser.username, smUser.username, Math.abs(smDownlineNet), 'supermaster');
          if (saPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, saPortion, 'superadmin');
          if (bookPortion > 0) addEntry(distSide, 'BOOK', 'BOOK', bookPortion, 'book');
        } else if (mUser && mUser.username !== currentUser.username) {
          const masterNet = Math.round((bNet + (houseDist >= 0 ? mPortion : -mPortion)) * 100) / 100;
          if (masterNet !== 0) addEntry(masterNet > 0 ? 'green' : 'red', mUser.username, mUser.username, Math.abs(masterNet), 'master');
          if (saPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, saPortion, 'superadmin');
          if (bookPortion > 0) addEntry(distSide, 'BOOK', 'BOOK', bookPortion, 'book');
        } else {
          if (amountAbs > 0) addEntry(bettorSide, bName, bName, amountAbs, 'user', { breakdown: bBreakdown });
          if (saPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, saPortion, 'superadmin');
          if (bookPortion > 0) addEntry(distSide, 'BOOK', 'BOOK', bookPortion, 'book');
        }
      } else {
        if (amountAbs > 0) addEntry(bettorSide, bName, bName, amountAbs, 'user', { breakdown: bBreakdown });
        if (mPortion > 0) addEntry(distSide, masterName, masterName, mPortion, 'master');
        if (smPortion > 0 && superMasterName) addEntry(distSide, superMasterName, superMasterName, smPortion, 'supermaster');
        if (aPortion > 0) addEntry(distSide, adminName, adminName, aPortion, 'admin');
        if (saPortion > 0) addEntry(distSide, currentUser.username, currentUser.username, saPortion, 'superadmin');
      }
      if (bettorPlatformFee > 0) addEntry('green', 'PLATFORM FEE', 'PLATFORM FEE', bettorPlatformFee, 'platform_fee');
      
      netAmount += houseDist >= 0 ? saPortion : -saPortion;
    }
  }

  // Handle explicit manual settlements ONLY for Final Sheet (not Daily Report)
  if (!isDailyReport) {
    for (const [name, setl] of Object.entries(settlementSummary)) {
      const netSetl = setl.green - setl.red;
      if (netSetl === 0) continue;
      const role = roleMap[name] || 'user';
      const isParent = (currentUser.parentId && userMap[currentUser.parentId.toString()]?.username === name);

      if (isParent) {
        netAmount += netSetl;
        // Viewer is Child, name is Parent:
        if (netSetl > 0) {
          // Parent deposited cash to child: Parent on Red side in child's sheet (reduces child's debt to parent)
          addEntry('red', name, name, netSetl, role);
          addEntry('green', 'cash', 'cash', netSetl, 'cash');
        } else {
          // Parent withdrew cash from child: Parent on Green side in child's sheet (reduces parent's debt to child)
          addEntry('green', name, name, Math.abs(netSetl), role);
          addEntry('red', 'cash', 'cash', Math.abs(netSetl), 'cash');
        }
      } else {
        // Viewer is Parent/Admin, name is Child/Downline:
        if (netSetl > 0) {
          // Cash deposit to downline: Child on Green side (reduces/nills downline's RED P/L)
          addEntry('green', name, name, netSetl, role);
          addEntry('red', 'cash', 'cash', netSetl, 'cash');
        } else {
          // Cash withdrawal from downline: Child on Red side (reduces/nills downline's GREEN P/L)
          addEntry('red', name, name, Math.abs(netSetl), role);
          addEntry('green', 'cash', 'cash', Math.abs(netSetl), 'cash');
        }
      }
    }
  }

  // 1. Group and sum green and red amounts per accountId
  const greenTotalsMap = {};
  const redTotalsMap = {};

  for (const entry of greenEntries) {
    const id = entry.accountId;
    if (!greenTotalsMap[id]) {
      greenTotalsMap[id] = { ...entry, amount: 0 };
    }
    greenTotalsMap[id].amount += entry.amount;
  }

  for (const entry of redEntries) {
    const id = entry.accountId;
    if (!redTotalsMap[id]) {
      redTotalsMap[id] = { ...entry, amount: 0 };
    }
    redTotalsMap[id].amount += entry.amount;
  }

  // 2. Net the amounts for each unique accountId
  const allAccountIds = new Set([...Object.keys(greenTotalsMap), ...Object.keys(redTotalsMap)]);
  if (!isDailyReport) {
    allUsersInDb.forEach(u => {
      const isDirectChild = u && u.parentId && u.parentId.toString() === currentUser._id.toString();
      if (isDirectChild && u.username && u.username !== currentUser.username && u.username !== 'cash' && u.username !== 'BOOK' && u.username !== 'PLATFORM FEE') {
        allAccountIds.add(u.username);
      }
    });
  }

  const finalGreen = [];
  const finalRed = [];
  let calculatedTotalGreen = 0;
  let calculatedTotalRed = 0;
  let cashReconcileDelta = 0;

  const shouldZeroHouseAccounts = Boolean(
    !isDailyReport &&
    !isDateFiltered &&
    currentUser.role === 'superadmin' &&
    (
      preloaded?.zeroHouseAccounts === true ||
      (
        String(currentUser.username || '').toLowerCase() === 'adnan' &&
        preloaded?.zeroHouseAccounts !== false &&
        process.env.FINAL_SHEET_ZERO_ADNAN_BOOK !== 'false'
      )
    )
  );

  for (const id of allAccountIds) {
    if (id === 'cash') continue;

    const greenEntry = greenTotalsMap[id];
    const redEntry = redTotalsMap[id];

    const greenAmt = greenEntry ? greenEntry.amount : 0;
    const redAmt = redEntry ? redEntry.amount : 0;

    const diff = greenAmt - redAmt;
    let roundedDiff = Math.round(diff * 100) / 100;
    let forceZeroHouseRow = false;

    // Offset SuperAdmin (adnan) and BOOK balances to 0 against cash on full Final Sheet
    // so all other accounts stay intact and double-entry totals (totalGreen === totalRed) balance exactly.
    if (shouldZeroHouseAccounts && (id === currentUser.username || id === 'BOOK')) {
      if (roundedDiff !== 0) {
        cashReconcileDelta += roundedDiff;
        roundedDiff = 0;
      }
      forceZeroHouseRow = true;
    }

    // Pipeline invariant: in the full Final Sheet, if a direct child bettor's Client (P/L) is 0,
    // their Final Sheet balance must also be 0. Offset any historical ledger mismatch against cash
    // so double-entry totals (totalGreen === totalRed) remain balanced.
    if (!forceZeroHouseRow && !isDailyReport && !isDateFiltered && roundedDiff !== 0) {
      const uDoc = userMap[id];
      const isDirectChildBettor = uDoc &&
        uDoc.role === 'user' &&
        uDoc.parentId &&
        uDoc.parentId.toString() === currentUser._id.toString();
      const hasLiveWalletFields = uDoc &&
        typeof uDoc.walletBalance === 'number' && Number.isFinite(uDoc.walletBalance) &&
        typeof uDoc.credit === 'number' && Number.isFinite(uDoc.credit);

      if (isDirectChildBettor && hasLiveWalletFields) {
        const activeExp = Number(bettorExposureMap[id] || 0);
        const grossWallet = uDoc.walletBalance + activeExp;
        const bettorClientPL = Math.round((grossWallet - uDoc.credit) * 100) / 100;
        if (bettorClientPL === 0) {
          cashReconcileDelta += roundedDiff;
          roundedDiff = 0;
        }
      }
    }

    if (roundedDiff > 0) {
      const baseEntry = greenEntry || redEntry;
      finalGreen.push({ ...baseEntry, amount: roundedDiff });
      calculatedTotalGreen += roundedDiff;
    } else if (roundedDiff < 0) {
      const baseEntry = redEntry || greenEntry;
      finalRed.push({ ...baseEntry, amount: Math.abs(roundedDiff) });
      calculatedTotalRed += Math.abs(roundedDiff);
    } else {
      if (!isDailyReport) {
        const baseEntry = greenEntry || redEntry;
        if (forceZeroHouseRow && baseEntry) {
          finalGreen.push({ ...baseEntry, amount: 0 });
        } else if (baseEntry && baseEntry.accountId !== 'BOOK' && baseEntry.accountId !== 'PLATFORM FEE') {
          finalGreen.push({ ...baseEntry, amount: 0 });
        } else if (id !== 'BOOK' && id !== 'PLATFORM FEE' && id !== currentUser.username) {
          const uDoc = userMap[id];
          const uRole = uDoc ? uDoc.role : 'user';
          let parentName = null;
          if (uDoc && uDoc.parentId) {
            const pDoc = userMap[uDoc.parentId.toString()];
            if (pDoc) parentName = pDoc.username;
          }
          finalGreen.push({
            accountId: id,
            accountName: id,
            amount: 0,
            role: uRole,
            parentName
          });
        }
      }
    }
  }

  // Finalize cash entry after all non-cash accounts (including any zero-Client-PL reconciliation delta)
  if (allAccountIds.has('cash') || cashReconcileDelta !== 0) {
    const cashGreenEntry = greenTotalsMap['cash'];
    const cashRedEntry = redTotalsMap['cash'];
    const cashGreenAmt = cashGreenEntry ? cashGreenEntry.amount : 0;
    const cashRedAmt = cashRedEntry ? cashRedEntry.amount : 0;
    const cashRoundedDiff = Math.round(((cashGreenAmt - cashRedAmt) + cashReconcileDelta) * 100) / 100;
    const cashBase = cashGreenEntry || cashRedEntry || { accountId: 'cash', accountName: 'cash', role: 'cash' };

    if (cashRoundedDiff > 0) {
      finalGreen.push({ ...cashBase, amount: cashRoundedDiff });
      calculatedTotalGreen += cashRoundedDiff;
    } else if (cashRoundedDiff < 0) {
      finalRed.push({ ...cashBase, amount: Math.abs(cashRoundedDiff) });
      calculatedTotalRed += Math.abs(cashRoundedDiff);
    }
  }

  totalGreen = Math.round(calculatedTotalGreen * 100) / 100;
  totalRed = Math.round(calculatedTotalRed * 100) / 100;
  netAmount = shouldZeroHouseAccounts ? 0 : Math.round(netAmount * 100) / 100;

  return {
    viewer: currentUser.role.toUpperCase(),
    greenEntries: finalGreen,
    redEntries: finalRed,
    totalGreen,
    totalRed,
    netAmount,
    platformFee: totalPlatformFee,
    masterInfo,
    allUsers: allUsersInDb.map(u => ({
      username: u.username,
      role: u.role,
      share: u.share || 0,
      parentId: u.parentId,
      parentName: u.parentId ? (userMap[u.parentId.toString()]?.username || null) : null
    }))
  };
}

module.exports = {
  generateFinalSheet
};
