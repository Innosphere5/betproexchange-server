'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { UserCreationPipeline } = require('../services/userCreationPipeline');
const fancyMarketsService = require('../services/fancyMarketsService');
const {
  formatRoanuzBallBadge,
  formatReprBadge,
  normalizeThisOverDisplay,
  parseRoanuzMatch,
} = require('../services/roanuzScoreService');
const { extractRunnerDepthFromQuote } = require('../services/oddspapiCricketCatalog');
const { computeLimitedOversWinProb } = require('../services/matchWinProbability');
const { evaluateOddsExecution } = require('../services/exposureEngine');
const oddsApiLiveService = require('../services/oddsApiLiveService');

// ── Issue 1: Cache-First + Write-Behind Fast Account Creation ─────────────────
test('Issue 1: UserCreationPipeline stores in cache immediately and flushes async to main DB', async () => {
  const pipeline = new UserCreationPipeline();
  const savedUsers = [];
  const insertedTxs = [];
  let syncedProfitRecord = null;
  let saveAttempts = 0;

  class MockUser {
    constructor(data) {
      Object.assign(this, data);
    }
    async save() {
      saveAttempts += 1;
      if (saveAttempts === 1) {
        throw new Error('Transient DB blip');
      }
      await new Promise((r) => setTimeout(r, 25));
      savedUsers.push(this);
      return this;
    }
  }
  MockUser.updateOne = async () => ({ acknowledged: true });

  const MockTransaction = {
    async insertMany(txs) {
      insertedTxs.push(...txs);
    },
  };

  const parentObj = { _id: 'parent123', username: 'master1', role: 'master' };
  const created = await pipeline.createAndQueueUser({
    userData: {
      _id: 'u_fast_1',
      username: 'fast_bettor',
      password: 'hashed_pw',
      role: 'user',
      share: 0,
      parentId: 'parent123',
      walletBalance: 5000,
      credit: 0,
      allowSettlement: false,
    },
    txsToInsert: [{ userId: 'fast_bettor', amount: 5000, type: 'LOAD_BALANCE' }],
    parent: parentObj,
    deductedBalance: 5000,
    models: { User: MockUser, Transaction: MockTransaction },
    syncProfitLimitFn: async (u) => { syncedProfitRecord = u.username; },
  });

  // Immediately available in cache BEFORE DB persistence finishes
  assert.equal(created.username, 'fast_bettor');
  assert.equal(pipeline.hasCachedUsername('fast_bettor'), true);
  assert.equal((await pipeline.getCachedUser('fast_bettor')).walletBalance, 5000);
  assert.equal((await pipeline.getPendingChildren('parent123')).length, 1);

  // Await async retry & write-behind completion
  await pipeline.waitForFlush();

  assert.equal(saveAttempts, 2, 'Should retry transient failure cleanly');
  assert.equal(savedUsers.length, 1);
  assert.equal(insertedTxs.length, 1);
  assert.equal(syncedProfitRecord, 'fast_bettor');
  assert.equal(pipeline.hasCachedUsername('fast_bettor'), false, 'Cache pending cleared once DB commits');
});

// ── Issue 2: Figure Universal Rate 8.85 Never Suspended ───────────────────────
test('Issue 2: Figure market uses universal 8.85 rate and never suspends', async () => {
  const pricingMod = await import('../services/pricing/pricingEngine.js');
  const suspMod = await import('../services/suspension/suspensionEngine.js');

  const upcomingMatch = {
    matchId: 'fig_m1',
    teamA: 'India',
    teamB: 'Australia',
    status: 'upcoming',
    format: 't20',
    score: { overs: '0.0', teamA_runs: '0/0', teamB_runs: '0/0' },
  };
  const liveEndZoneMatch = {
    matchId: 'fig_m2',
    teamA: 'India',
    teamB: 'Australia',
    status: 'live',
    format: 't20',
    score: { overs: '14.5', wickets: 4, battingTeam: 'teamA', teamA_runs: '132/4', teamB_runs: '0/0' },
  };

  for (const m of [upcomingMatch, liveEndZoneMatch]) {
    const computed = pricingMod.computeMatchOdds(m);
    assert.ok(computed.figureMarkets.length > 0);
    for (const fig of computed.figureMarkets) {
      assert.equal(fig.status, 'OPEN');
      assert.equal(fig.digits.length, 10);
      assert.ok(fig.digits.every((d) => d.odds === 8.85 && d.status === 'OPEN'));
    }

    const extracted = fancyMarketsService.extractFigureMarkets(null, m, null);
    assert.equal(extracted[0].status, 'OPEN');
    assert.ok(extracted[0].digits.every((d) => d.odds === 8.85 && d.status === 'OPEN'));
  }

  // Suspension engine must keep Figure OPEN even if passed a SUSPENDED/held figure doc on stale live feed
  const staleSuspendedMatch = {
    matchId: 'fig_m3',
    status: 'upcoming',
    score: { overs: '0.0', lastUpdated: new Date(Date.now() - 999999) },
    fancyMarkets: [],
    evenOddMarkets: [],
    figureMarkets: [
      {
        name: 'INDIA 6 OVER TOTAL LAST FIGURE',
        status: 'SUSPENDED',
        manualHold: true,
        reasons: ['MANUAL', 'NOT_LIVE'],
        digits: Array.from({ length: 10 }, (_, i) => ({ digit: i, odds: 9.2, status: 'SUSPENDED' })),
      },
    ],
  };

  const suspRes = await suspMod.evaluateMatch('fig_m3', { match: staleSuspendedMatch });
  assert.ok(suspRes?.figureMarkets?.length === 1);
  assert.equal(suspRes.figureMarkets[0].status, 'OPEN');
  assert.deepEqual(suspRes.figureMarkets[0].reasons, []);
  assert.ok(suspRes.figureMarkets[0].digits.every((d) => d.odds === 8.85 && d.status === 'OPEN'));
});

// ── Issue 3: Scorecard This Over (No "4B"/"6B", Max 6 Balls) ──────────────────
test('Issue 3: Roanuz boundary runs display as "4" and "6" (never "4B"/"6B") and over caps at 6 balls', () => {
  assert.equal(formatRoanuzBallBadge({ repr: 'b4', ball_type: 'normal', batsman: { runs: 4, is_four: true }, team_score: { runs: 4 } }), '4');
  assert.equal(formatRoanuzBallBadge({ repr: 'b6', ball_type: 'normal', batsman: { runs: 6, is_six: true }, team_score: { runs: 6 } }), '6');
  assert.equal(formatReprBadge('b4'), '4');
  assert.equal(formatReprBadge('b6'), '6');
  assert.equal(formatReprBadge('wd1'), 'Wd');
  assert.equal(formatReprBadge('w'), 'W');

  assert.deepEqual(
    normalizeThisOverDisplay(['1', 'Wd', '0', '4B', '1', 'Nb', '6B', '2']),
    ['0', '4', '1', 'Nb', '6', '2']
  );

  const roanuzSample = {
    key: 'm_rz_1',
    status: 'started',
    format: 't20',
    teams: { a: { name: 'Team A' }, b: { name: 'Team B' } },
    play: {
      innings: { a_1: { score: { runs: 120 }, wickets: 3 } },
      overs_per_innings: 20,
      live: {
        batting_team: 'a',
        innings: 'a_1',
        score: { runs: 120, wickets: 3, overs: [14, 5], run_rate: 8.1 },
        recent_overs_repr: [
          { overnumber: 14, ball_repr: ['r1', 'b4', 'r0', 'wd1', 'b6', 'r1', 'r2', 'r0'] },
        ],
      },
    },
  };

  const bbb6Sample = {
    data: {
      over: {
        index: { innings: 'a_1', over_number: 15 },
        balls: [
          { key: '1', overs: [14, 1], repr: 'r1', ball_type: 'normal', batsman: { runs: 1 }, team_score: { runs: 1 } },
          { key: '2', overs: [14, 2], repr: 'b4', ball_type: 'normal', batsman: { runs: 4, is_four: true }, team_score: { runs: 4 } },
          { key: '3', overs: [14, 3], repr: 'r0', ball_type: 'normal', batsman: { runs: 0 }, team_score: { runs: 0 } },
          { key: '4', overs: [14, 4], repr: 'r1', ball_type: 'normal', batsman: { runs: 1 }, team_score: { runs: 1 } },
          { key: '5', overs: [14, 5], repr: 'b6', ball_type: 'normal', batsman: { runs: 6, is_six: true }, team_score: { runs: 6 } },
          { key: '6', overs: [14, 6], repr: 'r2', ball_type: 'normal', batsman: { runs: 2 }, team_score: { runs: 2 } },
        ],
      },
    },
  };

  const parsed6 = parseRoanuzMatch(roanuzSample, bbb6Sample);
  assert.deepEqual(parsed6.thisOver, ['1', '4', '0', '1', '6', '2']);

  const bbb8Sample = {
    data: {
      over: {
        index: { innings: 'a_1', over_number: 15 },
        balls: [
          { key: '1', overs: [14, 1], repr: 'r1', ball_type: 'normal', batsman: { runs: 1 }, team_score: { runs: 1 } },
          { key: '2', overs: [14, 2], repr: 'b4', ball_type: 'normal', batsman: { runs: 4, is_four: true }, team_score: { runs: 4 } },
          { key: '3', overs: [14, 3], repr: 'r0', ball_type: 'normal', batsman: { runs: 0 }, team_score: { runs: 0 } },
          { key: '4', overs: [14, 3], repr: 'wd1', ball_type: 'wide', team_score: { runs: 1 } },
          { key: '5', overs: [14, 4], repr: 'b6', ball_type: 'normal', batsman: { runs: 6, is_six: true }, team_score: { runs: 6 } },
          { key: '6', overs: [14, 5], repr: 'r1', ball_type: 'normal', batsman: { runs: 1 }, team_score: { runs: 1 } },
          { key: '7', overs: [14, 5], repr: 'r2', ball_type: 'normal', batsman: { runs: 2 }, team_score: { runs: 2 } },
          { key: '8', overs: [14, 6], repr: 'r0', ball_type: 'normal', batsman: { runs: 0 }, team_score: { runs: 0 } },
        ],
      },
    },
  };

  const parsed = parseRoanuzMatch(roanuzSample, bbb8Sample);
  assert.ok(parsed.thisOver.length <= 6, `thisOver must have <= 6 balls, got ${parsed.thisOver.length}`);
  assert.equal(parsed.thisOver.some((b) => /\d+B/i.test(b)), false, 'No ball badge may contain B boundary suffix');
  assert.ok(parsed.thisOver.includes('6'));
});

// ── Issue 4: Live Oddspapi Pipeline Reaches 100+ When Heavy Favourite Leads ────
test('Issue 4: Exchange ladder sorting, 1-sided tail reconstruction, soft-bookie reconciliation, and 1st-inn extreme probs produce 100+', async () => {
  // 4a. Exchange ladder sorts availableToBack highest-first
  const depth = extractRunnerDepthFromQuote({
    price: 9.0,
    meta: {
      availableToBack: [{ price: 8, size: 10 }, { price: 150, size: 20 }],
      availableToLay: [{ price: 200, size: 10 }, { price: 160, size: 15 }],
    },
  }, true, '100');
  assert.equal(depth.back, 150);
  assert.equal(depth.lay, 160);

  // 4b. 1st-innings severe collapse in T20 (50/9 in 10 overs) reaches >= 100 odds for collapsing team
  const collapse1st = computeLimitedOversWinProb(
    { teamA_runs: '50/9', teamB_runs: '0/0', overs: '10.0', wickets: 9, innings: 1, battingTeam: 'teamA' },
    { format: 't20', teamA: 'Team A', teamB: 'Team B' },
    {}
  );
  assert.ok(1 / collapse1st.probA >= 100, `Expected collapsed team implied odds >= 100, got ${1 / collapse1st.probA}`);

  // 4c. Soft bookie (Pinnacle capping at 8.5) during blowout 2nd-innings chase is overridden to 100+
  oddsApiLiveService.eventMetadata.set('ev_test_blowout', {
    eventId: 'ev_test_blowout',
    home: 'Sharjah Warriors',
    away: 'Gulf Giants',
    isLive: true,
  });
  oddsApiLiveService.addEventMatchLink('ev_test_blowout', 'm_blowout_1', { primary: true });

  await oddsApiLiveService.processOddsForEvent({
    fixtureId: 'ev_test_blowout',
    _dbMatch: {
      matchId: 'm_blowout_1',
      teamA: 'Sharjah Warriors',
      teamB: 'Gulf Giants',
      status: 'live',
      format: 't20',
      score: {
        teamA_runs: '203/6',
        teamB_runs: '111/7',
        overs: '15.5',
        wickets: 7,
        target: 204,
        remBalls: 25,
        innings: 2,
        battingTeam: 'teamB',
      },
    },
    odds: {
      pinnacle: {
        q1: { marketId: 271, outcomeId: 1, price: 1.08, active: true },
        q2: { marketId: 271, outcomeId: 2, price: 8.5, active: true },
      },
    },
  });

  const cachedBlowout = oddsApiLiveService.oddsCache.get('m_blowout_1');
  assert.ok(cachedBlowout, 'Odds must be cached for blowout match');
  assert.ok(cachedBlowout.teamBBack >= 100, `Underdog odds must unlock 100+, got ${cachedBlowout.teamBBack}`);

  // 4d. 1-sided Betfair Exchange (fav 1.01 active, underdog suspended/empty) reconstructs 1000 instead of falling back to Pinnacle 8.0
  oddsApiLiveService.eventMetadata.set('ev_test_onesided', {
    eventId: 'ev_test_onesided',
    home: 'India',
    away: 'Zimbabwe',
    isLive: true,
  });
  oddsApiLiveService.addEventMatchLink('ev_test_onesided', 'm_onesided_1', { primary: true });

  await oddsApiLiveService.processOddsForEvent({
    fixtureId: 'ev_test_onesided',
    odds: {
      'betfair-ex': {
        q1: { marketId: 271, outcomeId: 1, price: 1.01, active: true },
        q2: { marketId: 271, outcomeId: 2, price: 0, active: false },
      },
      pinnacle: {
        q1: { marketId: 271, outcomeId: 1, price: 1.07, active: true },
        q2: { marketId: 271, outcomeId: 2, price: 8.0, active: true },
      },
    },
  });

  const cachedOneSided = oddsApiLiveService.oddsCache.get('m_onesided_1');
  assert.ok(cachedOneSided);
  assert.equal(cachedOneSided.teamABack, 1.01);
  assert.ok(cachedOneSided.teamBBack >= 100, `1-sided exchange leg must reconstruct >= 100 (got ${cachedOneSided.teamBBack})`);
});

// ── Issue 5: Reject Bets When Decimal Odds >= 100 ─────────────────────────────
test('Issue 5: Bets at odds >= 100 are rejected for Match Odds/Bookmaker, while Fancy run lines >= 100 stay allowed', () => {
  const blockedMarket100 = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 100,
    validOdds: [100],
    orderMode: 'MARKET',
  });
  assert.equal(blockedMarket100.action, 'CANCEL');
  assert.match(blockedMarket100.reason, /100/);

  const blocked1000 = evaluateOddsExecution({
    betType: 'lay',
    marketType: 'bookmaker',
    requestedOdds: 1000,
    validOdds: [1000],
    orderMode: 'MARKET',
  });
  assert.equal(blocked1000.action, 'CANCEL');

  const blockedOpenAbove100 = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 150,
    validOdds: [10],
    orderMode: 'OPEN',
  });
  assert.equal(blockedOpenAbove100.action, 'CANCEL');

  // 99.00 stays allowed cleanly
  const allowed99 = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 95,
    validOdds: [95],
    orderMode: 'MARKET',
  });
  assert.equal(allowed99.action, 'MATCH');

  // Betfair Fancy run line (e.g., 145 runs) >= 100 MUST still match
  const allowedLine145 = evaluateOddsExecution({
    betType: 'back',
    marketType: 'betfair_fancy',
    requestedOdds: 145,
    validOdds: [145],
    orderMode: 'MARKET',
  });
  assert.equal(allowedLine145.action, 'MATCH');
});
