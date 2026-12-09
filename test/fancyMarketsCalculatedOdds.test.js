// test/fancyMarketsCalculatedOdds.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fancyMarketsService = require('../services/fancyMarketsService');
const pricingEngine = require('../services/pricing/pricingEngine');

test('FancyMarketsService integrates with pricingEngine for calculated odds', async () => {
  const mockMatch = {
    matchId: 'calc_test_100',
    teamA: 'Australia',
    teamB: 'England',
    league: 'ODI Series',
    status: 'live',
    format: 'oneday',
    score: {
      teamA_runs: '0/0',
      teamB_runs: '211/5',
      overs: '35.1',
      wickets: 5,
      battingTeam: 'teamB',
      battingTeamName: 'England',
      bowlingTeamName: 'Australia',
      target: 0
    }
  };

  const computed = pricingEngine.computeMatchOdds(mockMatch);
  assert.ok(computed, 'Pricing engine should return computed odds');

  // Verify Fancy 2 markets have spread line quotes
  const openFancy = computed.fancyMarkets.filter(f => f.status === 'OPEN');
  assert.ok(openFancy.length >= 1, 'Should have at least 1 open upcoming fancy market');
  for (const f of openFancy) {
    assert.ok(typeof f.backPrice === 'number');
    assert.ok(typeof f.layPrice === 'number');
    assert.ok(f.backPrice >= f.layPrice);
  }

  // Verify Figure market
  assert.equal(computed.figureMarkets.length, 1);
  const fig = computed.figureMarkets[0];
  assert.equal(fig.status, 'OPEN');
  assert.equal(fig.digits.length, 10);
  for (const d of fig.digits) {
    assert.equal(d.status, 'OPEN');
    assert.ok(d.odds >= 1.01);
  }

  // Verify Even/Odd markets
  const openEO = computed.evenOddMarkets.filter(eo => eo.status === 'OPEN');
  assert.ok(openEO.length >= 1);
  for (const eo of openEO) {
    assert.ok(eo.backPrice >= 1.01 && eo.backPrice <= 3.0);
    assert.ok(eo.layPrice >= 1.01 && eo.layPrice <= 3.0);
  }
});

test('extractFancyMarkets falls back to pricingEngine when normalizedOdds is null', () => {
  const match = {
    teamA: 'Australia',
    teamB: 'England',
    status: 'live',
    format: 'oneday',
    score: {
      teamA_runs: '0/0',
      teamB_runs: '120/2',
      overs: '20.0',
      wickets: 2,
      battingTeam: 'teamB',
      battingTeamName: 'England'
    }
  };

  const fancy = fancyMarketsService.extractFancyMarkets(null, match);
  assert.ok(Array.isArray(fancy));
  assert.ok(fancy.length > 0);
  const openItems = fancy.filter(f => f.status === 'OPEN');
  assert.ok(openItems.length > 0, 'Should have OPEN markets calculated from pricingEngine');
});

test('extractFigureMarkets falls back to pricingEngine when normalizedOdds is null', () => {
  const match = {
    teamA: 'Australia',
    teamB: 'England',
    status: 'live',
    format: 'oneday',
    score: {
      teamA_runs: '0/0',
      teamB_runs: '120/2',
      overs: '20.0',
      wickets: 2,
      battingTeam: 'teamB',
      battingTeamName: 'England'
    }
  };

  const figures = fancyMarketsService.extractFigureMarkets(null, match);
  assert.ok(Array.isArray(figures));
  assert.equal(figures.length, 1);
  assert.equal(figures[0].status, 'OPEN');
  assert.equal(figures[0].digits.length, 10);
  assert.ok(figures[0].digits.some(d => d.status === 'OPEN'));
});

test('extractEvenOddMarkets falls back to pricingEngine when normalizedOdds is null', () => {
  const match = {
    teamA: 'Australia',
    teamB: 'England',
    status: 'live',
    format: 'oneday',
    score: {
      teamA_runs: '0/0',
      teamB_runs: '120/2',
      overs: '20.0',
      wickets: 2,
      battingTeam: 'teamB',
      battingTeamName: 'England'
    }
  };

  const eo = fancyMarketsService.extractEvenOddMarkets(null, match);
  assert.ok(Array.isArray(eo));
  assert.ok(eo.length > 0);
  const openItems = eo.filter(m => m.status === 'OPEN');
  assert.ok(openItems.length > 0);
  for (const item of openItems) {
    assert.ok(item.backPrice >= 1.01);
    assert.ok(item.layPrice >= 1.01);
  }
});

test('pricingEngine anchors Fancy 2 to Betfair Fancy line, opens current over at x.3, and emits Over Run Only', () => {
  const swMatch = {
    matchId: 'sw_parity_test',
    teamA: 'Sharjah Warriors',
    teamB: 'Abu Dhabi Knight Riders',
    league: 'ILT20',
    status: 'live',
    format: 't20',
    score: {
      teamA_runs: '147/3',
      teamB_runs: '0/0',
      overs: '16.3',
      wickets: 3,
      battingTeam: 'teamA',
      battingTeamName: 'Sharjah Warriors',
      bowlingTeamName: 'Abu Dhabi Knight Riders',
      innings: 1,
    }
  };

  const bfMarkets = [
    {
      innings: 1,
      overN: 20,
      line: 186.5,
      backOdds: [{ price: 187, volume: '12.9M' }, { price: 188, volume: '19.1M' }],
      layOdds: [{ price: 186, volume: '18.7M' }, { price: 185, volume: '3.9M' }],
      status: 'OPEN',
    }
  ];

  const computed = pricingEngine.computeMatchOdds(swMatch, { betfairFancyMarkets: bfMarkets });
  const over20 = computed.fancyMarkets.find(f => f.name === '20 Over Run SW');
  const over17 = computed.fancyMarkets.find(f => f.name === '17 Over Run SW');
  const over18Only = computed.fancyMarkets.find(f => f.name === '18 Over Run Only SW');

  assert.ok(over20, '20 Over Run SW must be present');
  assert.equal(over20.status, 'OPEN');
  assert.equal(over20.backPrice, 187);
  assert.equal(over20.layPrice, 187);
  assert.ok(Number(over20.backVol) <= 100 && Number(over20.layVol) >= 100, `Expected bpexch-style rates, got ${over20.backVol}/${over20.layVol}`);

  assert.ok(over17 && over17.status === 'OPEN', '17 Over Run SW must remain OPEN with 3 balls left');
  assert.ok(over18Only && over18Only.status === 'OPEN', '18 Over Run Only SW single-over fancy must be emitted OPEN');
  assert.ok(over18Only.backPrice >= over18Only.layPrice);
});

test('pricingEngine & suspensionEngine transition cleanly to 2nd innings batting team (ADKR) at innings break even when overs=20.0 is sticky', async () => {
  const transitionMatch = {
    matchId: 'sw_adkr_inn_break',
    teamA: 'Sharjah Warriors',
    teamB: 'Abu Dhabi Knight Riders',
    league: 'ILT20',
    status: 'live',
    inplay: true,
    format: 't20',
    score: {
      teamA_runs: '177/5',
      teamB_runs: '0/0',
      teamA_wickets: 5,
      teamB_wickets: 0,
      overs: '20.0',
      wickets: 5,
      target: 178,
      innings: 2,
      battingTeam: 'teamA',
      battingTeamName: 'Sharjah Warriors',
      bowlingTeamName: 'Abu Dhabi Knight Riders',
      statusText: 'Innings Break',
    }
  };

  const computed = pricingEngine.computeMatchOdds(transitionMatch);
  assert.equal(computed.battingTeamName, 'Abu Dhabi Knight Riders');
  assert.equal(computed.legalBalls, 0);
  assert.equal(computed.runs, 0);
  assert.equal(computed.wickets, 0);

  const over1 = computed.fancyMarkets.find(f => f.name === '1 Over Run ADKR');
  const over6 = computed.fancyMarkets.find(f => f.name === '6 Over Run ADKR');
  const over1Only = computed.fancyMarkets.find(f => f.name === '1 Over Run Only ADKR');
  const wkt1 = computed.fancyMarkets.find(f => f.name === 'Fall of 1st Wkt ADKR');
  const wkt4 = computed.fancyMarkets.find(f => f.name === 'Fall of 4th Wkt ADKR');

  assert.ok(over1 && over1.status === 'OPEN', '1 Over Run ADKR must be OPEN at innings break');
  assert.ok(over6 && over6.status === 'OPEN', '6 Over Run ADKR must be OPEN');
  assert.ok(over1Only && over1Only.status === 'OPEN', '1 Over Run Only ADKR must be OPEN');
  assert.ok(wkt1 && wkt1.status === 'OPEN', 'Fall of 1st Wkt ADKR must be OPEN');
  assert.ok(wkt4 && wkt4.status === 'OPEN', 'Fall of 4th Wkt ADKR must be OPEN');
  assert.ok(Number(over1.backVol) <= 100 && Number(over1.layVol) >= 100, `1 Over Run rates must not invert: ${over1.backVol}/${over1.layVol}`);
  assert.ok(over6.backPrice >= 50 && over6.layPrice <= 58, `6 Over Run ADKR chasing 178 should project ~53-55, got ${over6.backPrice}/${over6.layPrice}`);
  assert.ok(computed.figureMarkets[0].name.includes('ABU DHABI KNIGHT RIDERS'), 'Figure market must switch to ADKR');

  // Verify suspensionEngine also sees ADKR legalBalls=0 & innings=2 (not stuck AWAITING_SETTLEMENT)
  const se = await import('../services/suspension/suspensionEngine.js');
  const evaluated = await se.evaluateMatch('sw_adkr_inn_break', {
    match: { ...transitionMatch, fancyMarkets: computed.fancyMarkets, figureMarkets: computed.figureMarkets, evenOddMarkets: computed.evenOddMarkets },
    statsMap: computed.statsByMarket,
  });
  const evalOver6 = evaluated.fancyMarkets.find(f => f.name === '6 Over Run ADKR');
  assert.equal(evalOver6.status, 'OPEN');
});

