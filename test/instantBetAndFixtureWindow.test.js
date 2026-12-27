'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { shouldIncludeFixture, isTargetBPExchFixture, getMatchScheduleWindow } = require('../services/fixtureFilter');
const { resolveUserEffectiveLimits, invalidateLimitCache } = require('../services/limitService');
const redisCache = require('../services/upstashRedisCache');
const { calculateMatchExposureBooks } = require('../services/matchBetsHelper');
const hierarchyHelper = require('../services/hierarchyHelper');
const scoreProviderManager = require('../services/scoreProviderManager');

test('Fixture filter accepts only important league/T20/Test/ODI/T10 matches within today and tomorrow', () => {
  const refNow = new Date('2026-12-07T09:00:00.000Z'); // 14:00 PKT on Dec 7
  const { windowStartMs, windowEndMs } = getMatchScheduleWindow(refNow, 300);

  // Window covers Dec 7 00:00 PKT -> Dec 8 23:59:59.999 PKT
  assert.equal(new Date(windowStartMs).toISOString(), '2026-12-06T19:00:00.000Z');
  assert.equal(new Date(windowEndMs).toISOString(), '2026-12-08T18:59:59.999Z');

  // Important IPL T20 match tomorrow -> accepted
  assert.equal(shouldIncludeFixture({
    sport: { sportName: 'Cricket' },
    tournament: { tournamentName: 'Indian Premier League' },
    participants: { participant1Name: 'Mumbai Indians', participant2Name: 'Chennai Super Kings' },
    startTime: Math.floor(new Date('2026-12-08T14:00:00.000Z').getTime() / 1000),
    status: { live: false, statusName: 'Pre-Game' },
  }, refNow), true);

  // Minor local / academy / practice / warm-up match EVEN IF LIVE -> rejected
  assert.equal(shouldIncludeFixture({
    matchId: 'minor_live_1',
    sport: { sportName: 'Cricket' },
    tournament: { tournamentName: 'District Academy Warm-Up Cup' },
    participants: { participant1Name: 'Lahore Academy XI', participant2Name: 'Karachi Club' },
    startTime: Math.floor(refNow.getTime() / 1000),
    status: 'live',
  }, refNow), false);

  // Unclassified minor domestic game EVEN IF LIVE -> rejected
  assert.equal(isTargetBPExchFixture({
    matchId: 'minor_live_2',
    sport: { sportName: 'Cricket' },
    tournament: { tournamentName: 'Local Inter-City Challenge' },
    participants: { participant1Name: 'City Tigers', participant2Name: 'Town Lions' },
    status: { live: true, statusName: 'InPlay' },
  }), false);

  // International Test / ODI / League-stage T20 -> accepted
  assert.equal(isTargetBPExchFixture({
    sport: { sportName: 'Cricket' },
    tournament: { tournamentName: 'ICC World Test Championship' },
    participants: { participant1Name: 'Australia', participant2Name: 'India' },
    status: { live: false, statusName: 'Pre-Game' },
  }), true);
});

test('resolveUserEffectiveLimits caches in L1 and Redis for zero-DB-roundtrip bet placement', async () => {
  const username = 'fast_limit_user_' + Date.now();
  const origFindByKey = hierarchyHelper.findUserByKey;
  const origGetAncestors = hierarchyHelper.getAncestorChain;
  let dbLookups = 0;

  hierarchyHelper.findUserByKey = async (key) => {
    dbLookups += 1;
    return {
      _id: new mongoose.Types.ObjectId(),
      username: String(key),
      role: 'user',
      status: 'active',
      bettingAllowed: true,
      maxBetSizes: { cricket: 250000 },
      profitLimits: { isEnabled: true, maxProfit: 1000000, cricket: 500000 },
    };
  };
  hierarchyHelper.getAncestorChain = async () => [
    { _id: new mongoose.Types.ObjectId(), username: 'master_parent', role: 'master', status: 'active', bettingAllowed: true },
  ];

  try {
    const first = await resolveUserEffectiveLimits(username);
    assert.equal(dbLookups, 1);
    assert.equal(first.parentUsername, 'master_parent');
    assert.equal(first.effectiveMaxBetSizes.cricket, 250000);

    // Second lookup hits L1 cache (0 DB lookups)
    const second = await resolveUserEffectiveLimits(username);
    assert.equal(dbLookups, 1);
    assert.equal(second.parentUsername, 'master_parent');

    // Verify Redis holds the cached limit payload
    const fromRedis = await redisCache.getUserLimits(username);
    assert.ok(fromRedis);
    assert.equal(fromRedis.parentUsername, 'master_parent');
  } finally {
    hierarchyHelper.findUserByKey = origFindByKey;
    hierarchyHelper.getAncestorChain = origGetAncestors;
    invalidateLimitCache(username);
  }
});

test('Instant bet placement exposure helper computes user runner P/L immediately in memory', () => {
  const book = calculateMatchExposureBooks({
    betList: [
      {
        _id: 'b1',
        userId: 'player1',
        runner: 'India',
        stake: 1000,
        odds: 1.8,
        type: 'back',
        marketType: 'match_odds',
        status: 'MATCHED',
      },
    ],
    teamA: 'India',
    teamB: 'Pakistan',
    isTestMatch: false,
    isAdminPerspective: false,
  });

  assert.equal(book.expMap['India'], 800);
  assert.equal(book.expMap['Pakistan'], -1000);
  assert.equal(book.byMarket.match_odds['India'], 800);
});

test('ScoreProviderManager runs strictly in Roanuz-only mode', () => {
  assert.equal(scoreProviderManager._getMode(), 'roanuz');
  assert.equal(scoreProviderManager.activeProvider, 'roanuz');
  assert.equal(scoreProviderManager.getStatus().sportmonks, undefined);
});

test('L1 user-match-bets cache stores, reads, and invalidates in 0ms', () => {
  const sampleBets = [{ matchId: 'id2702394576', runner: 'India', stake: 1000, odds: 1.9, type: 'back', status: 'MATCHED' }];
  redisCache.setUserMatchBets('neha', 'id2702394576', sampleBets, 15000);
  const hit = redisCache.getUserMatchBets('NEHA', '2702394576');
  assert.equal(Array.isArray(hit), true);
  assert.equal(hit.length, 1);
  assert.equal(hit[0].runner, 'India');

  redisCache.invalidateUserMatchBets('neha', 'id2702394576');
  assert.equal(redisCache.getUserMatchBets('neha', '2702394576'), null);
});

test('L1 bet-match cache stores, reads, and invalidates in 0ms', () => {
  const sampleMatch = { matchId: 'id2702394576', teamA: 'Kuwait', teamB: 'Jersey', marketStatus: 'OPEN', layOddsA: 7 };
  redisCache.setBetMatch('id2702394576', sampleMatch, 1000);
  const hit = redisCache.getBetMatch('2702394576');
  assert.ok(hit);
  assert.equal(hit.teamA, 'Kuwait');
  assert.equal(hit.layOddsA, 7);

  redisCache.invalidateBetMatch('2702394576');
  assert.equal(redisCache.getBetMatch('id2702394576'), null);
});

test('SupabaseService backs off gracefully on Database connection error without spamming', async () => {
  const { SupabaseService } = require('../services/supabaseService');
  let calls = 0;
  const makeDownClient = () => ({
    from() {
      calls += 1;
      const chain = {
        delete() { return chain; },
        in() { return chain; },
        select() { return Promise.resolve({ data: null, error: { code: 'PGRST000', message: 'Database connection error.' } }); },
        limit() { return Promise.resolve({ data: null, error: { code: 'PGRST000', message: 'Database connection error.' } }); },
      };
      return chain;
    },
  });

  const svc = new SupabaseService({
    nodes: [
      { name: 'primary', url: 'https://p.supabase.co', client: makeDownClient() },
      { name: 'secondary', url: 'https://s.supabase.co', client: makeDownClient() },
    ],
  });

  const r1 = await svc.deleteMatchResultsByIds(['m1']);
  assert.equal(r1.deletedCount, 0);
  assert.equal(calls, 2);

  // Second call during cooldown must skip without hammering the down DBs
  const r2 = await svc.deleteMatchResultsByIds(['m1']);
  assert.equal(r2.deletedCount, 0);
  assert.equal(r2.skipped, true);
  assert.equal(calls, 2);

  const health = await svc.healthCheck();
  assert.equal(health.reachable, false);
  assert.equal(health.nodes[0].reachable, false);
  assert.equal(health.nodes[1].reachable, false);
});
