'use strict';

const EPS = 0.001;
const MATCHED_STATUSES = new Set(['matched', 'MATCHED', 'pending']);
const OPEN_STATUSES = new Set(['open', 'OPEN', 'unmatched']);

function matchesTeamName(runnerStr, teamStr) {
  if (!runnerStr || !teamStr) return false;
  const r = String(runnerStr).trim().toLowerCase().replace(/\s+bm$/i, '').trim();
  const t = String(teamStr).trim().toLowerCase().replace(/\s+bm$/i, '').trim();
  return Boolean(r && t && (r === t || r.includes(t) || t.includes(r)));
}

function cleanGroupSlug(str) {
  return String(str || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Determine canonical exposure-netting group key for a bet on a match.
 * Bets sharing the same exposure group net their liabilities against each other
 * (e.g., match_odds + bookmaker share the same winner outcomes teamA / teamB / draw).
 */
function getExposureGroup(matchId, marketType, runner, matchDoc = null) {
  const mType = String(marketType || 'match_odds').toLowerCase().trim();
  if (mType === 'match_odds' || mType === 'bookmaker' || !mType) {
    return 'match_winner';
  }
  if (mType === 'tied_match') return 'tied_match';
  if (mType === 'toss') return 'toss';
  if (mType === 'even_odd') {
    const clean = cleanGroupSlug(runner).replace(/\b(even|odd)\b/g, '').trim();
    return `even_odd:${clean || 'default'}`;
  }
  if (mType === 'betfair_fancy' || mType === 'fancy') {
    const clean = cleanGroupSlug(runner).replace(/\b(yes|no|back|lay)\b/g, '').trim();
    return `line:${mType}:${clean || cleanGroupSlug(runner)}`;
  }
  if (mType === 'figure') {
    const clean = cleanGroupSlug(runner).replace(/digit\s*\d+/gi, '').trim();
    return `figure:${clean || 'default'}`;
  }
  return mType;
}

/**
 * Map a runner label onto canonical outcome keys within its group.
 */
function resolveRunnerOutcome(runner, groupKey, matchDoc = null) {
  const norm = cleanGroupSlug(runner);
  if (groupKey === 'match_winner' || groupKey === 'toss') {
    if (norm === 'the draw' || norm === 'draw' || norm === 'x') return 'draw';
    const teamA = matchDoc?.teamA || '';
    const teamB = matchDoc?.teamB || '';
    if (matchesTeamName(norm, teamA)) return 'teamA';
    if (matchesTeamName(norm, teamB)) return 'teamB';
    return norm;
  }
  if (groupKey === 'tied_match') {
    return norm.includes('no') ? 'no' : 'yes';
  }
  if (groupKey.startsWith('even_odd:')) {
    return norm.includes('odd') ? 'odd' : 'even';
  }
  if (groupKey.startsWith('figure:')) {
    const m = norm.match(/digit\s*(\d+)/i);
    return m ? m[1] : norm;
  }
  return norm;
}

/**
 * Single-bet standalone liability (legacy fallback & ceiling calculation).
 */
function getStandaloneLiability(bet) {
  const stake = Math.round(Number(bet?.stake || 0));
  if (stake <= 0) return 0;
  const mType = String(bet?.marketType || '').toLowerCase();
  if (mType === 'betfair_fancy') return stake;
  const side = String(bet?.type || 'back').toLowerCase();
  const odds = Number(bet?.odds || 0);
  if (side === 'lay' && odds > 1) {
    return Math.round(stake * (odds - 1));
  }
  return stake;
}

/**
 * Compute worst-case exposure (>= 0) across all possible outcomes of a single market group.
 */
function computeGroupExposure(bets, groupKey, matchDoc = null) {
  if (!Array.isArray(bets) || bets.length === 0) return 0;

  // 1. Line markets (BetFair Fancy / Fancy) — evaluate integer run boundaries
  if (groupKey.startsWith('line:')) {
    const points = new Set([0]);
    for (const b of bets) {
      const line = Math.round(Number(b.odds || 0));
      if (line > 0) {
        points.add(line - 1);
        points.add(line);
        points.add(line + 1);
      }
    }
    let worstPL = 0;
    for (const totalRuns of points) {
      let net = 0;
      for (const b of bets) {
        const stake = Math.round(Number(b.stake || 0));
        const line = Number(b.odds || 0);
        const side = String(b.type || 'back').toLowerCase();
        const isLine = String(b.marketType || '').toLowerCase() === 'betfair_fancy';
        const profitIfWin = isLine ? stake : Math.round(stake * Math.max(0.01, (Number(b.rate || 1.95) - 1)));
        const yesWins = totalRuns >= line;
        if (side === 'back' || side === 'yes') {
          net += yesWins ? profitIfWin : -stake;
        } else {
          net += yesWins ? -profitIfWin : stake;
        }
      }
      if (net < worstPL) worstPL = net;
    }
    return Math.max(0, -worstPL);
  }

  // 2. Discrete outcome markets (Match Odds + Bookmaker, Toss, Tied Match, Even/Odd, Figure)
  const outcomesSet = new Set();
  if (groupKey === 'match_winner' || groupKey === 'toss') {
    outcomesSet.add('teamA');
    outcomesSet.add('teamB');
    if (groupKey === 'match_winner' && (matchDoc?.isTestMatch || matchDoc?.backOddsDraw != null || matchDoc?.bookmakerBackDraw != null)) {
      outcomesSet.add('draw');
    }
  } else if (groupKey === 'tied_match') {
    outcomesSet.add('yes');
    outcomesSet.add('no');
  } else if (groupKey.startsWith('even_odd:')) {
    outcomesSet.add('even');
    outcomesSet.add('odd');
  } else if (groupKey.startsWith('figure:')) {
    for (let d = 0; d <= 9; d++) outcomesSet.add(String(d));
  }

  for (const b of bets) {
    outcomesSet.add(resolveRunnerOutcome(b.runner, groupKey, matchDoc));
  }
  const outcomes = Array.from(outcomesSet);
  if (outcomes.length < 2) {
    // Unknown single-runner edge case: sum standalone liabilities conservatively
    return bets.reduce((s, b) => s + getStandaloneLiability(b), 0);
  }

  let worstPL = 0;
  for (const winOutcome of outcomes) {
    let netPL = 0;
    for (const b of bets) {
      const stake = Math.round(Number(b.stake || 0));
      const odds = Number(b.odds || 0);
      const side = String(b.type || 'back').toLowerCase();
      const betOutcome = resolveRunnerOutcome(b.runner, groupKey, matchDoc);
      const winProfit = odds > 1 ? Math.round(stake * (odds - 1)) : 0;
      const selectionWon = betOutcome === winOutcome;

      if (side === 'back') {
        netPL += selectionWon ? winProfit : -stake;
      } else {
        netPL += selectionWon ? -winProfit : stake;
      }
    }
    if (netPL < worstPL) worstPL = netPL;
  }

  return Math.max(0, -worstPL);
}

/**
 * Compute net wallet adjustment needed to place `candidateBet` against existing active bets
 * in the same market group.
 *
 * Returns:
 *   - exposureGroup
 *   - walletDelta (>0 reduces walletBalance, <0 unlocks previously locked exposure back into wallet)
 *   - requiredBalance (>=0 minimum walletBalance needed; 0 for zero-balance hedges!)
 *   - exposureBefore / exposureAfter
 */
function calculatePlacementDelta({ existingBets = [], candidateBet, isOpenBet = false, matchDoc = null }) {
  const groupKey = getExposureGroup(candidateBet.matchId, candidateBet.marketType, candidateBet.runner, matchDoc);
  const groupBets = existingBets.filter(
    (b) => getExposureGroup(b.matchId, b.marketType, b.runner, matchDoc) === groupKey
  );

  const matchedBets = groupBets.filter((b) => MATCHED_STATUSES.has(String(b.status || '')));
  const openBets = groupBets.filter((b) => OPEN_STATUSES.has(String(b.status || '')));

  if (!isOpenBet) {
    const exposureBefore = computeGroupExposure(matchedBets, groupKey, matchDoc);
    const exposureAfter = computeGroupExposure([...matchedBets, candidateBet], groupKey, matchDoc);
    const walletDelta = exposureAfter - exposureBefore;
    return {
      exposureGroup: groupKey,
      exposureBefore,
      exposureAfter,
      walletDelta,
      requiredBalance: Math.max(0, walletDelta),
    };
  }

  // Open bet: charge incremental worst-case exposure (never prematurely unlock cash while unmatched,
  // while permitting 0-balance hedges when exposureAfter <= exposureBefore)
  const combinedBefore = [...matchedBets, ...openBets];
  const exposureBefore = computeGroupExposure(combinedBefore, groupKey, matchDoc);
  const exposureAfter = computeGroupExposure([...combinedBefore, candidateBet], groupKey, matchDoc);
  const walletDelta = Math.max(0, exposureAfter - exposureBefore);

  return {
    exposureGroup: groupKey,
    exposureBefore,
    exposureAfter,
    walletDelta,
    requiredBalance: walletDelta,
  };
}

/**
 * Compute wallet & lockedAmount adjustment when an OPEN bet transitions to MATCHED.
 */
function calculateOpenToMatchedAdjustment({ existingGroupBets = [], openBet, matchDoc = null }) {
  const groupKey = getExposureGroup(openBet.matchId, openBet.marketType, openBet.runner, matchDoc);
  const matchedOther = existingGroupBets.filter(
    (b) => String(b._id) !== String(openBet._id) && MATCHED_STATUSES.has(String(b.status || ''))
  );
  const matchedExposureBefore = computeGroupExposure(matchedOther, groupKey, matchDoc);
  const matchedExposureAfter = computeGroupExposure([...matchedOther, openBet], groupKey, matchDoc);
  const newLockedAmount = matchedExposureAfter - matchedExposureBefore;
  const prevLocked = openBet.lockedAmount != null ? Number(openBet.lockedAmount) : getStandaloneLiability(openBet);
  const walletCredit = prevLocked - newLockedAmount; // positive refunds excess lock to user's wallet

  return {
    exposureGroup: groupKey,
    newLockedAmount,
    prevLocked,
    walletCredit,
  };
}

/**
 * Evaluate bet placement odds & directional slippage rules:
 *
 * Req 2 (Back price move / 2.18 vs 2.20):
 *   - Normal market submit at 2.20 when live market is 2.18 (< 2.20) -> CANCEL immediately (not placed).
 *   - Explicit OPEN order at 2.20 while live is 2.18 -> queue OPEN until live reaches >= 2.20.
 *
 * Req 3 (Lay price move / exceeded rate):
 *   - User requests Lay above live rate (e.g. live 1.61, user exceeds to 1.70):
 *     * If mode is OPEN: queue OPEN until live Lay rate rises to >= 1.70.
 *     * If mode is MARKET and live Lay rate < requestedOdds: CANCEL immediately.
 *     * If live Lay rate >= requestedOdds (exact match or favorable higher market rate): MATCH cleanly.
 */
function evaluateOddsExecution({
  betType,
  marketType,
  requestedOdds,
  validOdds = [],
  orderMode = 'MARKET',
  allowAboveRateMatch = false,
}) {
  const side = String(betType || 'back').toLowerCase();
  const mType = String(marketType || 'match_odds').toLowerCase();
  const mode = String(orderMode || 'MARKET').toUpperCase();
  const reqOdds = Number(requestedOdds);
  const isLineMarket = mType === 'betfair_fancy';
  const cleanValid = (Array.isArray(validOdds) ? validOdds : []).map(Number).filter((v) => Number.isFinite(v) && v > 0);

  if (!Number.isFinite(reqOdds) || (isLineMarket ? reqOdds <= 0 : reqOdds <= 1)) {
    return { action: 'CANCEL', reason: 'Bet not placed to this market', executionOdds: reqOdds };
  }

  // Requirement 5: When decimal odds are 100 or more, bet MUST NOT be placed (except run-line fancy markets)
  if (!isLineMarket && reqOdds >= 100) {
    return {
      action: 'CANCEL',
      reason: 'Bet cannot be placed when odds are 100 or above',
      executionOdds: reqOdds,
    };
  }

  if (cleanValid.length === 0) {
    return mode === 'OPEN'
      ? { action: 'OPEN', reason: 'Waiting for market odds', executionOdds: reqOdds }
      : { action: 'CANCEL', reason: 'Market odds unavailable — bet cancelled', executionOdds: reqOdds };
  }

  // Also block MARKET execution if active live market rate is >= 100 on decimal markets
  if (!isLineMarket && mode === 'MARKET' && cleanValid[0] >= 100) {
    return {
      action: 'CANCEL',
      reason: 'Bet cannot be placed when odds are 100 or above',
      executionOdds: cleanValid[0],
    };
  }

  const exactMatch = cleanValid.some((v) => Math.abs(v - reqOdds) <= EPS);

  // Fixed-price markets require exact price match
  if (mType === 'toss' || mType === 'figure' || mType === 'even_odd' || mType === 'fancy') {
    if (exactMatch) return { action: 'MATCH', executionOdds: reqOdds };
    return mode === 'OPEN'
      ? { action: 'OPEN', reason: `Open bet queued @ ${reqOdds} (live is ${cleanValid[0]})`, executionOdds: reqOdds }
      : {
          action: 'CANCEL',
          reason: `Odds changed to ${cleanValid[0]}; bet at ${reqOdds} cancelled`,
          executionOdds: reqOdds,
        };
  }

  // Betfair fancy line markets
  if (mType === 'betfair_fancy') {
    if (exactMatch) return { action: 'MATCH', executionOdds: reqOdds };
    return mode === 'OPEN'
      ? { action: 'OPEN', reason: `Open line bet queued @ ${reqOdds}`, executionOdds: reqOdds }
      : { action: 'CANCEL', reason: `Line moved to ${cleanValid[0]}; bet @ ${reqOdds} cancelled`, executionOdds: reqOdds };
  }

  // Orderbook / Exchange decimal markets (match_odds, bookmaker, tied_match):
  // - On new bet placement (`allowAboveRateMatch === true`):
  //     * requestedOdds === live OR requestedOdds > live (incremented) -> MATCH immediately (Matched Bets + live P/L).
  //     * requestedOdds < live (decremented below running rate) -> queue in OPEN bets.
  // - On background open-bet matching (`orderMode === 'OPEN'`, `allowAboveRateMatch === false`):
  //     * Match strictly when live best price hits the exact requested odds.
  const currentMarketRate = cleanValid[0];
  const sideLabel = side === 'lay' ? 'Lay' : 'Back';

  if (allowAboveRateMatch) {
    if (exactMatch || reqOdds >= currentMarketRate - EPS) {
      return { action: 'MATCH', executionOdds: reqOdds };
    }
    return {
      action: 'OPEN',
      reason: `Live ${sideLabel} rate is ${currentMarketRate}. Queued in Open Bets until ${sideLabel} rate reaches ${reqOdds}`,
      executionOdds: reqOdds,
    };
  }

  if (mode === 'OPEN') {
    if (Math.abs(currentMarketRate - reqOdds) <= EPS) {
      return { action: 'MATCH', executionOdds: reqOdds };
    }
    return {
      action: 'OPEN',
      reason: `Live ${sideLabel} rate is ${currentMarketRate}. Queued in Open Bets until ${sideLabel} rate reaches ${reqOdds}`,
      executionOdds: reqOdds,
    };
  }

  if (exactMatch) {
    return { action: 'MATCH', executionOdds: reqOdds };
  }

  return {
    action: 'CANCEL',
    reason: `Rate moved to ${currentMarketRate} (requested ${reqOdds}) — bet cancelled`,
    executionOdds: reqOdds,
  };
}

module.exports = {
  EPS,
  MATCHED_STATUSES,
  OPEN_STATUSES,
  getExposureGroup,
  resolveRunnerOutcome,
  getStandaloneLiability,
  computeGroupExposure,
  calculatePlacementDelta,
  calculateOpenToMatchedAdjustment,
  evaluateOddsExecution,
};
