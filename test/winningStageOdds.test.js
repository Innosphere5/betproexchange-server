'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  detectWinningStageFromScore,
  normalizeWinningStageBook,
  validateMatchOddsBook,
  deriveBookmaker,
} = require('../services/oddsValidator');

test('Exact screenshot case: both teams BACK 1000 / LAY null -> Fav BACK empty / LAY 1.01, Dog BACK 1000 / LAY empty', () => {
  const res = normalizeWinningStageBook({
    teamABack: 1000,
    teamALay: null,
    teamBBack: 1000,
    teamBLay: null,
    depthBackA: '44',
    depthLayA: '',
    depthBackB: '898',
    depthLayB: '',
    teamALadderBack: [{ price: 1000, volume: '44' }],
    teamALadderLay: [],
    teamBLadderBack: [{ price: 1000, volume: '898' }],
    teamBLadderLay: [],
    isTestMatch: false,
    probA: 0.999,
    probB: 0.001,
  });

  assert.equal(res.shaped, true);
  assert.equal(res.shapeReason, 'both_extreme_back');
  // Favourite (Sydney Thunder / A)
  assert.equal(res.teamABack, null);
  assert.equal(res.teamALay, 1.01);
  assert.deepEqual(res.teamALadderBack, []);
  assert.deepEqual(res.teamALadderLay, [{ price: 1.01, volume: '' }]);
  // Underdog (Melbourne Renegades / B)
  assert.equal(res.teamBBack, 1000);
  assert.equal(res.teamBLay, null);
  assert.deepEqual(res.teamBLadderBack, [{ price: 1000, volume: '898' }]);
  assert.deepEqual(res.teamBLadderLay, []);

  // Must pass exchange validation and keep Bookmaker SUSPENDED
  const valid = validateMatchOddsBook([
    { back: res.teamABack, lay: res.teamALay, backOdds: res.teamALadderBack, layOdds: res.teamALadderLay },
    { back: res.teamBBack, lay: res.teamBLay, backOdds: res.teamBLadderBack, layOdds: res.teamBLadderLay },
  ]);
  assert.equal(valid.valid, true);

  const bm = deriveBookmaker(
    { back: res.teamABack, lay: res.teamALay },
    { back: res.teamBBack, lay: res.teamBLay }
  );
  assert.equal(bm.status, 'SUSPENDED');
});

test('Reversed winning team (Team B favourite): A BACK 1000 / LAY empty, B BACK empty / LAY 1.01', () => {
  const res = normalizeWinningStageBook({
    teamABack: 1000,
    teamALay: null,
    teamBBack: 1000,
    teamBLay: null,
    depthBackA: '12K',
    depthBackB: '50',
    teamALadderBack: [{ price: 1000, volume: '12K' }],
    teamALadderLay: [],
    teamBLadderBack: [{ price: 1000, volume: '50' }],
    teamBLadderLay: [],
    isTestMatch: false,
    probA: 0.001,
    probB: 0.999,
  });

  assert.equal(res.shaped, true);
  assert.equal(res.teamABack, 1000);
  assert.equal(res.teamALay, null);
  assert.equal(res.teamBBack, null);
  assert.equal(res.teamBLay, 1.01);
});

test('Already canonical BPExch winning book is preserved verbatim with real sizes', () => {
  const res = normalizeWinningStageBook({
    teamABack: null,
    teamALay: 1.01,
    teamBBack: 1000,
    teamBLay: null,
    depthBackA: '',
    depthLayA: '167.7M',
    depthBackB: '263.0K',
    depthLayB: '',
    teamALadderBack: [],
    teamALadderLay: [{ price: 1.01, volume: '167.7M' }],
    teamBLadderBack: [{ price: 1000, volume: '263.0K' }],
    teamBLadderLay: [],
    isTestMatch: false,
    probA: 0.999,
    probB: 0.001,
  });

  assert.equal(res.shaped, false);
  assert.equal(res.depthLayA, '167.7M');
  assert.equal(res.depthBackB, '263.0K');
});

test('Normal competitive book and active 3-way Test match remain untouched', () => {
  const normal = normalizeWinningStageBook({
    teamABack: 1.68,
    teamALay: 1.69,
    teamBBack: 2.44,
    teamBLay: 2.46,
    isTestMatch: false,
    probA: 0.59,
    probB: 0.41,
  });
  assert.equal(normal.shaped, false);
  assert.equal(normal.teamABack, 1.68);
  assert.equal(normal.teamBLay, 2.46);

  const testMatch = normalizeWinningStageBook({
    teamABack: 1000,
    teamALay: null,
    teamBBack: 1000,
    teamBLay: null,
    isTestMatch: true,
    drawBack: 1.05,
    drawLay: 1.06,
    probA: 0.01,
    probB: 0.01,
  });
  assert.equal(testMatch.shaped, false);
});

test('One-sided LAY 1.01 favourite with missing underdog completes dog BACK 1000 / LAY empty', () => {
  const res = normalizeWinningStageBook({
    teamABack: null,
    teamALay: 1.01,
    teamBBack: null,
    teamBLay: null,
    depthLayA: '50M',
    teamALadderBack: [],
    teamALadderLay: [{ price: 1.01, volume: '50M' }],
    teamBLadderBack: [],
    teamBLadderLay: [],
    isTestMatch: false,
    probA: 0.999,
    probB: 0.001,
  });

  assert.equal(res.shaped, true);
  assert.equal(res.teamABack, null);
  assert.equal(res.teamALay, 1.01);
  assert.equal(res.depthLayA, '50M');
  assert.equal(res.teamBBack, 1000);
  assert.equal(res.teamBLay, null);
  assert.equal(res.depthBackB, '');
});

test('Falls back to previous cached odds when live score probability is unavailable', () => {
  const res = normalizeWinningStageBook({
    teamABack: 1000,
    teamALay: null,
    teamBBack: 1000,
    teamBLay: null,
    isTestMatch: false,
    probA: null,
    probB: null,
    prevBook: { teamABack: 1.04, teamALay: 1.05, teamBBack: 24, teamBLay: 26 },
  });

  assert.equal(res.shaped, true);
  assert.equal(res.teamABack, null);
  assert.equal(res.teamALay, 1.01);
  assert.equal(res.teamBBack, 1000);
  assert.equal(res.teamBLay, null);
});

test('19.4 (4 off 2) stays competitive; 19.5 (4 off 1) locks Fav empty/1.01, Dog 100/990, BM SUSPENDED', () => {
  // 19.4: ADE 195/6, target 199, 4 off 2 balls -> MUST NOT lock
  const stage194 = detectWinningStageFromScore({
    teamA_runs: '198/5',
    teamB_runs: '195/6',
    teamB_wickets: 6,
    wickets: 6,
    overs: '19.4',
    target: 199,
    remRuns: 4,
    remBalls: 2,
    battingTeam: 'teamB',
    innings: 2,
  });
  assert.equal(stage194.active, false);

  // 19.5: ADE 195/6, target 199, 4 off 1 ball -> MUST lock immediately even if OddsPapi lags at 1.16/1.18 & 6.4/7.4
  const stage195 = detectWinningStageFromScore({
    teamA_runs: '198/5',
    teamB_runs: '195/6',
    teamB_wickets: 6,
    wickets: 6,
    overs: '19.5',
    target: 199,
    remRuns: 4,
    remBalls: 1,
    battingTeam: 'teamB',
    innings: 2,
  });
  assert.equal(stage195.active, true);
  assert.equal(stage195.favSide, 'A');
  assert.equal(stage195.impossible, false);

  const shaped195 = normalizeWinningStageBook({
    teamABack: 1.16,
    teamALay: 1.18,
    teamBBack: 6.4,
    teamBLay: 7.4,
    depthBackA: '123',
    depthLayA: '20.1K',
    depthBackB: '3.7K',
    depthLayB: '19',
    isTestMatch: false,
    scoreWinningStage: stage195,
  });
  assert.equal(shaped195.shaped, true);
  assert.equal(shaped195.teamABack, null);
  assert.equal(shaped195.teamALay, 1.01);
  assert.deepEqual(shaped195.teamALadderBack, []);
  assert.deepEqual(shaped195.teamALadderLay, [{ price: 1.01, volume: '' }]);
  assert.equal(shaped195.teamBBack, 100);
  assert.equal(shaped195.teamBLay, 990);

  const valid = validateMatchOddsBook([
    { back: shaped195.teamABack, lay: shaped195.teamALay, backOdds: shaped195.teamALadderBack, layOdds: shaped195.teamALadderLay },
    { back: shaped195.teamBBack, lay: shaped195.teamBLay, backOdds: shaped195.teamBLadderBack, layOdds: shaped195.teamBLadderLay },
  ]);
  assert.equal(valid.valid, true);

  const bm = deriveBookmaker(
    { back: shaped195.teamABack, lay: shaped195.teamALay },
    { back: shaped195.teamBBack, lay: shaped195.teamBLay }
  );
  assert.equal(bm.status, 'SUSPENDED');
});

test('Impossible chase (7 off 1) locks Dog to 1000 / empty; innings break never triggers', () => {
  const impossible = detectWinningStageFromScore({
    teamA_runs: '198/5',
    teamB_runs: '192/6',
    overs: '19.5',
    target: 199,
    remRuns: 7,
    remBalls: 1,
    battingTeam: 'teamB',
    innings: 2,
  });
  assert.equal(impossible.active, true);
  assert.equal(impossible.impossible, true);
  const shaped = normalizeWinningStageBook({
    teamABack: 1.02,
    teamALay: 1.03,
    teamBBack: 40,
    teamBLay: 45,
    scoreWinningStage: impossible,
  });
  assert.equal(shaped.teamABack, null);
  assert.equal(shaped.teamALay, 1.01);
  assert.equal(shaped.teamBBack, 1000);
  assert.equal(shaped.teamBLay, null);

  // Innings break (teamB=0/0) MUST NEVER trigger winning-stage lock
  const innBreak = detectWinningStageFromScore({
    teamA_runs: '259/6',
    teamB_runs: '0/0',
    overs: '20.0',
    target: 260,
    remRuns: 1,
    remBalls: 0,
    battingTeam: 'teamA',
    innings: 1,
  });
  assert.equal(innBreak.active, false);
});

test('enforceWinningStageOnScore emits 0ms locked odds and suspends Bookmaker immediately', () => {
  const oddsApiLive = require('../services/oddsApiLiveService');
  const matchId = 'id_test_195_lock';
  oddsApiLive.oddsCache.set(matchId, {
    teamA: 'Brisbane Heat',
    teamB: 'Adelaide Strikers',
    teamABack: 1.16,
    teamALay: 1.18,
    teamBBack: 6.4,
    teamBLay: 7.4,
    bookmakerMarketStatus: 'OPEN',
    marketStatus: 'OPEN',
  });

  const emitted = [];
  const mockIo = { emit: (ev, payload) => emitted.push({ ev, payload }) };

  try {
    const out = oddsApiLive.enforceWinningStageOnScore(matchId, {
      teamA: 'Brisbane Heat',
      teamB: 'Adelaide Strikers',
      teamA_runs: '198/5',
      teamB_runs: '195/6',
      wickets: 6,
      overs: '19.5',
      target: 199,
      remRuns: 4,
      remBalls: 1,
      battingTeam: 'teamB',
      innings: 2,
      format: 'T20',
    }, mockIo);

    assert.ok(out);
    assert.equal(out.bookmakerMarketStatus, 'SUSPENDED');
    assert.equal(out.runners[0].back, null);
    assert.equal(out.runners[0].lay, 1.01);
    assert.equal(out.runners[1].back, 100);
    assert.equal(out.runners[1].lay, 990);
    assert.ok(emitted.some((e) => e.ev === 'market_odds_update' && e.payload.bookmakerMarketStatus === 'SUSPENDED'));
    const cached = oddsApiLive.oddsCache.get(matchId);
    assert.equal(cached.teamABack, null);
    assert.equal(cached.teamALay, 1.01);
    assert.equal(cached.bookmakerMarketStatus, 'SUSPENDED');
  } finally {
    oddsApiLive.oddsCache.delete(matchId);
    oddsApiLive.oddsCache.delete('test_195_lock');
    oddsApiLive.writeQueue.delete(matchId);
  }
});
