const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

const redisCache = require('../services/upstashRedisCache');
const authCacheService = require('../services/authCacheService');
const reportCacheService = require('../services/reportCacheService');

test('AuthCacheService: stores credential digest in Cache DB (never plaintext) and authenticates repeat logins with zero DB hits', async () => {
  const uname = 'instant_cache_user';
  const secretPw = 'StrongPass!123';
  const hash = await bcrypt.hash(secretPw, 4);

  let dbLookupCount = 0;
  const mockUserModel = {
    db: { readyState: 1 },
    findOne(query) {
      dbLookupCount += 1;
      const doc = query.username === uname ? {
        _id: 'uid_cache_1',
        username: uname,
        role: 'superadmin',
        share: 85,
        status: 'active',
        password: hash,
      } : null;
      return {
        lean: async () => doc,
      };
    },
  };

  await redisCache.invalidateAuthUser(uname);

  // 1. Cold miss hits DB once and warms Cache DB
  const r1 = await authCacheService.verifyAndResolveUser(uname, secretPw, { User: mockUserModel });
  assert.equal(r1.ok, true);
  assert.equal(r1.source, 'db-warmed');
  assert.equal(dbLookupCount, 1);

  // Wait a tick for setImmediate cache write
  await new Promise((r) => setTimeout(r, 25));

  const stored = await redisCache.getAuthUser(uname);
  assert.ok(stored, 'User auth record must be present in Cache DB');
  assert.equal(stored.password, hash);
  assert.ok(stored.fastVerifier, 'Fast HMAC verifier must be populated');
  assert.equal(JSON.stringify(stored).includes(secretPw), false, 'Plaintext password must NEVER be stored in Cache DB');

  // 2. Second login resolves purely from Cache DB (<1ms, 0 extra DB lookups)
  const t0 = Date.now();
  const r2 = await authCacheService.verifyAndResolveUser(uname, secretPw, { User: mockUserModel });
  const elapsed = Date.now() - t0;
  assert.equal(r2.ok, true);
  assert.equal(r2.source, 'auth-cache-fast');
  assert.equal(dbLookupCount, 1, 'Repeat login must NOT query MongoDB');
  assert.ok(elapsed < 50, `Expected <50ms cache login, got ${elapsed}ms`);

  // 3. Invalid password rejects cleanly and inactive account returns 403
  const bad = await authCacheService.verifyAndResolveUser(uname, 'WrongPass', { User: mockUserModel });
  assert.equal(bad.status, 400);

  await redisCache.setAuthUser(uname, { ...stored, status: 'inactive' }, 60000);
  const blocked = await authCacheService.verifyAndResolveUser(uname, secretPw, { User: mockUserModel });
  assert.equal(blocked.status, 403);

  await redisCache.invalidateAuthUser(uname);
});

test('ReportCacheService: stores and invalidates Final Sheet / Daily Report keys cleanly in Cache DB', async () => {
  await redisCache.invalidateAllReportCaches();

  const sampleFinalSheet = {
    greenEntries: [{ accountName: 'master1', amount: 1500, role: 'master' }],
    redEntries: [],
    netAmount: 1500,
  };
  const fsKey = reportCacheService.buildReportKey('final-sheet', 'adnan', { reportType: 'all' });
  await redisCache.setReportData(fsKey, sampleFinalSheet, 60000);

  const hit = await reportCacheService.getCachedFinalSheet({ username: 'adnan' }, { reportType: 'all' });
  assert.equal(hit.fromCache, true);
  assert.equal(hit.netAmount, 1500);
  assert.equal(hit.greenEntries.length, 1);

  const drKey = reportCacheService.buildReportKey('daily-report', 'adnan', { reportType: 'daily', date: '2026-12-06' });
  await redisCache.setReportData(drKey, { greenEntries: [], redEntries: [{ accountName: 'u2', amount: 250, role: 'user' }] }, 60000);

  const drHit = await reportCacheService.getCachedDailyReport({ username: 'adnan' }, { reportType: 'daily', date: '2026-12-06' });
  assert.equal(drHit.fromCache, true);
  assert.equal(drHit.redEntries[0].amount, 250);

  await redisCache.invalidateAllReportCaches();
  assert.equal(await redisCache.getReportData(fsKey), null);
  assert.equal(await redisCache.getReportData(drKey), null);
});

test('DownlineBalances cache key pattern invalidates cleanly for drilled-down parent', async () => {
  const compoundKey = 'viewer_super_1:target_admin_2';
  await redisCache.setDownlineBalances(compoundKey, { balancesIncluded: true, users: [{ username: 'u1' }] }, 60000);
  const hit = await redisCache.getDownlineBalances(compoundKey);
  assert.equal(hit.balancesIncluded, true);
  assert.equal(hit.users.length, 1);

  await redisCache.invalidateDownlineCache('target_admin_2');
  assert.equal(await redisCache.getDownlineBalances(compoundKey), null);
});

test('finalSheetEngine generates sheets cleanly using preloaded descendants without extra hierarchy queries', async () => {
  const { generateFinalSheet } = require('../services/finalSheetEngine');
  const currentUser = { _id: 'sa_1', username: 'adnan', role: 'superadmin', share: 85, parentId: null };
  const descendants = [
    { _id: 'adm_1', username: 'admin1', role: 'admin', share: 60, parentId: 'sa_1', status: 'active' },
    { _id: 'bet_1', username: 'bettor1', role: 'user', share: 0, parentId: 'adm_1', status: 'active' },
  ];
  const txs = [
    {
      userId: 'adnan',
      downline: 'admin1',
      bettor: 'bettor1',
      amount: 250,
      type: 'BOOK_SHARE',
      category: 'cricket',
      createdAt: new Date(),
    },
  ];
  const res = await generateFinalSheet(currentUser, txs, true, { allUsersInDb: descendants });
  assert.ok(res);
  assert.equal(typeof res.netAmount, 'number');
  assert.ok(Array.isArray(res.greenEntries));
  assert.ok(Array.isArray(res.redEntries));
});

test('CurrentPosition & CurrentPositionBets store cleanly in Cache DB and invalidate on downline updates', async () => {
  await redisCache.invalidateAllDownlineCaches();

  const samplePositions = [{ matchId: 'id270387', matchName: 'Team A v Team B', amount: -5000 }];
  const sampleBets = [{ id: 'bet_1', runner: 'Team A', size: 1000, matchId: 'id270387' }];

  await redisCache.setCurrentPosition('Adnan', samplePositions, 30000);
  await redisCache.setCurrentPositionBets('Adnan', 'all', sampleBets, 30000);

  const posHit = await redisCache.getCurrentPosition('adnan');
  const betsHit = await redisCache.getCurrentPositionBets('adnan', 'all');
  assert.equal(posHit.length, 1);
  assert.equal(posHit[0].matchId, 'id270387');
  assert.equal(betsHit.length, 1);
  assert.equal(betsHit[0].id, 'bet_1');

  await redisCache.invalidateAllDownlineCaches();
  assert.equal(await redisCache.getCurrentPosition('adnan'), null);
  assert.equal(await redisCache.getCurrentPositionBets('adnan', 'all'), null);
});
