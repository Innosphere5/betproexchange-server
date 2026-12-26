'use strict';

/**
 * Exchange Book Validator & Guarded Bookmaker Derivation Engine
 *
 * Implements strict BPExch-aligned invariants:
 * 1. Exchange prices must sit in [1.01, 1000] on the Betfair tick ladder.
 * 2. Best back MUST be strictly below best lay (`bestBack < bestLay`).
 * 3. Bookmaker odds are derived from normalized exchange mid probabilities
 *    with a configurable probability-space margin (`BM_MARGIN`).
 * 4. End-game guard suspends Bookmaker when favourite best back is missing or
 *    `<= BM_MIN_FAV_PRICE` (default 1.05), when the book is one-sided, or when
 *    any derived price is invalid/inverted.
 * 5. Never fabricates prices or sizes.
 */

const EPS = 1e-6;

function tickForPrice(p) {
  if (p < 2) return 0.01;
  if (p < 3) return 0.02;
  if (p < 4) return 0.05;
  if (p < 6) return 0.1;
  if (p < 10) return 0.2;
  if (p < 20) return 0.5;
  if (p < 30) return 1.0;
  if (p < 50) return 2.0;
  if (p < 100) return 5.0;
  return 10.0;
}

function isValidPriceRange(px) {
  const n = Number(px);
  return Number.isFinite(n) && n >= 1.01 - EPS && n <= 1000 + EPS;
}

function isValidBetfairTick(px) {
  const n = Number(px);
  if (!isValidPriceRange(n)) return false;
  if (Math.abs(n - 1000) < EPS || Math.abs(n - 1.01) < EPS) return true;
  const step = tickForPrice(n);
  const remainder = Math.abs(n / step - Math.round(n / step));
  return remainder < 1e-4;
}

function normalizePrice(px) {
  if (px === null || px === undefined || px === '') return null;
  const n = Number(px);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Validate a single exchange runner's book (up to 3 back, 3 lay levels).
 */
function validateRunnerBook(runner = {}, { isExchange = true } = {}) {
  const rawBack = Array.isArray(runner.backOdds) ? runner.backOdds.slice(0, 3) : [];
  const rawLay = Array.isArray(runner.layOdds) ? runner.layOdds.slice(0, 3) : [];

  for (const lvl of rawBack) {
    const px = normalizePrice(lvl?.price);
    if (px === null) continue;
    if (!isValidPriceRange(px)) return { valid: false, reason: `back_out_of_range:${px}` };
    if (isExchange && !isValidBetfairTick(px)) return { valid: false, reason: `back_off_ladder:${px}` };
  }

  for (const lvl of rawLay) {
    const px = normalizePrice(lvl?.price);
    if (px === null) continue;
    if (!isValidPriceRange(px)) return { valid: false, reason: `lay_out_of_range:${px}` };
    if (isExchange && !isValidBetfairTick(px)) return { valid: false, reason: `lay_off_ladder:${px}` };
  }

  // Check descending back ladder
  for (let i = 1; i < rawBack.length; i++) {
    const prev = normalizePrice(rawBack[i - 1]?.price);
    const curr = normalizePrice(rawBack[i]?.price);
    if (prev !== null && curr !== null && curr > prev + EPS) {
      return { valid: false, reason: 'back_ladder_unsorted' };
    }
  }

  // Check ascending lay ladder
  for (let i = 1; i < rawLay.length; i++) {
    const prev = normalizePrice(rawLay[i - 1]?.price);
    const curr = normalizePrice(rawLay[i]?.price);
    if (prev !== null && curr !== null && curr < prev - EPS) {
      return { valid: false, reason: 'lay_ladder_unsorted' };
    }
  }

  const bestBack = normalizePrice(rawBack.length > 0 ? rawBack[0]?.price : runner.back);
  const bestLay = normalizePrice(rawLay.length > 0 ? rawLay[0]?.price : runner.lay);

  if (bestBack !== null) {
    if (!isValidPriceRange(bestBack)) return { valid: false, reason: `best_back_out_of_range:${bestBack}` };
    if (isExchange && !isValidBetfairTick(bestBack)) return { valid: false, reason: `best_back_off_ladder:${bestBack}` };
  }
  if (bestLay !== null) {
    if (!isValidPriceRange(bestLay)) return { valid: false, reason: `best_lay_out_of_range:${bestLay}` };
    if (isExchange && !isValidBetfairTick(bestLay)) return { valid: false, reason: `best_lay_off_ladder:${bestLay}` };
  }

  // Core invariant: best back MUST be strictly below best lay
  if (bestBack !== null && bestLay !== null && bestBack >= bestLay - EPS) {
    return { valid: false, reason: `crossed_book:${bestBack}>=${bestLay}` };
  }

  return { valid: true, reason: null, bestBack, bestLay };
}

/**
 * Validate an entire Match Odds book before emitting to UI.
 */
function validateMatchOddsBook(runners = [], opts = {}) {
  if (!Array.isArray(runners) || runners.length < 2) {
    return { valid: false, reason: 'insufficient_runners' };
  }
  let hasAnyQuote = false;
  for (let i = 0; i < runners.length; i++) {
    const res = validateRunnerBook(runners[i], opts);
    if (!res.valid) {
      return { valid: false, reason: `runner_${i}:${res.reason}` };
    }
    if (res.bestBack !== null || res.bestLay !== null) {
      hasAnyQuote = true;
    }
  }
  if (!hasAnyQuote) {
    return { valid: false, reason: 'empty_book' };
  }
  return { valid: true, reason: null };
}

const mid = (b, l) => (1 / b + 1 / l) / 2;
const round2 = (q) => ({
  back: Number(q.back.toFixed(2)),
  lay: Number(q.lay.toFixed(2)),
});

function suspendResult(reason) {
  return {
    status: 'SUSPENDED',
    reason,
    fav: { back: null, lay: null },
    dog: { back: null, lay: null },
  };
}

function getBookmakerConfig(cfg = {}) {
  const envMargin = Number(process.env.BM_MARGIN);
  const envMinFav = Number(process.env.BM_MIN_FAV_PRICE);
  return {
    BM_MARGIN: Number.isFinite(cfg.BM_MARGIN)
      ? cfg.BM_MARGIN
      : (Number.isFinite(envMargin) && envMargin > 0 && envMargin < 0.2 ? envMargin : 0.005),
    BM_MIN_FAV_PRICE: Number.isFinite(cfg.BM_MIN_FAV_PRICE)
      ? cfg.BM_MIN_FAV_PRICE
      : (Number.isFinite(envMinFav) && envMinFav >= 1.01 ? envMinFav : 1.05),
  };
}

/**
 * Derive guarded Bookmaker prices in probability space from validated exchange best back/lay.
 *
 * @param {{back:number|null, lay:number|null}} fav
 * @param {{back:number|null, lay:number|null}} dog
 * @param {{BM_MARGIN?:number, BM_MIN_FAV_PRICE?:number}} cfg
 */
function deriveBookmaker(fav, dog, cfg = {}) {
  const { BM_MARGIN, BM_MIN_FAV_PRICE } = getBookmakerConfig(cfg);
  const fb = normalizePrice(fav?.back);
  const fl = normalizePrice(fav?.lay);
  const db = normalizePrice(dog?.back);
  const dl = normalizePrice(dog?.lay);

  if (!fb || !fl || !db || !dl) {
    return suspendResult('one-sided book');
  }
  if (
    !isValidPriceRange(fb) || !isValidPriceRange(fl) ||
    !isValidPriceRange(db) || !isValidPriceRange(dl)
  ) {
    return suspendResult('exchange price out of range');
  }
  if (fb >= fl - EPS || db >= dl - EPS) {
    return suspendResult('crossed exchange book');
  }
  if (fb <= BM_MIN_FAV_PRICE + EPS) {
    return suspendResult(`end-game guard (favBack ${fb} <= ${BM_MIN_FAV_PRICE})`);
  }

  let pf = mid(fb, fl);
  let pd = mid(db, dl);
  const s = pf + pd;
  if (!(s > 0)) return suspendResult('invalid probability sum');
  pf /= s;
  pd /= s;

  const m = BM_MARGIN;
  if (pf - m <= 0 || pd - m <= 0 || pf + m >= 1 || pd + m >= 1) {
    return suspendResult('end-game guard (margin overflow)');
  }

  const q = (p) => ({ back: 1 / (p + m), lay: 1 / (p - m) });
  const F = q(pf);
  const D = q(pd);
  const bad = [F.back, F.lay, D.back, D.lay].some((x) => !(x >= 1.01 && x <= 1000));
  if (bad || F.back >= F.lay || D.back >= D.lay || F.back <= BM_MIN_FAV_PRICE) {
    return suspendResult('end-game guard');
  }

  const fOut = round2(F);
  const dOut = round2(D);
  if (fOut.back >= fOut.lay || dOut.back >= dOut.lay || fOut.back <= BM_MIN_FAV_PRICE) {
    return suspendResult('end-game guard (rounded)');
  }

  return {
    status: 'OPEN',
    reason: null,
    fav: fOut,
    dog: dOut,
  };
}

module.exports = {
  tickForPrice,
  isValidPriceRange,
  isValidBetfairTick,
  validateRunnerBook,
  validateMatchOddsBook,
  deriveBookmaker,
  getBookmakerConfig,
};
