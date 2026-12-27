'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Bet = require('../models/Bet');
const Match = require('../models/Match');
const User = require('../models/User');
const {
  checkAndMatchOpenBets,
  normalizeLiveMatchDoc,
  isOpenBetMarketSuspended,
} = require('../services/openBetMatcher');

test('normalizeLiveMatchDoc prefers live teamABack/teamALay over stale DB backOddsA/layOddsA', () => {
  const dbDoc = {
    matchId: 'id_test_norm',
    teamA: 'India',
    teamB: 'Sri Lanka',
    status: 'live',
    marketStatus: 'OPEN',
    backOddsA: 1.06,
    layOddsA: 1.07,
    backOddsB: 16,
    layOddsB: 18,
  };
  const livePayload = {
    teamABack: 1.04,
    teamALay: 1.05,
    teamBBack: 22,
    teamBLay: 24,
    marketStatus: 'OPEN',
    bookmakerMarketStatus: 'SUSPENDED',
    ballChaloo: false,
  };
  const normalized = normalizeLiveMatchDoc(livePayload, dbDoc);
  assert.equal(normalized.backOddsA, 1.04);
  assert.equal(normalized.layOddsA, 1.05);
  assert.equal(normalized.backOddsB, 22);
  assert.equal(normalized.layOddsB, 24);
  assert.equal(normalized.bookmakerMarketStatus, 'SUSPENDED');
});

test('isOpenBetMarketSuspended blocks matching on SUSPENDED, CLOSED, and BALL CHALOO', () => {
  assert.equal(isOpenBetMarketSuspended({ marketStatus: 'SUSPENDED' }, 'match_odds'), true);
  assert.equal(isOpenBetMarketSuspended({ marketStatus: 'CLOSED' }, 'match_odds'), true);
  assert.equal(isOpenBetMarketSuspended({ marketStatus: 'OPEN' }, 'match_odds'), false);
  assert.equal(isOpenBetMarketSuspended({ bookmakerMarketStatus: 'SUSPENDED' }, 'bookmaker'), true);
  assert.equal(isOpenBetMarketSuspended({ bookmakerMarketStatus: 'OPEN', ballChaloo: true }, 'bookmaker'), true);
  assert.equal(isOpenBetMarketSuspended({ bookmakerMarketStatus: 'OPEN', ballChaloo: false }, 'bookmaker'), false);
});

test('checkAndMatchOpenBets does NOT match against stale DB odds (1.06) when live teamABack is 1.04, and DOES match atomically when live hits exact rate (1.03)', async () => {
  const origBetFind = Bet.find;
  const origBetFindOneAndUpdate = Bet.findOneAndUpdate;
  const origMatchFindOne = Match.findOne;
  const origUserFindOneAndUpdate = User.findOneAndUpdate;

  const store = new Map([
    ['b_106', {
      _id: 'b_106',
      userId: 'neha',
      matchId: 'id_exact_1',
      matchName: 'India v Sri Lanka',
      runner: 'India',
      type: 'back',
      marketType: 'match_odds',
      odds: 1.06,
      effectiveOdds: null,
      stake: 4000,
      lockedAmount: 4000,
      status: 'OPEN',
    }],
    ['b_103', {
      _id: 'b_103',
      userId: 'neha',
      matchId: 'id_exact_1',
      matchName: 'India v Sri Lanka',
      runner: 'India',
      type: 'back',
      marketType: 'match_odds',
      odds: 1.03,
      effectiveOdds: null,
      stake: 4000,
      lockedAmount: 4000,
      status: 'OPEN',
    }],
  ]);

  let claimAttempts = 0;
  Bet.find = (query) => {
    const isMatchedQuery = query?.status?.$in?.includes('MATCHED');
    const items = Array.from(store.values()).filter((b) =>
      isMatchedQuery ? b.status === 'MATCHED' : b.status === 'OPEN'
    );
    items.lean = async () => items;
    return items;
  };
  Bet.findOneAndUpdate = async (filter, update) => {
    claimAttempts += 1;
    const item = store.get(filter._id);
    if (!item || !filter.status.$in.includes(item.status)) return null;
    Object.assign(item, update.$set);
    return item;
  };
  Match.findOne = () => ({
    lean: async () => ({
      matchId: 'id_exact_1',
      teamA: 'India',
      teamB: 'Sri Lanka',
      status: 'live',
      marketStatus: 'OPEN',
      backOddsA: 1.06, // STALE DB value!
      layOddsA: 1.07,
      backOddsB: 16,
      layOddsB: 18,
    }),
  });
  User.findOneAndUpdate = async () => ({ username: 'neha', walletBalance: 10000 });

  try {
    // 1. Live WS tick is 1.04 (NOT 1.06 and NOT 1.03), even though stale DB has 1.06 -> NEITHER may match!
    const m1 = await checkAndMatchOpenBets('id_exact_1', null, {
      teamABack: 1.04,
      teamALay: 1.05,
      teamBBack: 22,
      teamBLay: 24,
      marketStatus: 'OPEN',
      bookmakerMarketStatus: 'SUSPENDED',
      ballChaloo: false,
    }, { bypassThrottle: true });
    assert.equal(m1, 0, 'Must NOT match against stale DB odds 1.06 when live teamABack is 1.04');
    assert.equal(store.get('b_106').status, 'OPEN');
    assert.equal(store.get('b_103').status, 'OPEN');
    assert.equal(claimAttempts, 0);

    // 2. Live WS tick hits 1.03 while market is SUSPENDED -> STILL must NOT match!
    const mSuspended = await checkAndMatchOpenBets('id_exact_1', null, {
      teamABack: 1.03,
      teamALay: 1.04,
      teamBBack: 26,
      teamBLay: 27,
      marketStatus: 'SUSPENDED',
      bookmakerMarketStatus: 'SUSPENDED',
      ballChaloo: false,
    }, { bypassThrottle: true });
    assert.equal(mSuspended, 0);
    assert.equal(store.get('b_103').status, 'OPEN');

    // 3. Live WS tick hits exact 1.03 while market is OPEN -> ONLY b_103 matches atomically!
    const m2 = await checkAndMatchOpenBets('id_exact_1', null, {
      teamABack: 1.03,
      teamALay: 1.04,
      teamBBack: 26,
      teamBLay: 27,
      marketStatus: 'OPEN',
      bookmakerMarketStatus: 'SUSPENDED',
      ballChaloo: false,
    }, { bypassThrottle: true });
    assert.equal(m2, 1);
    assert.equal(store.get('b_103').status, 'MATCHED');
    assert.equal(store.get('b_103').odds, 1.03);
    assert.equal(store.get('b_106').status, 'OPEN');
    assert.equal(claimAttempts, 1);
  } finally {
    Bet.find = origBetFind;
    Bet.findOneAndUpdate = origBetFindOneAndUpdate;
    Match.findOne = origMatchFindOne;
    User.findOneAndUpdate = origUserFindOneAndUpdate;
  }
});
