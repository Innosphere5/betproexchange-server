const test = require('node:test');
const assert = require('node:assert/strict');

const oddsApiLiveService = require('../services/oddsApiLiveService');
const Match = require('../models/Match');

function cleanupMatch(eventId, matchId) {
  oddsApiLiveService.eventMetadata.delete(eventId);
  oddsApiLiveService.eventQuotes.delete(eventId);
  oddsApiLiveService.eventToMatchIds.delete(eventId);
  oddsApiLiveService.eventToMatchId.delete(eventId);
  oddsApiLiveService.swapCache.delete(matchId);
  oddsApiLiveService.oddsCache.delete(matchId);
  oddsApiLiveService.writeQueue.delete(matchId);
  oddsApiLiveService.syntheticSyncTimes.delete(matchId);
  if (oddsApiLiveService.lastExchangeQuoteAt) {
    const clean = String(matchId).replace(/^id/i, '');
    oddsApiLiveService.lastExchangeQuoteAt.delete(String(matchId));
    oddsApiLiveService.lastExchangeQuoteAt.delete(clean);
    oddsApiLiveService.lastExchangeQuoteAt.delete(`id${clean}`);
  }
}

test('WS delta carrying >=2 side quotes NEVER wipes Match Odds 271 or falls back to Pinnacle', async () => {
  const eventId = 'ev_stab_delta_1';
  const matchId = 'id_stab_delta_1';
  const origFindOne = Match.findOne;
  const origUpdateOne = Match.updateOne;
  Match.updateOne = async () => ({ acknowledged: true });
  Match.findOne = async () => ({
    matchId,
    teamA: 'India',
    teamB: 'Australia',
    status: 'live',
    isTestMatch: false,
  });

  try {
    oddsApiLiveService.eventMetadata.set(eventId, {
      eventId,
      home: 'India',
      away: 'Australia',
      league: 'ODI',
      isLive: true,
    });
    oddsApiLiveService.addEventMatchLink(eventId, matchId, { primary: true });

    await oddsApiLiveService.processOddsForEvent({
      fixtureId: eventId,
      odds: {
        'betfair-ex': {
          qHome: {
            marketId: 271,
            outcomeId: 271,
            price: 1.81,
            active: true,
            meta: {
              availableToBack: [{ price: 1.81, size: 500000 }],
              availableToLay: [{ price: 1.82, size: 400000 }],
            },
          },
          qAway: {
            marketId: 271,
            outcomeId: 272,
            price: 2.02,
            active: true,
            meta: {
              availableToBack: [{ price: 2.02, size: 300000 }],
              availableToLay: [{ price: 2.04, size: 250000 }],
            },
          },
        },
        pinnacle: {
          qP1: { marketId: 271, outcomeId: 271, price: 1.91, active: true },
          qP2: { marketId: 271, outcomeId: 272, price: 1.85, active: true },
        },
      },
    }, { isFullSnapshot: true });

    let cached = oddsApiLiveService.oddsCache.get(matchId);
    assert.equal(cached.teamABack, 1.81);
    assert.equal(cached.teamBBack, 2.02);
    assert.equal(cached.bookmaker, 'betfair-ex');

    await oddsApiLiveService.processOddsForEvent({
      fixtureId: eventId,
      odds: {
        'betfair-ex': {
          qLine1: { marketId: 2721992, outcomeId: 1, handicap: 175.5, price: 1.94, active: true },
          qLine2: { marketId: 2721993, outcomeId: 2, handicap: 175.5, price: 1.96, active: true },
        },
      },
    });

    cached = oddsApiLiveService.oddsCache.get(matchId);
    assert.equal(cached.teamABack, 1.81);
    assert.equal(cached.teamBBack, 2.02);
    assert.equal(cached.bookmaker, 'betfair-ex');
  } finally {
    Match.findOne = origFindOne;
    Match.updateOne = origUpdateOne;
    cleanupMatch(eventId, matchId);
  }
});

test('Transient Betfair runner pause holds exchange rate (1.81/2.02) instead of flashing 273 or Pinnacle (1.91/1.85)', async () => {
  const eventId = 'ev_stab_pause_2';
  const matchId = 'id_stab_pause_2';
  const origFindOne = Match.findOne;
  const origUpdateOne = Match.updateOne;
  Match.updateOne = async () => ({ acknowledged: true });
  Match.findOne = async () => ({
    matchId,
    teamA: 'England',
    teamB: 'Pakistan',
    status: 'live',
    isTestMatch: false,
  });

  try {
    oddsApiLiveService.eventMetadata.set(eventId, {
      eventId,
      home: 'England',
      away: 'Pakistan',
      league: 'T20I',
      isLive: true,
    });
    oddsApiLiveService.addEventMatchLink(eventId, matchId, { primary: true });

    await oddsApiLiveService.processOddsForEvent({
      fixtureId: eventId,
      odds: {
        'betfair-ex': {
          qHome: { marketId: 271, outcomeId: 271, price: 1.81, active: true },
          qAway: { marketId: 271, outcomeId: 272, price: 2.02, active: true },
          q273_1: { marketId: 273, outcomeId: 1, price: 1.91, active: true },
          q273_2: { marketId: 273, outcomeId: 2, price: 1.85, active: true },
        },
        pinnacle: {
          qP1: { marketId: 271, outcomeId: 271, price: 1.91, active: true },
          qP2: { marketId: 271, outcomeId: 272, price: 1.85, active: true },
        },
      },
    }, { isFullSnapshot: true });

    await oddsApiLiveService.processOddsForEvent({
      fixtureId: eventId,
      odds: {
        'betfair-ex': {
          qAway: { marketId: 271, outcomeId: 272, price: 0, active: false },
        },
      },
    });

    const afterPause = oddsApiLiveService.oddsCache.get(matchId);
    assert.equal(afterPause.teamABack, 1.81);
    assert.equal(afterPause.teamBBack, 2.02);
    assert.equal(afterPause.bookmaker, 'betfair-ex');
  } finally {
    Match.findOne = origFindOne;
    Match.updateOne = origUpdateOne;
    cleanupMatch(eventId, matchId);
  }
});

test('hasFreshExchangeQuotes normalizes id prefixes and blocks premature synthetic overwrite', async () => {
  const eventId = 'ev_stab_synth_3';
  const matchId = '2703874999';
  const mockDoc = {
    matchId,
    oddsApiEventId: eventId,
    teamA: 'Sharjah Warriors',
    teamB: 'Abu Dhabi Knight Riders',
    status: 'live',
    score: { teamA_runs: '120/4', overs: '14.0', wickets: 4, innings: 1, battingTeam: 'teamA' },
  };
  const origFindOne = Match.findOne;
  const origUpdateOne = Match.updateOne;
  Match.updateOne = async () => ({ acknowledged: true });
  Match.findOne = async () => mockDoc;

  try {
    oddsApiLiveService.eventMetadata.set(eventId, {
      eventId,
      home: 'Sharjah Warriors',
      away: 'Abu Dhabi Knight Riders',
      league: 'ILT20',
      isLive: true,
    });
    oddsApiLiveService.addEventMatchLink(eventId, matchId, { primary: true });

    await oddsApiLiveService.processOddsForEvent({
      fixtureId: eventId,
      odds: {
        'betfair-ex': {
          qHome: { marketId: 271, outcomeId: 271, price: 1.81, active: true },
          qAway: { marketId: 271, outcomeId: 272, price: 2.02, active: true },
        },
      },
    }, { isFullSnapshot: true });

    assert.equal(oddsApiLiveService.hasFreshExchangeQuotes(`id${matchId}`, 45000), true);
    assert.equal(oddsApiLiveService.hasFreshExchangeQuotes(matchId, 45000), true);

    const writeItem = oddsApiLiveService.writeQueue.get(matchId);
    assert.equal(writeItem.bookmaker, 'betfair-ex');

    const res = await oddsApiLiveService.syncSyntheticOddsForMatch(mockDoc);
    assert.equal(res.teamABack, 1.81);
    assert.equal(res.teamBBack, 2.02);
    assert.equal(res.bookmaker, 'betfair-ex');
  } finally {
    Match.findOne = origFindOne;
    Match.updateOne = origUpdateOne;
    cleanupMatch(eventId, matchId);
  }
});

test('computeBookmakerOdds derives guarded probability-space rates (BM_MARGIN=0.005, BM_MIN_FAV_PRICE=1.05)', () => {
  const { computeBookmakerOdds } = oddsApiLiveService;

  const bm1 = computeBookmakerOdds({
    teamABack: 1.09,
    teamALay: 1.10,
    teamBBack: 11.5,
    teamBLay: 12.0,
    isTestMatch: false,
  });
  assert.equal(bm1.bmStatus, 'OPEN');
  assert.equal(bm1.bmBackA, 1.09);
  assert.equal(bm1.bmLayA, 1.10);
  assert.equal(bm1.bmBackB, 11.08);
  assert.equal(bm1.bmLayB, 12.46);

  const bm2 = computeBookmakerOdds({
    teamABack: 1.48,
    teamALay: 1.49,
    teamBBack: 3.05,
    teamBLay: 3.10,
    isTestMatch: false,
  });
  assert.equal(bm2.bmStatus, 'OPEN');
  assert.equal(bm2.bmBackA, 1.47);
  assert.equal(bm2.bmLayA, 1.49);
  assert.equal(bm2.bmBackB, 3.02);
  assert.equal(bm2.bmLayB, 3.12);

  const bm3 = computeBookmakerOdds({
    teamABack: 11.5,
    teamALay: 12.0,
    teamBBack: 1.09,
    teamBLay: 1.10,
    isTestMatch: false,
  });
  assert.equal(bm3.bmStatus, 'OPEN');
  assert.equal(bm3.bmBackA, 11.08);
  assert.equal(bm3.bmLayA, 12.46);
  assert.equal(bm3.bmBackB, 1.09);
  assert.equal(bm3.bmLayB, 1.10);
});

test('processOddsForEvent emits and queues exact complementary Bookmaker odds', async () => {
  const eventId = 'ev_bm_exact_4';
  const matchId = 'id_bm_exact_4';
  const origFindOne = Match.findOne;
  const origUpdateOne = Match.updateOne;
  Match.updateOne = async () => ({ acknowledged: true });
  Match.findOne = async () => ({
    matchId,
    teamA: 'Dubai Capitals',
    teamB: 'MI Emirates',
    status: 'live',
    isTestMatch: false,
  });

  try {
    oddsApiLiveService.eventMetadata.set(eventId, {
      eventId,
      home: 'Dubai Capitals',
      away: 'MI Emirates',
      league: 'ILT20',
      isLive: true,
    });
    oddsApiLiveService.addEventMatchLink(eventId, matchId, { primary: true });

    await oddsApiLiveService.processOddsForEvent({
      fixtureId: eventId,
      odds: {
        'betfair-ex': {
          qHome: { marketId: 271, outcomeId: 271, price: 1.09, active: true, meta: { availableToBack: [{ price: 1.09, size: 190200 }], availableToLay: [{ price: 1.10, size: 222000 }] } },
          qAway: { marketId: 271, outcomeId: 272, price: 11.5, active: true, meta: { availableToBack: [{ price: 11.5, size: 2100 }], availableToLay: [{ price: 12.0, size: 99 }] } },
        },
      },
    }, { isFullSnapshot: true });

    const cached = oddsApiLiveService.oddsCache.get(matchId);
    assert.equal(cached.bookmakerMarketStatus, 'OPEN');
    assert.equal(cached.bookmakerBackA, 1.09);
    assert.equal(cached.bookmakerLayA, 1.10);
    assert.equal(cached.bookmakerBackB, 11.08);
    assert.equal(cached.bookmakerLayB, 12.46);
  } finally {
    Match.findOne = origFindOne;
    Match.updateOne = origUpdateOne;
    cleanupMatch(eventId, matchId);
  }
});
