'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fancyMarketsService = require('../services/fancyMarketsService');

test('extractBetfairFancyMarkets enforces BPExch 1-run spread & 3-level ladders on handicap quotes', () => {
  const markets = fancyMarketsService.extractBetfairFancyMarkets({
    'betfair-ex': {
      o1: { marketId: 277952, outcomeId: 277952, outcomeName: 'Over', handicap: 79.5, price: 1.92, active: true, limit: 11100000 },
      u1: { marketId: 277952, outcomeId: 277953, outcomeName: 'Under', handicap: 79.5, price: 1.94, active: true, limit: 10600000 },
      o2: { marketId: 2721992, outcomeId: 2721992, outcomeName: 'Over', handicap: 177.5, price: 1.95, active: true, limit: 4100000 },
      u2: { marketId: 2721992, outcomeId: 2721993, outcomeName: 'Under', handicap: 177.5, price: 1.95, active: true, limit: 12300000 },
    },
  }, { teamA: 'Brisbane Heat', teamB: 'Adelaide Strikers' });

  assert.equal(markets.length, 2);

  const m10 = markets[0];
  assert.equal(m10.name, '1st Innings 10 Overs Line');
  assert.deepEqual(m10.backOdds.map((o) => o.price), [80, 81, 82]);
  assert.deepEqual(m10.layOdds.map((o) => o.price), [79, 78, 77]);
  assert.equal(m10.backOdds[0].volume, '11.1M');
  assert.equal(m10.layOdds[0].volume, '10.6M');
  assert.equal(m10.backOdds[1].volume, ''); // derived outer rung never fabricates volume
  assert.equal(m10.layOdds[2].volume, '');

  const m20 = markets[1];
  assert.equal(m20.name, '1st Innings 20 Overs Line');
  assert.deepEqual(m20.backOdds.map((o) => o.price), [178, 179, 180]);
  assert.deepEqual(m20.layOdds.map((o) => o.price), [177, 176, 175]);
  assert.equal(m20.backOdds[0].volume, '4.1M');
  assert.equal(m20.layOdds[0].volume, '12.3M');
});

test('extractBetfairFancyMarkets prevents 0-spread (80/80) on integer handicap and ignores decimal odds in LINE fallback', () => {
  const intMarkets = fancyMarketsService.extractBetfairFancyMarkets({
    'betfair-ex': {
      q1: { marketId: 277952, outcomeId: 277952, outcomeName: 'Over', handicap: 79, price: 1.94, active: true, limit: 500000 },
      q2: { marketId: 277952, outcomeId: 277953, outcomeName: 'Under', handicap: 79, price: 1.96, active: true, limit: 400000 },
    },
  });
  assert.equal(intMarkets.length, 1);
  assert.equal(intMarkets[0].backOdds[0].price, 80);
  assert.equal(intMarkets[0].layOdds[0].price, 79);

  // Direct decimal odds (1.95) must NOT become a 2-run line market
  const badDecimal = fancyMarketsService.extractBetfairFancyMarkets({
    'betfair-ex': {
      qBad: {
        marketId: 277952,
        outcomeId: 277952,
        active: true,
        meta: {
          availableToBack: [{ price: 1.95, size: 500 }],
          availableToLay: [{ price: 1.96, size: 500 }],
        },
      },
    },
  });
  assert.equal(badDecimal.length, 0);
});

test('buildCalibratedBetfairFancyMarkets produces BPExch 10 & 20 Overs Lines for live T20 without fake volumes', () => {
  const match = {
    matchId: 'id_bh_as',
    teamA: 'Brisbane Heat',
    teamB: 'Adelaide Strikers',
    league: 'Big Bash League',
    format: 'T20',
    status: 'live',
    inplay: true,
    score: {
      teamA_runs: '52/2',
      teamB_runs: '0/0',
      teamA_wickets: 2,
      wickets: 2,
      overs: '6.2',
      innings: 1,
      battingTeam: 'teamA',
    },
  };
  const statsByMarket = new Map([
    ['10 Over Run BH', { stats: { mean: 79.4 } }],
    ['20 Over Run BH', { stats: { mean: 177.6 } }],
    ['8 Over Run Only BH', { stats: { mean: 8.1 } }],
  ]);

  const openLines = fancyMarketsService.buildCalibratedBetfairFancyMarkets(match, { statsByMarket }, { isLive: true, isBallChaloo: false });
  assert.equal(openLines.length, 2);
  assert.equal(openLines[0].name, '1st Innings 10 Overs Line');
  assert.deepEqual(openLines[0].backOdds.map((o) => o.price), [80, 81, 82]);
  assert.deepEqual(openLines[0].layOdds.map((o) => o.price), [79, 78, 77]);
  assert.equal(openLines[0].status, 'OPEN');
  assert.equal(openLines[0].sourceBookmaker, 'calibrated-line');
  assert.equal(openLines[0].backOdds[0].volume, '');

  assert.equal(openLines[1].name, '1st Innings 20 Overs Line');
  assert.deepEqual(openLines[1].backOdds.map((o) => o.price), [178, 179, 180]);
  assert.deepEqual(openLines[1].layOdds.map((o) => o.price), [177, 176, 175]);

  // Suspends cleanly during BALL CHALOO
  const chalooLines = fancyMarketsService.buildCalibratedBetfairFancyMarkets(match, { statsByMarket }, { isLive: true, isBallChaloo: true });
  assert.equal(chalooLines[0].status, 'SUSPENDED');
  assert.equal(chalooLines[1].status, 'SUSPENDED');
});

test('processLiveMarkets preserves Mongoose subdocument fields during BALL CHALOO and keeps real Betfair Fancy on partial deltas', async () => {
  const Match = require('../models/Match');
  const origFindOne = Match.findOne;
  const origUpdateOne = Match.updateOne;

  const doc = new Match({
    matchId: 'id_subdoc_chaloo_test',
    teamA: 'Brisbane Heat',
    teamB: 'Adelaide Strikers',
    league: 'Big Bash League',
    startTime: new Date(),
    status: 'live',
    score: { teamA_runs: '52/2', overs: '6.2', wickets: 2, innings: 1, battingTeam: 'teamA' },
    betfairFancyMarkets: [
      {
        marketId: '277952',
        name: '1st Innings 10 Overs Line',
        innings: 1,
        overN: 10,
        line: 79.5,
        backOdds: [{ price: 80, volume: '11.1M' }],
        layOdds: [{ price: 79, volume: '10.6M' }],
        status: 'OPEN',
        sourceBookmaker: 'betfair-ex',
      },
    ],
  });

  Match.findOne = async () => doc;
  Match.updateOne = async () => ({ acknowledged: true });
  const emitted = [];
  const mockIo = { emit: (ev, payload) => emitted.push({ ev, payload }) };

  try {
    await fancyMarketsService.processLiveMarkets({
      matchId: 'id_subdoc_chaloo_test',
      normalizedOdds: { 'betfair-ex': { q271: { marketId: 271, price: 2.3, active: true } } },
      io: mockIo,
      isLive: true,
      ballChaloo: true,
    });

    const fancyEv = emitted.find((e) => e.ev === 'fancy_market_update');
    assert.ok(fancyEv);
    assert.ok(fancyEv.payload.fancyMarkets.length > 0);
    for (const fm of fancyEv.payload.fancyMarkets) {
      assert.ok(fm.name && fm.name.length > 0, `Expected fancy name to be preserved, got ${JSON.stringify(fm)}`);
      assert.equal(fm.status, 'SUSPENDED');
    }

    const bfEv = emitted.find((e) => e.ev === 'betfair_fancy_market_update');
    assert.ok(bfEv);
    assert.equal(bfEv.payload.betfairFancyMarkets.length, 2);
    const real10 = bfEv.payload.betfairFancyMarkets.find((m) => m.overN === 10);
    const cal20 = bfEv.payload.betfairFancyMarkets.find((m) => m.overN === 20);
    assert.ok(real10, 'Real 10 Overs Line must be preserved on partial WS delta');
    assert.equal(real10.name, '1st Innings 10 Overs Line');
    assert.equal(real10.sourceBookmaker, 'betfair-ex');
    assert.equal(real10.status, 'SUSPENDED');
    assert.ok(cal20, 'Missing 20 Overs Line must be supplemented alongside real 10 Overs Line');
    assert.equal(cal20.status, 'SUSPENDED');
  } finally {
    Match.findOne = origFindOne;
    Match.updateOne = origUpdateOne;
    fancyMarketsService.matchCache.delete('id_subdoc_chaloo_test');
    fancyMarketsService.computedOddsCache.delete('id_subdoc_chaloo_test');
  }
});

test('Exact screenshot case BH 84/3 (10.4): produces BOTH 15 & 20 Overs Lines matching BPExch rates accurately', () => {
  const match = {
    matchId: 'id_bh_as_10_4',
    teamA: 'Brisbane Heat',
    teamB: 'Adelaide Strikers',
    league: 'Big Bash League',
    format: 'T20',
    status: 'live',
    inplay: true,
    score: {
      teamA_runs: '84/3',
      teamB_runs: '0/0',
      teamA_wickets: 3,
      wickets: 3,
      overs: '10.4',
      innings: 1,
      battingTeam: 'teamA',
    },
  };
  const computed = fancyMarketsService.getCalibratedOdds(match);
  const lines = fancyMarketsService.buildCalibratedBetfairFancyMarkets(match, computed, { isLive: true, isBallChaloo: false });
  assert.equal(lines.length, 2, 'Must show BOTH 15 Overs Line and 20 Overs Line at over 10.4');
  assert.equal(lines[0].name, '1st Innings 15 Overs Line');
  assert.equal(lines[1].name, '1st Innings 20 Overs Line');

  const line15 = lines[0].backOdds[0].price;
  const line20 = lines[1].backOdds[0].price;
  // BPExch at BH 84/3 (10.5): 15 Overs = 122/121, 20 Overs = 177/176 (old model was 116 and 156!)
  assert.ok(line15 >= 119 && line15 <= 125, `15 Overs Line expected near 122, got ${line15}`);
  assert.ok(line20 >= 170 && line20 <= 181, `20 Overs Line expected near 177, got ${line20}`);
  assert.equal(lines[0].layOdds[0].price, line15 - 1);
  assert.equal(lines[1].layOdds[0].price, line20 - 1);
  assert.equal(lines[0].backOdds.length, 3);
  assert.equal(lines[0].layOdds.length, 3);

  // If real betfair-ex feed only returned 20 Overs Line, merge must keep it AND add 15 Overs Line
  const merged = fancyMarketsService._mergeBetfairFancyWithMissingMilestones(
    [{ marketId: '2721992', name: '1st Innings 20 Overs Line', innings: 1, overN: 20, backOdds: [{ price: 177, volume: '6.8M' }], layOdds: [{ price: 176, volume: '796' }], status: 'OPEN', sourceBookmaker: 'betfair-ex' }],
    lines
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].name, '1st Innings 15 Overs Line');
  assert.equal(merged[1].name, '1st Innings 20 Overs Line');
  assert.equal(merged[1].sourceBookmaker, 'betfair-ex');
  assert.equal(merged[1].backOdds[0].price, 177);
  assert.equal(merged[1].backOdds[0].volume, '6.8M');

  // If real feed used overN=0 ("1st Innings Runs Line"), do NOT duplicate 20 Overs Line
  const deduped = fancyMarketsService._mergeBetfairFancyWithMissingMilestones(
    [{ marketId: '27160', name: '1st Innings Runs Line', innings: 1, overN: 0, backOdds: [{ price: 177, volume: '6.8M' }], layOdds: [{ price: 176, volume: '796' }], status: 'OPEN', sourceBookmaker: 'betfair-ex' }],
    lines,
    20
  );
  assert.equal(deduped.length, 2);
  assert.ok(deduped.some((m) => m.overN === 15));
  assert.ok(deduped.some((m) => m.name === '1st Innings Runs Line'));
});
