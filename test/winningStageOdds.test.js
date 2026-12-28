'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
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
