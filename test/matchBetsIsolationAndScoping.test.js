'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const Match = require('../models/Match');
const Bet = require('../models/Bet');
const User = require('../models/User');
const {
  resolveMatchBetViewerScope,
  calculateMatchExposureBooks,
} = require('../services/matchBetsHelper');

const JWT_SECRET = process.env.JWT_SECRET || 'a7df1cecb1c78b4b7bab8261102f22ab98715c8877cccacc392786588d189e15';

test('resolveMatchBetViewerScope restricts bettor to self, allows master/admin hierarchy, blocks guests', async () => {
  const userScope = await resolveMatchBetViewerScope({
    viewerUser: { _id: 'u1', username: 'neha', role: 'user' },
    currentUser: { userId: 'neha', role: 'user' },
    getAllDescendantUsernamesFn: async () => ['should_not_be_called'],
  });
  assert.equal(userScope.mode, 'self');
  assert.equal(userScope.isAdmin, false);
  assert.deepEqual(userScope.allowedUsernames, ['neha']);

  const masterScope = await resolveMatchBetViewerScope({
    viewerUser: { _id: 'm1', username: 'master1', role: 'master' },
    currentUser: { userId: 'master1', role: 'master' },
    getAllDescendantUsernamesFn: async () => ['master1', 'neha', 'ali'],
  });
  assert.equal(masterScope.mode, 'admin');
  assert.equal(masterScope.isAdmin, true);
  assert.deepEqual(masterScope.allowedUsernames, ['master1', 'neha', 'ali']);

  const guestScope = await resolveMatchBetViewerScope({
    viewerUser: null,
    currentUser: null,
    getAllDescendantUsernamesFn: async () => [],
  });
  assert.equal(guestScope.mode, 'guest');
  assert.equal(guestScope.isAdmin, false);
  assert.deepEqual(guestScope.allowedUsernames, []);
});

test('calculateMatchExposureBooks isolates match_odds from toss completely', () => {
  const moBetOnly = [
    {
      _id: 'b1',
      userId: 'neha',
      runner: 'Sharjah Warriors',
      stake: 5000,
      odds: 2.0,
      type: 'back',
      marketType: 'match_odds',
      status: 'MATCHED',
    },
  ];

  const calc = calculateMatchExposureBooks({
    betList: moBetOnly,
    teamA: 'Sharjah Warriors',
    teamB: 'Gulf Giants',
    isTestMatch: false,
    isAdminPerspective: false,
  });

  assert.equal(calc.byMarket.match_odds['Sharjah Warriors'], 5000);
  assert.equal(calc.byMarket.match_odds['Gulf Giants'], -5000);
  assert.deepEqual(calc.byMarket.toss, {}, 'Match Odds bet must never populate Toss market book');
  assert.equal(calc.expMap['Sharjah Warriors To Win The Toss'], undefined);
  assert.equal(calc.expMap['Gulf Giants To Win The Toss'], undefined);

  // Also test when both Match Odds and Toss bets exist
  const mixedBets = [
    ...moBetOnly,
    {
      _id: 'b2',
      userId: 'neha',
      runner: 'Gulf Giants To Win The Toss',
      stake: 1000,
      odds: 1.98,
      type: 'back',
      marketType: 'toss',
      status: 'MATCHED',
    },
  ];

  const mixedCalc = calculateMatchExposureBooks({
    betList: mixedBets,
    teamA: 'Sharjah Warriors',
    teamB: 'Gulf Giants',
    isTestMatch: false,
    isAdminPerspective: false,
  });

  assert.equal(mixedCalc.byMarket.match_odds['Sharjah Warriors'], 5000);
  assert.equal(mixedCalc.byMarket.match_odds['Gulf Giants'], -5000);
  assert.equal(mixedCalc.byMarket.toss['Gulf Giants To Win The Toss'], 980);
  assert.equal(mixedCalc.byMarket.toss['Sharjah Warriors To Win The Toss'], -1000);
});

test('GET /api/matches/:id/bets enforces role-scoped visibility and keeps Toss exposure isolated', async () => {
  // Mock dataset
  const matchDoc = {
    matchId: 'id2703874976103494',
    teamA: 'Sharjah Warriors',
    teamB: 'Gulf Giants',
    status: 'live',
  };

  const userDocs = [
    { _id: '507f1f77bcf86cd799439001', username: 'admin1', role: 'admin', share: 100, parentId: null },
    { _id: '507f1f77bcf86cd799439002', username: 'master1', role: 'master', share: 50, parentId: '507f1f77bcf86cd799439001' },
    { _id: '507f1f77bcf86cd799439003', username: 'neha', role: 'user', share: 0, parentId: '507f1f77bcf86cd799439002' },
    { _id: '507f1f77bcf86cd799439004', username: 'ali', role: 'user', share: 0, parentId: '507f1f77bcf86cd799439002' },
    { _id: '507f1f77bcf86cd799439005', username: 'other_user', role: 'user', share: 0, parentId: null },
  ];

  const allBets = [
    {
      _id: 'b_neha_1',
      userId: 'neha',
      matchId: 'id2703874976103494',
      runner: 'Sharjah Warriors',
      odds: 2.0,
      stake: 10000,
      type: 'back',
      marketType: 'match_odds',
      status: 'MATCHED',
      createdAt: new Date('2026-12-01T15:00:00Z'),
    },
    {
      _id: 'b_neha_open',
      userId: 'neha',
      matchId: 'id2703874976103494',
      runner: 'Gulf Giants',
      odds: 2.1,
      stake: 1500,
      type: 'back',
      marketType: 'match_odds',
      status: 'OPEN',
      createdAt: new Date('2026-12-01T15:01:00Z'),
    },
    {
      _id: 'b_ali_1',
      userId: 'ali',
      matchId: 'id2703874976103494',
      runner: 'Gulf Giants',
      odds: 1.8,
      stake: 5000,
      type: 'back',
      marketType: 'match_odds',
      status: 'MATCHED',
      createdAt: new Date('2026-12-01T15:02:00Z'),
    },
    {
      _id: 'b_other_1',
      userId: 'other_user',
      matchId: 'id2703874976103494',
      runner: 'Sharjah Warriors',
      odds: 2.2,
      stake: 3000,
      type: 'lay',
      marketType: 'match_odds',
      status: 'MATCHED',
      createdAt: new Date('2026-12-01T15:03:00Z'),
    },
  ];

  // Save originals to restore cleanly
  const origMatchFindOne = Match.findOne;
  const origBetFind = Bet.find;
  const origUserFindOne = User.findOne;
  const origUserFind = User.find;

  function makeChain(result) {
    return {
      sort() { return this; },
      select() { return this; },
      lean: async () => result,
    };
  }

  Match.findOne = () => makeChain(matchDoc);
  User.findOne = (query) => {
    let found = null;
    if (query?.username?.$regex) {
      found = userDocs.find(u => query.username.$regex.test(u.username)) || null;
    } else if (query?.username) {
      found = userDocs.find(u => u.username === query.username) || null;
    }
    return makeChain(found);
  };
  User.find = (query) => {
    let list = [];
    if (query?.parentId?.$in) {
      const parentSet = new Set(query.parentId.$in.map(String));
      list = userDocs.filter(u => u.parentId && parentSet.has(String(u.parentId)));
    } else if (query?.username?.$in) {
      const nameSet = new Set(query.username.$in);
      list = userDocs.filter(u => nameSet.has(u.username));
    } else if (query?._id?.$in) {
      const idSet = new Set(query._id.$in.map(String));
      list = userDocs.filter(u => idSet.has(String(u._id)));
    }
    return makeChain(list);
  };
  Bet.find = (query) => {
    let filtered = allBets;
    if (query?.userId?.$in) {
      const allowed = new Set(query.userId.$in);
      filtered = allBets.filter(b => allowed.has(b.userId));
    } else if (query?.userId) {
      filtered = allBets.filter(b => b.userId === query.userId);
    }
    return makeChain(filtered);
  };

  // Require route after mocks are attached and invoke the real GET /:id/bets route handler directly (no TCP port needed)
  const matchRoutes = require('../routes/matchRoutes');
  const routeLayer = matchRoutes.stack.find(l => l.route && l.route.path === '/:id/bets' && l.route.methods.get);
  assert.ok(routeLayer, 'GET /:id/bets route handler must exist on matchRoutes');
  const handler = routeLayer.route.stack[routeLayer.route.stack.length - 1].handle;

  async function fetchBets(token = null) {
    return new Promise((resolve, reject) => {
      const req = {
        params: { id: 'id2703874976103494' },
        header(name) {
          if (String(name).toLowerCase() === 'authorization' && token) {
            return `Bearer ${token}`;
          }
          return undefined;
        },
      };
      let statusCode = 200;
      const res = {
        status(code) {
          statusCode = code;
          return this;
        },
        json(payload) {
          assert.equal(statusCode, 200);
          resolve(payload);
          return this;
        },
      };
      Promise.resolve(handler(req, res)).catch(reject);
    });
  }

  try {
    // 1. Unauthenticated guest sees NO bets
    const guestData = await fetchBets(null);
    assert.deepEqual(guestData.matchedBets, []);
    assert.deepEqual(guestData.openBets, []);
    assert.deepEqual(guestData.exposure, {});

    // 2. Regular bettor (neha) ONLY sees neha's bets (NOT ali's or other_user's), and Toss exposure is 0 / isolated
    const nehaToken = jwt.sign({ userId: 'neha', role: 'user' }, JWT_SECRET);
    const nehaData = await fetchBets(nehaToken);
    assert.deepEqual(nehaData.matchedBets.map(b => b.better), ['neha']);
    assert.deepEqual(nehaData.openBets.map(b => b.better), ['neha']);
    assert.deepEqual(nehaData.adminExposure, {}, 'Regular bettor must not receive adminExposure');
    assert.equal(nehaData.userExposure['Sharjah Warriors To Win The Toss'], 0);
    assert.equal(nehaData.userExposure['Gulf Giants To Win The Toss'], 0);
    assert.deepEqual(nehaData.tossExposure, {});
    assert.deepEqual(nehaData.exposureByMarket.toss, {});
    assert.ok(nehaData.userExposure['Sharjah Warriors'] !== 0, 'Match Odds exposure exists cleanly for neha');

    // 3. Regular bettor with only ali's bets sees only ali's bets & empty adminExposure
    const aliToken = jwt.sign({ userId: 'ali', role: 'user' }, JWT_SECRET);
    const aliData = await fetchBets(aliToken);
    assert.deepEqual(aliData.matchedBets.map(b => b.better), ['ali']);
    assert.deepEqual(aliData.openBets, []);
    assert.deepEqual(aliData.adminExposure, {});

    // 4. Master (master1) sees ALL descendant users' bets (neha + ali), NOT unrelated other_user
    const masterToken = jwt.sign({ userId: 'master1', role: 'master' }, JWT_SECRET);
    const masterData = await fetchBets(masterToken);
    const masterMatchedBetters = masterData.matchedBets.map(b => b.better).sort();
    const masterOpenBetters = masterData.openBets.map(b => b.better).sort();
    assert.deepEqual(masterMatchedBetters, ['ali', 'neha']);
    assert.deepEqual(masterOpenBetters, ['neha']);
    assert.equal(masterData.matchedBets.some(b => b.better === 'other_user'), false);
    assert.ok(masterData.adminExposure['Sharjah Warriors'] !== undefined);
    assert.equal(masterData.adminExposure['Sharjah Warriors To Win The Toss'], 0);
  } finally {
    Match.findOne = origMatchFindOne;
    Bet.find = origBetFind;
    User.findOne = origUserFindOne;
    User.find = origUserFind;
  }
});
