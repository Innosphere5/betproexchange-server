'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('BALL CHALOO suspends Fancy 2 in suspension.reference and reopens immediately when cleared', async () => {
  const { initSm, step, DEFAULT_CONFIG } = await import('../services/suspension/suspension.reference.js');
  const now = Date.now();
  const market = { name: '10 Over Run SL-L', type: 'fancy2', overN: 10, innings: 2, maxBet: 2000000 };
  const st = { innings: 2, runs: 32, wickets: 0, legalBalls: 27, stateSeq: 1, status: 'live' };
  const quote = { stateSeq: 1, yesLine: 71, noLine: 70 };

  // Not BALL CHALOO -> OPEN
  let sm = initSm();
  let res = step(sm, market, {
    now,
    matchStatus: 'live',
    st,
    prevSt: st,
    feedLastUpdateMs: now,
    validatorOk: true,
    quote,
    stats: null,
    pEarlyEnd: 0,
    exposureRatio: 0,
    manualHold: false,
    ballChaloo: false,
    runsAtOverEndKnown: false,
  }, { ...DEFAULT_CONFIG, staleMs: 300000, pEarlyEndMax: 0.98, decidedProb: 0.995 });
  assert.equal(res.status, 'open');

  // BALL CHALOO active -> SUSPENDED with reason BALL_CHALOO
  res = step(res.sm, market, {
    now: now + 500,
    matchStatus: 'live',
    st: { ...st, stateSeq: 2 },
    prevSt: st,
    feedLastUpdateMs: now,
    validatorOk: true,
    quote: { stateSeq: 2, yesLine: 71, noLine: 70 },
    stats: null,
    pEarlyEnd: 0,
    exposureRatio: 0,
    manualHold: false,
    ballChaloo: true,
    runsAtOverEndKnown: false,
  }, { ...DEFAULT_CONFIG, staleMs: 300000, pEarlyEndMax: 0.98, decidedProb: 0.995 });
  assert.equal(res.status, 'suspended');
  assert.ok(res.reasons.includes('BALL_CHALOO'));

  // BALL CHALOO cleared -> immediately OPEN again
  res = step(res.sm, market, {
    now: now + 4000,
    matchStatus: 'live',
    st: { ...st, runs: 33, legalBalls: 28, stateSeq: 3 },
    prevSt: { ...st, stateSeq: 2 },
    feedLastUpdateMs: now + 4000,
    validatorOk: true,
    quote: { stateSeq: 3, yesLine: 71, noLine: 70 },
    stats: null,
    pEarlyEnd: 0,
    exposureRatio: 0,
    manualHold: false,
    ballChaloo: false,
    runsAtOverEndKnown: false,
  }, { ...DEFAULT_CONFIG, staleMs: 300000, pEarlyEndMax: 0.98, decidedProb: 0.995 });
  assert.equal(res.status, 'open');
  assert.deepEqual(res.reasons, []);
});

test('pricingEngine matches BPExch tight 1-run spread, Betfair Fancy anchor, and calibrated Fall of Wkt', async () => {
  const pricingEngine = (await import('../services/pricing/pricingEngine.js')).default;
  const match = {
    matchId: 'test_ind_sl_odi',
    teamA: 'India',
    teamB: 'Sri Lanka',
    format: 'ODI',
    oversPerInnings: 50,
    status: 'live',
    score: {
      teamA_runs: '397/7',
      teamB_runs: '32/0',
      teamB_wickets: 0,
      overs: '4.3',
      innings: 2,
      battingTeam: 'teamB',
      target: 398,
    },
  };
  const betfairFancyMarkets = [
    {
      name: '2nd Innings 10 Overs Line',
      innings: 2,
      overN: 10,
      backOdds: [{ price: 71, volume: '16.6M' }],
      layOdds: [{ price: 70, volume: '9.1M' }],
      status: 'OPEN',
    },
  ];

  const out = pricingEngine.computeMatchOdds(match, { betfairFancyMarkets });
  assert.ok(out && Array.isArray(out.fancyMarkets));

  const tenOver = out.fancyMarkets.find((m) => m.name.includes('10 Over Run'));
  assert.ok(tenOver, '10 Over Run market exists');
  assert.equal(tenOver.backPrice, 71);
  assert.equal(tenOver.layPrice, 70);

  // All open session over markets have tight <= 1 run spread (never 2-4 run gaps)
  for (const fm of out.fancyMarkets) {
    if (fm.status === 'OPEN' && fm.backPrice != null && fm.layPrice != null) {
      assert.ok(fm.backPrice - fm.layPrice <= 1, `Expected <=1 run spread for ${fm.name}, got ${fm.backPrice}/${fm.layPrice}`);
    }
  }

  const fow1 = out.fancyMarkets.find((m) => m.name.includes('Fall of 1st Wkt'));
  assert.ok(fow1 && fow1.backPrice >= 55 && fow1.backPrice <= 68, `Fall of 1st Wkt calibrated near 63 (got ${fow1?.backPrice})`);
});

test('oddsApiLiveService detects Betfair Exchange suspension as BALL CHALOO!! and clears on reopen', async () => {
  const oddsApiLiveService = require('../services/oddsApiLiveService');
  const emitted = [];
  const prevIo = oddsApiLiveService.io;
  oddsApiLiveService.io = {
    emit: (ev, payload) => emitted.push({ ev, payload }),
    to: () => ({ emit: () => {} }),
  };

  const eventId = 'ev_chaloo_test_1';
  const matchId = 'match_chaloo_test_1';
  oddsApiLiveService.eventMetadata.set(eventId, {
    eventId,
    home: 'India',
    away: 'Sri Lanka',
    league: 'ODI Series',
    isLive: true,
  });
  oddsApiLiveService.addEventMatchLink(eventId, matchId, { primary: true });

  // 1. Active exchange quotes arrive
  await oddsApiLiveService.processOddsForEvent({
    id: eventId,
    bookmakers: {
      'betfair-ex': {
        '271_1': { marketId: 271, outcomeId: 271, active: true, marketActive: true, price: 1.22, meta: { availableToBack: [{ price: 1.22, size: 1000 }], availableToLay: [{ price: 1.23, size: 1000 }] } },
        '271_2': { marketId: 271, outcomeId: 272, active: true, marketActive: true, price: 5.4, meta: { availableToBack: [{ price: 5.4, size: 1000 }], availableToLay: [{ price: 5.5, size: 1000 }] } },
      },
    },
  });
  assert.equal(oddsApiLiveService.isBallChalooActive(matchId), false);

  // 2. Bowler ready to bowl -> Betfair Exchange suspends Market 271 (active: false)
  emitted.length = 0;
  await oddsApiLiveService.processOddsForEvent({
    id: eventId,
    bookmakers: {
      'betfair-ex': {
        '271_1': { marketId: 271, outcomeId: 271, active: false, marketActive: false },
        '271_2': { marketId: 271, outcomeId: 272, active: false, marketActive: false },
      },
    },
  });
  assert.equal(oddsApiLiveService.isBallChalooActive(matchId), true);
  const chalooEvt = emitted.find((e) => e.ev === 'ball_event_update' && e.payload.ballChaloo === true);
  assert.ok(chalooEvt, 'Emits ball_event_update with ballChaloo: true');
  assert.equal(chalooEvt.payload.event, 'BALL CHALOO!!');
  const mktEvt = emitted.find((e) => e.ev === 'market_odds_update' && e.payload.ballChaloo === true);
  assert.ok(mktEvt, 'Emits market_odds_update with bookmakerMarketStatus: SUSPENDED');
  assert.equal(mktEvt.payload.bookmakerMarketStatus, 'SUSPENDED');

  // 3. Ball finishes -> Betfair Exchange reopens (active: true)
  emitted.length = 0;
  await oddsApiLiveService.processOddsForEvent({
    id: eventId,
    bookmakers: {
      'betfair-ex': {
        '271_1': { marketId: 271, outcomeId: 271, active: true, marketActive: true, price: 1.23, meta: { availableToBack: [{ price: 1.23, size: 1000 }], availableToLay: [{ price: 1.24, size: 1000 }] } },
        '271_2': { marketId: 271, outcomeId: 272, active: true, marketActive: true, price: 5.2, meta: { availableToBack: [{ price: 5.2, size: 1000 }], availableToLay: [{ price: 5.3, size: 1000 }] } },
      },
    },
  });
  assert.equal(oddsApiLiveService.isBallChalooActive(matchId), false);
  const reopenEvt = emitted.find((e) => e.ev === 'market_odds_update' && e.payload.ballChaloo === false);
  assert.ok(reopenEvt, 'Reopens market_odds_update when ball finishes');
  assert.equal(reopenEvt.payload.bookmakerMarketStatus, 'OPEN');

  oddsApiLiveService.io = prevIo;
});
