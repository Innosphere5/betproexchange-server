'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isValidBetfairTick,
  validateRunnerBook,
  validateMatchOddsBook,
  deriveBookmaker,
} = require('../services/oddsValidator');
const { extractRunnerDepthFromQuote, formatLiquidityVolume } = require('../services/oddspapiCricketCatalog');

test('isValidBetfairTick validates ladder prices and rejects off-ladder / out-of-range values', () => {
  assert.equal(isValidBetfairTick(1.01), true);
  assert.equal(isValidBetfairTick(1.82), true);
  assert.equal(isValidBetfairTick(2.5), true);
  assert.equal(isValidBetfairTick(2.52), true);
  assert.equal(isValidBetfairTick(3.45), true);
  assert.equal(isValidBetfairTick(110), true);
  assert.equal(isValidBetfairTick(1000), true);

  assert.equal(isValidBetfairTick(1.005), false, '1.005 is not on Betfair Match Odds ladder');
  assert.equal(isValidBetfairTick(2.51), false, '2.51 is off-ladder between 2 and 3 (step 0.02)');
  assert.equal(isValidBetfairTick(1.00), false);
  assert.equal(isValidBetfairTick(1010), false);
});

test('validateMatchOddsBook rejects crossed, out-of-range, off-ladder, and unsorted books', () => {
  const valid = validateMatchOddsBook([
    { back: 1.82, lay: 1.83, backOdds: [{ price: 1.82, volume: '10K' }], layOdds: [{ price: 1.83, volume: '5K' }] },
    { back: 2.20, lay: 2.22, backOdds: [{ price: 2.20, volume: '8K' }], layOdds: [{ price: 2.22, volume: '9K' }] },
  ]);
  assert.equal(valid.valid, true);

  // One-sided valid exchange book (winning stage)
  const oneSidedValid = validateMatchOddsBook([
    { back: null, lay: 1.01, backOdds: [], layOdds: [{ price: 1.01, volume: '86.4M' }] },
    { back: 110, lay: 140, backOdds: [{ price: 110, volume: '8K' }], layOdds: [{ price: 140, volume: '23.6K' }] },
  ]);
  assert.equal(oneSidedValid.valid, true);

  // Inverted/crossed book must fail
  const crossed = validateRunnerBook({ back: 1.045, lay: 1.005 }, { isExchange: false });
  assert.equal(crossed.valid, false);

  // Off-ladder exchange price must fail
  const offLadder = validateRunnerBook({ back: 2.51, lay: 2.54 }, { isExchange: true });
  assert.equal(offLadder.valid, false);

  // Unsorted ladder must fail
  const unsorted = validateRunnerBook({
    backOdds: [{ price: 1.80 }, { price: 1.82 }],
    layOdds: [{ price: 1.83 }],
  });
  assert.equal(unsorted.valid, false);
});

test('deriveBookmaker computes guarded probability-space quotes and suspends at end-game', () => {
  // Competitive Sydney Sixers v Brisbane Heat (03:53 capture: 1.82/1.83 vs 2.20/2.22)
  const open = deriveBookmaker(
    { back: 1.82, lay: 1.83 },
    { back: 2.20, lay: 2.22 },
    { BM_MARGIN: 0.005, BM_MIN_FAV_PRICE: 1.05 }
  );
  assert.equal(open.status, 'OPEN');
  assert.equal(open.fav.back, 1.81);
  assert.equal(open.fav.lay, 1.84);
  assert.equal(open.dog.back, 2.19);
  assert.equal(open.dog.lay, 2.24);
  assert.ok(open.fav.back < open.fav.lay);
  assert.ok(open.dog.back < open.dog.lay);

  // Screenshot end-game (Sydney 1.01/1.02 vs Brisbane 70/95) -> MUST suspend
  const endGame1 = deriveBookmaker(
    { back: 1.01, lay: 1.02 },
    { back: 70, lay: 95 },
    { BM_MARGIN: 0.005, BM_MIN_FAV_PRICE: 1.05 }
  );
  assert.equal(endGame1.status, 'SUSPENDED');

  // Screenshot bpexch.live one-sided (Sydney null/1.01 vs Brisbane 110/140) -> MUST suspend
  const oneSided = deriveBookmaker(
    { back: null, lay: 1.01 },
    { back: 110, lay: 140 },
    { BM_MARGIN: 0.005, BM_MIN_FAV_PRICE: 1.05 }
  );
  assert.equal(oneSided.status, 'SUSPENDED');
  assert.equal(oneSided.reason, 'one-sided book');

  // Boundary guard: fav back <= 1.05 suspends
  const atThreshold = deriveBookmaker(
    { back: 1.05, lay: 1.06 },
    { back: 16, lay: 18 },
    { BM_MARGIN: 0.005, BM_MIN_FAV_PRICE: 1.05 }
  );
  assert.equal(atThreshold.status, 'SUSPENDED');

  // Inverted exchange book suspends
  const crossed = deriveBookmaker(
    { back: 1.50, lay: 1.48 },
    { back: 3.0, lay: 3.1 }
  );
  assert.equal(crossed.status, 'SUSPENDED');
});

test('extractRunnerDepthFromQuote and formatLiquidityVolume never fabricate missing sizes', () => {
  assert.equal(formatLiquidityVolume(null), '');
  assert.equal(formatLiquidityVolume(undefined), '');
  assert.equal(formatLiquidityVolume(0), '');
  assert.equal(formatLiquidityVolume(86400000), '86.4M');

  const q = {
    marketId: 271,
    outcomeId: 271,
    active: true,
    meta: {
      availableToBack: [],
      availableToLay: [{ price: 1.01 }], // missing size!
    },
  };
  const d = extractRunnerDepthFromQuote(q, true);
  assert.equal(d.back, 0);
  assert.deepEqual(d.backOdds, []);
  assert.equal(d.lay, 1.01);
  assert.equal(d.layVol, '', 'Missing source size must stay blank (never fake 100)');
});
