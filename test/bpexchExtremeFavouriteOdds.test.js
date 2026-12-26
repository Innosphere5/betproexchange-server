'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractRunnerDepthFromQuote } = require('../services/oddspapiCricketCatalog');
const oddsApiLiveService = require('../services/oddsApiLiveService');
const fancyMarketsService = require('../services/fancyMarketsService');
const Match = require('../models/Match');

test('extractRunnerDepthFromQuote preserves blank Back/Lay sides on exchange winning-stage quotes', () => {
  // Favourite at 1.01 floor: availableToBack is EMPTY, availableToLay is [1.01]
  const favQuote = {
    marketId: 271,
    outcomeId: 271,
    price: 1.01,
    active: true,
    meta: {
      availableToBack: [],
      availableToLay: [{ price: 1.01, size: 132800000 }],
    },
  };
  const favDepth = extractRunnerDepthFromQuote(favQuote, true, '100');
  assert.equal(favDepth.back, 0, 'Empty availableToBack must stay empty (not fabricated from quote.price)');
  assert.deepEqual(favDepth.backOdds, []);
  assert.equal(favDepth.lay, 1.01);
  assert.equal(favDepth.layVol, '132.8M');
  assert.deepEqual(favDepth.layOdds, [{ price: 1.01, volume: '132.8M' }]);

  // Underdog at 1000 ceiling: availableToBack is [1000], availableToLay is EMPTY
  const dogQuote = {
    marketId: 271,
    outcomeId: 272,
    price: 1000,
    active: true,
    meta: {
      availableToBack: [{ price: 1000, size: 40700 }],
      availableToLay: [],
    },
  };
  const dogDepth = extractRunnerDepthFromQuote(dogQuote, true, '100');
  assert.equal(dogDepth.back, 1000);
  assert.equal(dogDepth.backVol, '40.7K');
  assert.deepEqual(dogDepth.backOdds, [{ price: 1000, volume: '40.7K' }]);
  assert.equal(dogDepth.lay, 0, 'Empty availableToLay must stay empty (not fabricated as 1000)');
  assert.deepEqual(dogDepth.layOdds, []);
});

test('computeBookmakerOdds suspends Bookmaker at winning stage / one-sided book (matches bpexch.live)', () => {
  const { computeBookmakerOdds } = oddsApiLiveService;

  // One-sided winning stage (Adelaide Strikers fav, Sydney Thunder underdog)
  const oneSidedA = computeBookmakerOdds({
    teamABack: null,
    teamALay: 1.01,
    teamBBack: 1000,
    teamBLay: null,
    isTestMatch: false,
  });
  assert.equal(oneSidedA.bmStatus, 'SUSPENDED');
  assert.equal(oneSidedA.bmBackA, null);
  assert.equal(oneSidedA.bmLayA, null);
  assert.equal(oneSidedA.bmBackB, null);
  assert.equal(oneSidedA.bmLayB, null);

  // Reversed: Team B is overwhelming favourite
  const oneSidedB = computeBookmakerOdds({
    teamABack: 1000,
    teamALay: null,
    teamBBack: null,
    teamBLay: 1.01,
    isTestMatch: false,
  });
  assert.equal(oneSidedB.bmStatus, 'SUSPENDED');
  assert.equal(oneSidedB.bmBackA, null);
  assert.equal(oneSidedB.bmLayA, null);
  assert.equal(oneSidedB.bmBackB, null);
  assert.equal(oneSidedB.bmLayB, null);

  // Two-sided 1.01 / 1.02 end-game input also suspends under BM_MIN_FAV_PRICE=1.05 guard
  const floorTwoSided = computeBookmakerOdds({
    teamABack: 1.01,
    teamALay: 1.02,
    teamBBack: 1000,
    teamBLay: 1000,
    isTestMatch: false,
  });
  assert.equal(floorTwoSided.bmStatus, 'SUSPENDED');
  assert.equal(floorTwoSided.bmBackA, null);
  assert.equal(floorTwoSided.bmLayA, null);
  assert.equal(floorTwoSided.bmBackB, null);
  assert.equal(floorTwoSided.bmLayB, null);
});

test('processOddsForEvent emits bpexch.live blank sides at extreme favourite stage (Adelaide vs Sydney scenario)', async () => {
  const eventId = 'ev_bpexch_extreme_win';
  const matchId = 'id_bpexch_extreme_win';
  const origFindOne = Match.findOne;
  const origUpdateOne = Match.updateOne;
  const origIo = oddsApiLiveService.io;
  const emitted = [];

  Match.updateOne = async () => ({ acknowledged: true });
  Match.findOne = async () => ({
    matchId,
    teamA: 'Adelaide Strikers',
    teamB: 'Sydney Thunder',
    league: 'BBL T20',
    status: 'live',
    isTestMatch: false,
    score: {
      teamA_runs: '0/0',
      teamB_runs: '133/9',
      overs: '20',
      target: 134,
      innings: 2,
      battingTeam: 'teamB',
    },
  });
  oddsApiLiveService.io = {
    emit: (ev, payload) => {
      if (ev === 'market_odds_update') emitted.push(payload);
    },
    to: () => ({ emit: () => {} }),
  };

  try {
    oddsApiLiveService.eventToMatchId.set(eventId, matchId);
    oddsApiLiveService.eventToMatchIds.set(eventId, new Set([matchId]));
    oddsApiLiveService.eventMetadata.set(eventId, {
      home: 'Adelaide Strikers',
      away: 'Sydney Thunder',
      league: 'BBL T20',
      isLive: true,
    });
    oddsApiLiveService.oddsCache.delete(matchId);
    oddsApiLiveService.swapCache.delete(matchId);

    const payload = {
      fixtureId: eventId,
      odds: {
        'betfair-ex': {
          qA: {
            marketId: 271,
            outcomeId: 271,
            price: 1.01,
            active: true,
            meta: {
              availableToBack: [],
              availableToLay: [{ price: 1.01, size: 132800000 }],
            },
          },
          qB: {
            marketId: 271,
            outcomeId: 272,
            price: 1000,
            active: true,
            meta: {
              availableToBack: [{ price: 1000, size: 40700 }],
              availableToLay: [],
            },
          },
        },
      },
    };

    await oddsApiLiveService.processOddsForEvent(payload);
    assert.ok(emitted.length >= 1, 'Expected market_odds_update to be emitted');
    const last = emitted[emitted.length - 1];

    // Match Odds: Adelaide blank Back / Lay 1.01; Sydney Back 1000 / blank Lay
    assert.equal(last.runners[0].back, null);
    assert.equal(last.runners[0].lay, 1.01);
    assert.deepEqual(last.matchOddsDepth.teamABack, []);
    assert.equal(last.matchOddsDepth.teamALay[0].price, 1.01);

    assert.equal(last.runners[1].back, 1000);
    assert.equal(last.runners[1].lay, null);
    assert.equal(last.matchOddsDepth.teamBBack[0].price, 1000);
    assert.deepEqual(last.matchOddsDepth.teamBLay, []);

    // Bookmaker: SUSPENDED with null prices on one-sided / end-game exchange books
    assert.equal(last.bookmakerMarketStatus, 'SUSPENDED');
    assert.equal(last.bookmakerRunners[0].back, null);
    assert.equal(last.bookmakerRunners[0].lay, null);
    assert.equal(last.bookmakerRunners[1].back, null);
    assert.equal(last.bookmakerRunners[1].lay, null);
  } finally {
    Match.findOne = origFindOne;
    Match.updateOne = origUpdateOne;
    oddsApiLiveService.io = origIo;
    oddsApiLiveService.eventToMatchId.delete(eventId);
    oddsApiLiveService.eventToMatchIds.delete(eventId);
    oddsApiLiveService.eventMetadata.delete(eventId);
    oddsApiLiveService.oddsCache.delete(matchId);
    oddsApiLiveService.swapCache.delete(matchId);
    oddsApiLiveService.eventQuotes.delete(eventId);
    if (oddsApiLiveService.writeQueue) oddsApiLiveService.writeQueue.delete(matchId);
  }
});

test('extractTiedMatch fallback hides No Back when Yes is at 1000 ceiling', () => {
  const tied = fancyMarketsService.extractTiedMatch({
    'betfair-ex': {
      qTie: {
        marketId: 273,
        outcomeId: 274,
        outcomeName: 'X',
        active: true,
        meta: {
          availableToBack: [{ price: 1000, size: 17100 }],
          availableToLay: [],
        },
      },
    },
  }, {});
  assert.deepEqual(tied.runners[0].backOdds.map((o) => o.price), [1000]);
  assert.deepEqual(tied.runners[0].layOdds, []);
  assert.deepEqual(tied.runners[1].backOdds, []);
  assert.deepEqual(tied.runners[1].layOdds.map((o) => o.price), [1.01]);
});
