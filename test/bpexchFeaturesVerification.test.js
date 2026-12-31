'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const redisCache = require('../services/upstashRedisCache');
const { evaluateOddsExecution } = require('../services/exposureEngine');
const { calculateMatchExposureBooks } = require('../services/matchBetsHelper');
const { cancelUserOpenBet, checkAndMatchOpenBets } = require('../services/openBetMatcher');
const authMiddleware = require('../middleware/auth');
const Bet = require('../models/Bet');
const Match = require('../models/Match');
const User = require('../models/User');

const JWT_SECRET = process.env.JWT_SECRET || 'a7df1cecb1c78b4b7bab8261102f22ab98715c8877cccacc392786588d189e15';

test('Feature 1: Downline accounts cache stores and invalidates instantaneously', async () => {
  const parentId = 'parent_cache_test_1';
  const payload = {
    balancesIncluded: false,
    users: [
      { _id: 'u1', username: 'asad670', role: 'user', status: 'active', share: 0, downlineCount: 0 },
      { _id: 'u2', username: 'hajid35', role: 'master', status: 'active', share: 25, downlineCount: 3 },
    ],
    breadcrumbs: [{ username: 'malik50adn', role: 'supermaster', _id: parentId }],
  };

  await redisCache.setDownlineAccounts(parentId, payload, 60000);
  const hit = await redisCache.getDownlineAccounts(parentId);
  assert.ok(hit);
  assert.equal(hit.balancesIncluded, false);
  assert.equal(hit.users.length, 2);
  assert.equal(hit.users[0].username, 'asad670');

  await redisCache.invalidateDownlineCache(parentId);
  const afterInvalidate = await redisCache.getDownlineAccounts(parentId);
  assert.equal(afterInvalidate, null);
});

test('Feature 2: 30-minute absolute JWT expiration rejects expired tokens via auth middleware', () => {
  const token = jwt.sign({ userId: 'asad670', role: 'user' }, JWT_SECRET, { expiresIn: '30m' });
  const decoded = jwt.verify(token, JWT_SECRET);
  assert.equal(decoded.exp - decoded.iat, 1800, 'Token lifetime must be exactly 30 minutes (1800s)');

  // Expired token (31 minutes old)
  const expiredToken = jwt.sign(
    { userId: 'asad670', role: 'user', iat: Math.floor(Date.now() / 1000) - 1860, exp: Math.floor(Date.now() / 1000) - 60 },
    JWT_SECRET
  );

  let statusCode = 200;
  let body = null;
  let nextCalled = false;
  const req = { header: () => `Bearer ${expiredToken}` };
  const res = {
    status(c) { statusCode = c; return this; },
    json(b) { body = b; return this; },
  };
  authMiddleware(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 401);
  assert.equal(body.error, 'Token is not valid');
});

test('Feature 3a: Exact or incremented Back & Lay match immediately into Matched Bets; decremented rates go to OPEN bets', () => {
  // Back: live = 1.1, user increases to 1.3 -> MATCH immediately on placement
  const backIncreased = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 1.3,
    validOdds: [1.1],
    orderMode: 'MARKET',
    allowAboveRateMatch: true,
  });
  assert.equal(backIncreased.action, 'MATCH');
  assert.equal(backIncreased.executionOdds, 1.3);

  // Back: live = 1.3, user places exact 1.3 -> MATCH
  const backMatch = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 1.3,
    validOdds: [1.3],
    orderMode: 'MARKET',
    allowAboveRateMatch: true,
  });
  assert.equal(backMatch.action, 'MATCH');
  assert.equal(backMatch.executionOdds, 1.3);

  // Back: live = 1.3, user decreases odds to 1.1 -> MUST go to OPEN (NOT match at 1.3)
  const backDecreased = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 1.1,
    validOdds: [1.3],
    orderMode: 'OPEN',
    allowAboveRateMatch: true,
  });
  assert.equal(backDecreased.action, 'OPEN');
  assert.equal(backDecreased.executionOdds, 1.1);

  // Lay: live = 1.1, user increases odds to 1.3 -> MATCH immediately on placement
  const layIncreased = evaluateOddsExecution({
    betType: 'lay',
    marketType: 'match_odds',
    requestedOdds: 1.3,
    validOdds: [1.1],
    orderMode: 'MARKET',
    allowAboveRateMatch: true,
  });
  assert.equal(layIncreased.action, 'MATCH');
  assert.equal(layIncreased.executionOdds, 1.3);

  // Lay: live = 1.3, user decreases odds to 1.1 -> MUST go to OPEN
  const layDecreasedOpen = evaluateOddsExecution({
    betType: 'lay',
    marketType: 'match_odds',
    requestedOdds: 1.1,
    validOdds: [1.3],
    orderMode: 'OPEN',
    allowAboveRateMatch: true,
  });
  assert.equal(layDecreasedOpen.action, 'OPEN');
  assert.equal(layDecreasedOpen.executionOdds, 1.1);

  // Already-queued OPEN bet evaluated by openBetMatcher waits for exact live rate
  const openMatcherWait = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 1.1,
    validOdds: [1.3],
    orderMode: 'OPEN',
  });
  assert.equal(openMatcherWait.action, 'OPEN');

  const openMatcherHit = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 1.1,
    validOdds: [1.1],
    orderMode: 'OPEN',
  });
  assert.equal(openMatcherHit.action, 'MATCH');
  assert.equal(openMatcherHit.executionOdds, 1.1);
});

test('Feature 3b: Open bets do NOT show Profit/Loss until matched; matched bets DO show Profit/Loss', () => {
  const openBetOnly = [
    {
      _id: 'open_1',
      userId: 'bettor1',
      runner: 'India',
      stake: 1000,
      odds: 1.3,
      type: 'back',
      marketType: 'match_odds',
      status: 'OPEN',
    },
  ];

  const openBook = calculateMatchExposureBooks({
    betList: openBetOnly,
    teamA: 'India',
    teamB: 'Australia',
    isTestMatch: false,
    isAdminPerspective: false,
  });

  assert.deepEqual(openBook.byMarket.match_odds, {}, 'Open bet must not produce runner P/L');
  assert.equal(openBook.expMap['India'], undefined);
  assert.equal(openBook.expMap['Australia'], undefined);

  // Once matched -> P/L is calculated (+300 / -1000)
  const matchedBet = [{ ...openBetOnly[0], status: 'MATCHED' }];
  const matchedBook = calculateMatchExposureBooks({
    betList: matchedBet,
    teamA: 'India',
    teamB: 'Australia',
    isTestMatch: false,
    isAdminPerspective: false,
  });

  assert.equal(matchedBook.byMarket.match_odds['India'], 300);
  assert.equal(matchedBook.byMarket.match_odds['Australia'], -1000);
});

test('Feature 3c: cancelUserOpenBet atomically cancels open bet, refunds wallet, and prevents double cancel', async () => {
  const origFindOne = Bet.findOne;
  const origFindOneAndUpdate = Bet.findOneAndUpdate;
  const origUserFindOneAndUpdate = User.findOneAndUpdate;

  const mockBet = {
    _id: 'bet_open_cancel_1',
    userId: 'bettor1',
    matchId: 'm123',
    matchName: 'India v Australia',
    runner: 'India',
    stake: 1000,
    odds: 1.3,
    type: 'back',
    marketType: 'match_odds',
    status: 'OPEN',
    lockedAmount: 1000,
  };
  let wallet = 4000;
  const emittedEvents = [];

  Bet.findOne = async (q) => {
    if (String(q._id) === mockBet._id && String(q.userId).toLowerCase() === 'bettor1') {
      return { ...mockBet };
    }
    return null;
  };
  Bet.findOneAndUpdate = async (q, update) => {
    if (String(q._id) === mockBet._id && q.status?.$in?.includes(mockBet.status)) {
      const snapshot = { ...mockBet };
      Object.assign(mockBet, update.$set);
      return snapshot;
    }
    return null;
  };
  User.findOneAndUpdate = async (_q, update) => {
    wallet += update.$inc.walletBalance;
    return { username: 'bettor1', walletBalance: wallet, credit: 0 };
  };

  const mockIo = {
    emit: (ev, payload) => emittedEvents.push({ ev, payload }),
  };

  try {
    const res = await cancelUserOpenBet('bet_open_cancel_1', 'bettor1', mockIo);
    assert.equal(res.success, true);
    assert.equal(res.refunded, 1000);
    assert.equal(res.balance, 5000);
    assert.equal(mockBet.status, 'CANCELLED');
    assert.ok(emittedEvents.some(e => e.ev === 'wallet_updated'));
    assert.ok(emittedEvents.some(e => e.ev === 'bet_cancelled'));
    assert.ok(emittedEvents.some(e => e.ev === 'bet_settled'));

    // Second cancel attempt must fail cleanly without double refund
    await assert.rejects(
      () => cancelUserOpenBet('bet_open_cancel_1', 'bettor1', mockIo),
      /Only open\/unmatched bets can be cancelled/i
    );
    assert.equal(wallet, 5000);
  } finally {
    Bet.findOne = origFindOne;
    Bet.findOneAndUpdate = origFindOneAndUpdate;
    User.findOneAndUpdate = origUserFindOneAndUpdate;
  }
});
