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

function parseRunsWkts(str, fallbackWkts = 0) {
  const parts = String(str || '0/0').split('&').pop().trim().split('/');
  const runs = parseInt(parts[0], 10) || 0;
  const wkts = parts[1] !== undefined ? (parseInt(parts[1], 10) || 0) : (Number(fallbackWkts) || 0);
  return { runs, wkts, hasPlay: runs > 0 || wkts > 0 };
}

/**
 * Universal score-driven winning-stage detector (T10, T20, ODI).
 *
 * Returns `{ active, favSide: 'A'|'B'|null, impossible: boolean, reason: string|null }`.
 * Keeps competitive matches untouched (e.g. 4 off 2 balls stays normal live odds)
 * and locks true winning-stage end-games immediately:
 *   - Last-ball boundary required (remBalls === 1 && remRuns >= 4, e.g. 19.5: 4 off 1)
 *   - Steep final-over climb (remBalls <= 6 && remRuns > remBalls * 4)
 *   - Last-wicket steep chase (wickets >= 9 && remBalls <= 18 && remRuns > remBalls * 2.5)
 *   - Mathematically decided / impossible (remRuns <= 0, wkts >= 10, remBalls <= 0, remRuns > remBalls * 6)
 *   - Overwhelming live win probability (prob >= 0.96)
 */
function detectWinningStageFromScore(score = {}, opts = {}) {
  const none = { active: false, favSide: null, impossible: false, reason: null };
  if (!score || opts.isTestMatch) return none;
  if (score.isInningsBreak) return none;

  const target = Number(score.target || 0);
  if (!(target > 0)) return none;

  const a = parseRunsWkts(score.teamA_runs, score.teamA_wickets);
  const b = parseRunsWkts(score.teamB_runs, score.teamB_wickets);
  if (!(a.hasPlay && b.hasPlay)) return none; // never trigger during 1st innings or innings break

  const battingTeam = score.battingTeam === 'teamA' ? 'A' : (score.battingTeam === 'teamB' ? 'B' : (b.runs > 0 && a.runs > 0 ? 'B' : null));
  if (!battingTeam) return none;
  const bowlingTeam = battingTeam === 'A' ? 'B' : 'A';
  const chasing = battingTeam === 'A' ? a : b;
  const chasingWkts = Math.max(chasing.wkts, Number(score.wickets) || 0);
  const remRuns = Number.isFinite(Number(score.remRuns)) ? Number(score.remRuns) : Math.max(0, target - chasing.runs);
  const remBalls = Number.isFinite(Number(score.remBalls)) ? Number(score.remBalls) : null;

  if (chasing.runs >= target || remRuns <= 0) {
    return { active: true, favSide: battingTeam, impossible: true, reason: 'target_reached' };
  }
  if (chasingWkts >= 10 || (remBalls !== null && remBalls <= 0)) {
    return { active: true, favSide: bowlingTeam, impossible: true, reason: 'chase_exhausted' };
  }
  if (remBalls !== null && remBalls > 0 && remRuns > remBalls * 6) {
    return { active: true, favSide: bowlingTeam, impossible: true, reason: `impossible_chase_${remRuns}_off_${remBalls}` };
  }
  // Exact 19.5 screenshot rule: needing >= 4 runs off the very last legal ball -> bowling side winning-stage fav
  if (remBalls === 1 && remRuns >= 4) {
    return { active: true, favSide: bowlingTeam, impossible: false, reason: `last_ball_boundary_${remRuns}_off_1` };
  }
  // Final-over steep chase: > 4 RPB required (e.g. 9+ off 2, 13+ off 3, 17+ off 4, 21+ off 5, 25+ off 6)
  if (remBalls !== null && remBalls > 0 && remBalls <= 6 && remRuns > remBalls * 4) {
    return { active: true, favSide: bowlingTeam, impossible: false, reason: `final_over_steep_${remRuns}_off_${remBalls}` };
  }
  // Last-wicket pair facing steep chase (e.g. 9 wkts down needing 16+ off 6, 31+ off 12, 46+ off 18)
  if (chasingWkts >= 9 && remBalls !== null && remBalls > 0 && remBalls <= 18 && remRuns > remBalls * 2.5) {
    return { active: true, favSide: bowlingTeam, impossible: false, reason: `last_wkt_steep_${remRuns}_off_${remBalls}` };
  }
  // Overwhelming live win probability (matches <= 1.04 odds)
  const pA = Number(opts.probA);
  const pB = Number(opts.probB);
  if (Number.isFinite(pA) && Number.isFinite(pB)) {
    if (pA >= 0.96) return { active: true, favSide: 'A', impossible: pA >= 0.999, reason: `win_prob_${pA.toFixed(3)}` };
    if (pB >= 0.96) return { active: true, favSide: 'B', impossible: pB >= 0.999, reason: `win_prob_${pB.toFixed(3)}` };
  }

  return none;
}

/**
 * Canonical BPExch Winning-Stage Book Shaper (Universal for T10, T20, ODI, and 2-way Test endgame).
 *
 * On Betfair / BPExch, when one team is overwhelmingly winning (e.g. 4 needed off 1 ball, or 36 off 6):
 *   - Favourite (winning side): BACK = EMPTY (null), LAY = 1.01 (real size if available, never fabricated)
 *   - Underdog  (losing side):  BACK = 100+ (real >=100 if present, else 1000 if impossible / 100 if still possible),
 *                               LAY  = real >=100 if present, else EMPTY if impossible / 990 if still possible
 *
 * Protects against:
 *   - Stale mid-transition odds after a decisive ball (e.g. 1.16/1.18 & 6.4/7.4 at 19.5: 4 off 1)
 *   - BOTH runners showing BACK = 1000 / LAY = null (impossible 0.2% implied prob sum)
 *   - Favourite showing BACK = 1000 / LAY = null while live score strongly favours it
 *   - One runner at LAY = 1.01 while the other side is missing/inverted
 */
function normalizeWinningStageBook(params = {}) {
  let {
    teamABack,
    teamALay,
    teamBBack,
    teamBLay,
    depthBackA = '',
    depthLayA = '',
    depthBackB = '',
    depthLayB = '',
    teamALadderBack = [],
    teamALadderLay = [],
    teamBLadderBack = [],
    teamBLadderLay = [],
    isTestMatch = false,
    drawBack = null,
    drawLay = null,
    probA = null,
    probB = null,
    prevBook = null,
    scoreWinningStage = null,
  } = params;

  const cleanResult = (shaped = false, shapeReason = null) => ({
    shaped,
    shapeReason,
    teamABack,
    teamALay,
    teamBBack,
    teamBLay,
    depthBackA,
    depthLayA,
    depthBackB,
    depthLayB,
    teamALadderBack,
    teamALadderLay,
    teamBLadderBack,
    teamBLadderLay,
  });

  // Skip 3-way Test markets while Draw is still actively priced
  const hasActiveDraw = isTestMatch && (
    (normalizePrice(drawBack) !== null && Number(drawBack) < 100) ||
    (normalizePrice(drawLay) !== null && Number(drawLay) < 100)
  );
  if (hasActiveDraw) return cleanResult(false);

  const aB = normalizePrice(teamABack);
  const aL = normalizePrice(teamALay);
  const bB = normalizePrice(teamBBack);
  const bL = normalizePrice(teamBLay);

  // Already canonical BPExch winning-stage book (one runner LAY<=1.05/no BACK, other BACK>=20/no LAY)
  const aIsCleanFav = aB === null && aL !== null && aL <= 1.05 + EPS;
  const bIsCleanFav = bB === null && bL !== null && bL <= 1.05 + EPS;
  const aIsCleanDog = aL === null && aB !== null && aB >= 20 - EPS;
  const bIsCleanDog = bL === null && bB !== null && bB >= 20 - EPS;
  if ((aIsCleanFav && bIsCleanDog) || (bIsCleanFav && aIsCleanDog)) {
    return cleanResult(false);
  }

  // Helper to resolve which runner is the true favourite (A or B)
  const resolveFavSide = () => {
    // 0. Explicit score-driven winning-stage verdict (e.g. 19.5: 4 off 1 ball -> bowling side fav)
    if (scoreWinningStage?.active && (scoreWinningStage.favSide === 'A' || scoreWinningStage.favSide === 'B')) {
      return scoreWinningStage.favSide;
    }
    // 1. Authoritative live score win probability (handles any inverted/dust quote cleanly)
    const pA = Number(probA);
    const pB = Number(probB);
    if (Number.isFinite(pA) && Number.isFinite(pB) && Math.abs(pA - pB) >= 0.20) {
      return pA > pB ? 'A' : 'B';
    }
    // 2. Previous valid book before the glitch
    if (prevBook) {
      const paRef = normalizePrice(prevBook.teamABack) ?? normalizePrice(prevBook.teamALay);
      const pbRef = normalizePrice(prevBook.teamBBack) ?? normalizePrice(prevBook.teamBLay);
      if (paRef !== null && pbRef !== null && Math.abs(paRef - pbRef) > EPS) {
        return paRef < pbRef ? 'A' : 'B';
      }
      if (paRef !== null && paRef <= 1.20 && (pbRef === null || pbRef >= 5)) return 'A';
      if (pbRef !== null && pbRef <= 1.20 && (paRef === null || paRef >= 5)) return 'B';
    }
    // 3. Explicit low-lay signal
    if (aL !== null && aL <= 1.05 + EPS && (bL === null || bL > 1.05 + EPS)) return 'A';
    if (bL !== null && bL <= 1.05 + EPS && (aL === null || aL > 1.05 + EPS)) return 'B';
    // 4. Lower existing back price
    if (aB !== null && bB !== null && Math.abs(aB - bB) > EPS) {
      return aB < bB ? 'A' : 'B';
    }
    return null;
  };

  // Detect broken / impossible / dust-inverted OR score-confirmed winning-stage books
  const scoreConfirmed = Boolean(scoreWinningStage?.active && scoreWinningStage.favSide);
  const bothExtremeBack = aB !== null && bB !== null && aB >= 50 - EPS && bB >= 50 - EPS;
  const impossibleProbSum = aB !== null && bB !== null && (1 / aB + 1 / bB) < 0.25;
  const oneSideLowLay = (aIsCleanFav && !bIsCleanDog) || (bIsCleanFav && !aIsCleanDog);
  const oneSideHighBackNoLay =
    (aL === null && aB !== null && aB >= 100 && (bB === null || bB >= 100) && bL === null) ||
    (bL === null && bB !== null && bB >= 100 && (aB === null || aB >= 100) && aL === null);
  const favInvertedByScore = (() => {
    const pA = Number(probA);
    const pB = Number(probB);
    if (!Number.isFinite(pA) || !Number.isFinite(pB)) return false;
    if (pA >= 0.96 && aB !== null && aB >= 50 && aL === null) return true;
    if (pB >= 0.96 && bB !== null && bB >= 50 && bL === null) return true;
    return false;
  })();

  if (!scoreConfirmed && !bothExtremeBack && !impossibleProbSum && !oneSideLowLay && !oneSideHighBackNoLay && !favInvertedByScore) {
    return cleanResult(false);
  }

  const favSide = resolveFavSide();
  if (!favSide) return cleanResult(false);

  const isImpossible = Boolean(scoreWinningStage?.impossible);
  const applyCanonical = (favIsA, reason) => {
    const rawFavLay = favIsA ? aL : bL;
    const rawFavLayVol = favIsA ? depthLayA : depthLayB;
    const rawFavLayLadder = favIsA ? teamALadderLay : teamBLadderLay;
    const rawDogBack = favIsA ? bB : aB;
    const rawDogBackVol = favIsA ? depthBackB : depthBackA;
    const rawDogBackLadder = favIsA ? teamBLadderBack : teamALadderBack;
    const rawDogLay = favIsA ? bL : aL;
    const rawDogLayVol = favIsA ? depthLayB : depthLayA;
    const rawDogLayLadder = favIsA ? teamBLadderLay : teamALadderLay;

    // Universal BPExch winning-stage favourite lay = 1.01 (keep real volume only when source is already 1.01)
    const favAlready101 = rawFavLay !== null && Math.abs(rawFavLay - 1.01) < EPS;
    const favLayPx = scoreConfirmed ? 1.01 : (rawFavLay !== null && rawFavLay >= 1.01 && rawFavLay <= 1.05 ? rawFavLay : 1.01);
    const favLayVol = favAlready101 ? (rawFavLayVol || '') : '';
    const favLayLadder =
      favAlready101 && Array.isArray(rawFavLayLadder) && rawFavLayLadder.length > 0
        ? rawFavLayLadder.slice(0, 3)
        : [{ price: favLayPx, volume: favLayVol }];

    // Underdog back: keep real >=100 price & size; otherwise 1000 (impossible) or 100 (still technically live, e.g. 4 off 1)
    const defaultDogBack = isImpossible || !scoreConfirmed ? 1000 : 100;
    const dogBackPx = rawDogBack !== null && rawDogBack >= 100 && rawDogBack <= 1000 ? rawDogBack : defaultDogBack;
    const dogBackVol = rawDogBack !== null && rawDogBack >= 100 ? (rawDogBackVol || '') : '';
    const dogBackLadder =
      rawDogBack !== null && rawDogBack >= 100 && Array.isArray(rawDogBackLadder) && rawDogBackLadder.length > 0
        ? rawDogBackLadder.slice(0, 3)
        : [{ price: dogBackPx, volume: dogBackVol }];

    // Underdog lay: keep real >=100 price & size; for score-confirmed non-impossible end-game (e.g. 4 off 1 -> 100/990), set 990
    let dogLayPx = null;
    let dogLayVol = '';
    let dogLayLadder = [];
    if (rawDogLay !== null && rawDogLay >= 100 && rawDogLay <= 1000 && rawDogLay > dogBackPx) {
      dogLayPx = rawDogLay;
      dogLayVol = rawDogLayVol || '';
      dogLayLadder = Array.isArray(rawDogLayLadder) && rawDogLayLadder.length > 0
        ? rawDogLayLadder.slice(0, 3)
        : [{ price: dogLayPx, volume: dogLayVol }];
    } else if (scoreConfirmed && !isImpossible && dogBackPx < 990) {
      dogLayPx = 990;
      dogLayVol = '';
      dogLayLadder = [{ price: 990, volume: '' }];
    }

    if (favIsA) {
      teamABack = null;
      teamALay = favLayPx;
      depthBackA = '';
      depthLayA = favLayVol;
      teamALadderBack = [];
      teamALadderLay = favLayLadder;

      teamBBack = dogBackPx;
      teamBLay = dogLayPx;
      depthBackB = dogBackVol;
      depthLayB = dogLayVol;
      teamBLadderBack = dogBackLadder;
      teamBLadderLay = dogLayLadder;
    } else {
      teamBBack = null;
      teamBLay = favLayPx;
      depthBackB = '';
      depthLayB = favLayVol;
      teamBLadderBack = [];
      teamBLadderLay = favLayLadder;

      teamABack = dogBackPx;
      teamALay = dogLayPx;
      depthBackA = dogBackVol;
      depthLayA = dogLayVol;
      teamALadderBack = dogBackLadder;
      teamALadderLay = dogLayLadder;
    }
    return cleanResult(true, reason);
  };

  const reason = scoreConfirmed
    ? `score_winning_stage:${scoreWinningStage.reason}`
    : bothExtremeBack
      ? 'both_extreme_back'
      : impossibleProbSum
        ? 'impossible_prob_sum'
        : favInvertedByScore
          ? 'fav_inverted_by_score'
          : oneSideLowLay
            ? 'one_sided_low_lay'
            : 'one_sided_high_back';

  return applyCanonical(favSide === 'A', reason);
}

module.exports = {
  tickForPrice,
  isValidPriceRange,
  isValidBetfairTick,
  validateRunnerBook,
  validateMatchOddsBook,
  detectWinningStageFromScore,
  normalizeWinningStageBook,
  deriveBookmaker,
  getBookmakerConfig,
};
