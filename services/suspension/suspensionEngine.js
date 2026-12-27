// suspensionEngine.js — Live Orchestrator for Fancy, Fancy 2, Even/Odd, Last Figure
// Implements SUSPENSION_ENGINE_CONTEXT.md Section 5 ("Where it runs")

import {
  ballsToDecision,
  isStale,
  distStats,
  decidedProbability,
  detectEvents,
  initSm,
  step,
  worstCaseLiability,
  DEFAULT_CONFIG,
  REASON_PRIORITY,
} from './suspension.reference.js';

/**
 * Production engine configuration:
 * - 300s staleMs: prevents premature FEED_STALE suspensions during normal cricket play/polling gaps
 * - freshStreakToReopen 1: reopens immediately upon fresh score delivery or BALL CHALOO clear
 * - pEarlyEndMax 0.98 / decidedProb 0.995: keeps Fancy 2 open unless BALL CHALOO!! or genuinely ended
 */
const ENGINE_CONFIG = {
  ...DEFAULT_CONFIG,
  staleMs: 300000,
  freshStreakToReopen: 1,
  decidedProb: 0.995,
  pEarlyEndMax: 0.98,
  holdMs: { ...DEFAULT_CONFIG.holdMs, wicket: 1000, noball: 500, overEnd: 0, newInnings: 1500 },
  endZoneBalls: { line: 1, fancy2: 1, evenodd: 2, lastfigure: 1 },
};

import { resolveEffectiveBattingState } from '../pricing/pricingEngine.js';

import Match from '../../models/Match.js';
import Bet from '../../models/Bet.js';
import SuspensionAudit from '../../models/SuspensionAudit.js';
import supabaseService from '../supabaseService.js';

/**
 * In-memory state machine tracking per match and market.
 * Map: matchId -> Map(marketKey -> sm)
 */
const matchSmStore = new Map();
const matchStateSeqMap = new Map();
const matchPrevStateMap = new Map();
const matchManualHoldMap = new Map(); // matchId -> Set(marketKey)
const matchMatchedBetsCache = new Map(); // matchId -> { fetchedAt, bets }

/** Active SSE clients subscribed to suspension streams */
const sseClients = new Map(); // matchId -> Set(res)

let ioInstance = null;
let timerHandle = null;

/** Parse overs string like "9.2" into total legal balls (9 * 6 + 2 = 56) */
export function parseLegalBalls(oversStr) {
  if (!oversStr) return 0;
  const parts = String(oversStr).trim().split('.');
  const overs = parseInt(parts[0], 10) || 0;
  const balls = parseInt(parts[1], 10) || 0;
  return overs * 6 + Math.min(balls, 6);
}

/** Extract total runs from score object or string like "80/2" */
export function parseRuns(scoreObj) {
  if (!scoreObj) return 0;
  if (typeof scoreObj.runs === 'number') return scoreObj.runs;
  const runsStr = scoreObj.teamA_runs || scoreObj.teamB_runs || '0';
  const val = parseInt(String(runsStr).split(/[\/-]/)[0], 10);
  return isNaN(val) ? 0 : val;
}

/** Parse market specifications from market names */
export function parseMarketSpec(market, sectionType, defaultInnings = 1) {
  const name = market.name || '';
  const lower = name.toLowerCase();

  let overN = market.overN || 10;
  let innings = market.innings || defaultInnings || 1;
  let type = 'fancy2';
  let wicketN = undefined;

  if (sectionType === 'figure' || lower.includes('last figure') || lower.includes('figure')) {
    type = 'lastfigure';
    overN = 15;
  } else if (sectionType === 'evenodd' || lower.includes('even') || lower.includes('odd')) {
    type = 'evenodd';
    overN = 15;
  } else if (lower.includes('fall of') && lower.includes('wkt')) {
    type = 'fall_of_wicket';
    const matchWkt = lower.match(/fall of (\d+)/);
    wicketN = matchWkt ? parseInt(matchWkt[1], 10) : 1;
  } else if (
    market.isPlayerProp ||
    lower.includes('boundaries') ||
    lower.includes('balls face') ||
    (/\bruns\b/.test(lower) && !lower.includes('over run'))
  ) {
    type = 'player_prop';
  } else if (lower.includes('run only')) {
    type = 'fancy2';
  } else {
    type = 'fancy2';
  }

  // Extract over number from name if present
  const overMatch = name.match(/(\d+)\s*Over/i);
  if (overMatch) {
    overN = parseInt(overMatch[1], 10);
  }
  if (lower.includes('2nd inn') || lower.includes('2nd innings')) {
    innings = 2;
  }

  return {
    id: market._id ? String(market._id) : name,
    name,
    type,
    overN,
    wicketN,
    innings,
    maxBet: market.maxBet || (type === 'lastfigure' ? 100000 : 2000000),
  };
}

/** Build quote object formatted for suspension evaluator */
export function buildQuote(marketSpec, market, stateSeq) {
  if (marketSpec.type === 'lastfigure') {
    const odds = (market.digits || []).map((d) => d.odds || 8.85);
    if (odds.length !== 10) return null;
    return { stateSeq, odds };
  }
  if (marketSpec.type === 'evenodd') {
    if (!market.backPrice || !market.layPrice) return null;
    return {
      stateSeq,
      backOdd: Number(market.backPrice),
      layOdd: Number(market.layPrice),
      backEven: Number(market.backPrice),
      layEven: Number(market.layPrice),
    };
  }
  // fancy2 / line
  if (market.backPrice !== null && market.backPrice !== undefined &&
    market.layPrice !== null && market.layPrice !== undefined) {
    return {
      stateSeq,
      yesLine: Number(market.backPrice),
      noLine: Number(market.layPrice),
    };
  }
  return null;
}

async function loadMatchMatchedBets(matchId) {
  if (Bet.db?.readyState !== 1) return [];
  const cleanId = String(matchId);
  const altId = cleanId.startsWith('id') ? cleanId.replace(/^id/, '') : ('id' + cleanId);
  const now = Date.now();
  const cached = matchMatchedBetsCache.get(cleanId);
  if (cached && (now - cached.fetchedAt) < 3000) {
    return cached.bets;
  }
  const bets = await Bet.find({
    matchId: { $in: [cleanId, altId] },
    status: 'MATCHED',
  }).select('runner type odds stake').lean();
  matchMatchedBetsCache.set(cleanId, { fetchedAt: now, bets });
  matchMatchedBetsCache.set(altId, { fetchedAt: now, bets });
  return bets;
}

/** Compute worst-case liability from preloaded pending bets for a specific market */
export async function computeMarketExposure(matchId, marketName, marketSpec, preloadedBets = null) {
  try {
    const allBets = Array.isArray(preloadedBets) ? preloadedBets : await loadMatchMatchedBets(matchId);
    if (!allBets || allBets.length === 0) return 0;

    const prefixLower = String(marketName || '').toLowerCase();
    const activeBets = allBets.filter((b) => String(b.runner || '').toLowerCase().startsWith(prefixLower));
    if (activeBets.length === 0) return 0;

    if (marketSpec.type === 'lastfigure') {
      const outcomes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
      const settleFn = (bet, outcome) => {
        const betDigit = parseInt(String(bet.runner).split('Digit ')[1] || '0', 10);
        return betDigit === outcome ? bet.stake * ((bet.odds || 8.85) - 1) : -bet.stake;
      };
      const { liability } = worstCaseLiability(activeBets, outcomes, settleFn);
      return liability;
    }

    if (marketSpec.type === 'evenodd') {
      const outcomes = ['odd', 'even'];
      const settleFn = (bet, outcome) => {
        const isBetOdd = bet.type === 'back';
        const userWon = (outcome === 'odd' && isBetOdd) || (outcome === 'even' && !isBetOdd);
        return userWon ? bet.stake * ((bet.odds || 1.98) - 1) : -bet.stake;
      };
      const { liability } = worstCaseLiability(activeBets, outcomes, settleFn);
      return liability;
    }

    // fancy2 / line
    const currentRuns = 50;
    const outcomes = Array.from({ length: 60 }, (_, i) => currentRuns + i);
    const settleFn = (bet, x) => {
      const line = Number(bet.odds || 0);
      const isYes = bet.type === 'back';
      const won = (isYes && x >= line) || (!isYes && x < line);
      return won ? bet.stake : -bet.stake;
    };
    const { liability } = worstCaseLiability(activeBets, outcomes, settleFn);
    return liability;
  } catch (err) {
    console.error(`[SuspensionEngine] Error computing exposure for ${marketName}:`, err.message);
    return 0;
  }
}

/**
 * Evaluate all markets for a given match.
 * Idempotent, safe, and logs status audits on change.
 */
export async function evaluateMatch(matchId, options = {}) {
  try {
    const cleanId = String(matchId);
    const altId = cleanId.startsWith('id') ? cleanId.replace(/^id/, '') : ('id' + cleanId);

    let match = options.match;
    if (!match) {
      match = await Match.findOne({
        $or: [
          { matchId: cleanId },
          { matchId: altId },
          { roanuzMatchKey: cleanId },
          { roanuzMatchKey: altId }
        ]
      }).lean();
    }
    if (!match) return;

    const now = options.now || Date.now();
    const isLive = match.status === 'live' ||
      match.inplay === true ||
      match.status === 'inplay' ||
      match.status === 'started' ||
      Boolean(match.score?.overs && match.score.overs !== '0' && match.score.overs !== '0.0' && match.score.overs !== 'Final');
    const effectiveMatchStatus = (match.status === 'completed' || match.status === 'resulted')
      ? 'completed'
      : (isLive ? 'live' : (match.status || 'upcoming'));

    // Track sequence and previous state
    let stateSeq = (matchStateSeqMap.get(matchId) || 0) + 1;
    if (options.stateSeq) stateSeq = options.stateSeq;
    matchStateSeqMap.set(matchId, stateSeq);

    const effState = resolveEffectiveBattingState(match);
    const legalBalls = effState.legalBalls;
    const runs = effState.runs;
    const wickets = effState.wickets;
    const innings = effState.curInnings;

    const curSt = {
      innings,
      runs,
      wickets,
      legalBalls,
      stateSeq,
      status: effectiveMatchStatus,
      lastBall: match.score?.lastBall ? { note: match.score.lastBall } : null,
    };
    const prevSt = matchPrevStateMap.get(matchId) || curSt;
    matchPrevStateMap.set(matchId, curSt);

    // Get match state machine store
    if (!matchSmStore.has(matchId)) matchSmStore.set(matchId, new Map());
    const smMap = matchSmStore.get(matchId);

    // If options.match or live state was just passed from pricing engine, consider feed fresh (0ms lag)
    const feedLastUpdateMs = options.match
      ? now
      : (match.score?.lastUpdated
        ? new Date(match.score.lastUpdated).getTime()
        : (match.lastUpdated ? new Date(match.lastUpdated).getTime() : now));

    const validatorOk = options.validatorOk !== undefined ? options.validatorOk : true;
    const isBallChaloo = effectiveMatchStatus === 'live' && Boolean(options.ballChaloo ?? match.ballChaloo);
    const preloadedMatchedBets = await loadMatchMatchedBets(matchId);

    const sections = [
      { key: 'fancyMarkets', type: 'fancy2' },
      { key: 'figureMarkets', type: 'figure' },
      { key: 'evenOddMarkets', type: 'evenodd' },
    ];

    let hasChanges = false;
    const auditRows = [];
    const updatedSections = {};

    for (const sec of sections) {
      const marketsList = match[sec.key] || [];
      const updatedList = [];

      // Universal Figure Rule: always 8.85 odds, never suspended while match is active
      if (sec.type === 'figure') {
        for (const m of marketsList) {
          const normalizedDigits = Array.from({ length: 10 }, (_, idx) => ({
            digit: idx,
            odds: 8.85,
            status: 'OPEN',
          }));
          const statusChanged = m.status !== 'OPEN' ||
            (Array.isArray(m.digits) && m.digits.some(d => d.status !== 'OPEN' || Number(d.odds) !== 8.85));
          if (statusChanged) hasChanges = true;
          updatedList.push({
            ...m,
            status: 'OPEN',
            reasons: [],
            topReason: null,
            manualHold: false,
            digits: normalizedDigits,
          });
        }
        updatedSections[sec.key] = updatedList;
        continue;
      }

      for (const m of marketsList) {
        const spec = parseMarketSpec(m, sec.type, curSt.innings || 1);
        const mKey = spec.name;

        let sm = smMap.get(mKey) || initSm();
        // Reset sticky awaiting flag if a previously-persisted market lacked innings metadata
        // or the market still has valid live quotes for the active innings
        if (sm.awaiting && spec.innings === curSt.innings && ballsToDecision(spec, curSt) > 0) {
          sm = { ...sm, awaiting: false };
        }

        // Check manual hold toggle
        const manualHolds = matchManualHoldMap.get(matchId) || new Set();
        const isManuallyHeld = manualHolds.has(mKey) || Boolean(m.manualHold);

        // Exposure calculation (from single preloaded bet snapshot per match)
        const liability = await computeMarketExposure(matchId, spec.name, spec, preloadedMatchedBets);
        const exposureRatio = spec.maxBet > 0 ? liability / spec.maxBet : 0;

        const quote = buildQuote(spec, m, stateSeq);
        const btd = ballsToDecision(spec, curSt);
        const runsAtOverEndKnown = btd === 0;

        const marketStats = options.statsMap?.get(spec.name) || null;

        const ctx = {
          now,
          matchStatus: match.status || 'upcoming',
          st: curSt,
          prevSt,
          feedLastUpdateMs,
          validatorOk,
          quote,
          stats: marketStats?.stats || null,
          pEarlyEnd: marketStats?.pEarlyEnd || 0,
          exposureRatio,
          manualHold: isManuallyHeld,
          ballChaloo: isBallChaloo,
          runsAtOverEndKnown,
        };

        const res = step(sm, spec, ctx, ENGINE_CONFIG);
        smMap.set(mKey, res.sm);

        const newStatus = res.status.toUpperCase(); // 'OPEN' or 'SUSPENDED'
        const oldStatus = m.status || 'SUSPENDED';
        const oldReasons = m.reasons || [];
        const newReasons = res.reasons;
        const topReason = res.reasons.length > 0 ? res.reasons[0] : null;

        const statusChanged = newStatus !== oldStatus;
        const reasonsChanged = JSON.stringify(oldReasons) !== JSON.stringify(newReasons);

        if (statusChanged || reasonsChanged) {
          hasChanges = true;
          auditRows.push({
            matchId,
            marketName: spec.name,
            marketType: spec.type,
            oldStatus,
            newStatus,
            oldReasons,
            newReasons,
            topReason,
            stateSeq,
            modelVersion: 'suspension-v1.0',
            ctxSummary: {
              now,
              matchStatus: match.status,
              legalBalls,
              wickets,
              runs,
              innings,
              feedStale: isStale(now, feedLastUpdateMs, ENGINE_CONFIG.staleMs),
              exposureRatio,
              pEarlyEnd: 0,
            },
          });
        }

        const updatedMarket = {
          ...m,
          status: newStatus,
          reasons: newReasons,
          topReason,
          statusSince: statusChanged ? new Date(now) : (m.statusSince || new Date(now)),
          manualHold: isManuallyHeld,
        };

        if (sec.type === 'figure' && Array.isArray(m.digits)) {
          updatedMarket.digits = m.digits.map(d => ({
            ...d,
            status: newStatus
          }));
        }

        updatedList.push(updatedMarket);
      }

      updatedSections[sec.key] = updatedList;
    }

    // Persist changes and audit rows when MongoDB is connected
    if (hasChanges) {
      if (Match.db?.readyState === 1) {
        await Match.updateOne(
          { $or: [{ matchId: cleanId }, { matchId: altId }, { roanuzMatchKey: cleanId }, { roanuzMatchKey: altId }] },
          {
            $set: {
              fancyMarkets: updatedSections.fancyMarkets,
              figureMarkets: updatedSections.figureMarkets,
              evenOddMarkets: updatedSections.evenOddMarkets,
            },
          }
        );

        if (auditRows.length > 0) {
          // Offload high-volume suspension audit logs to Supabase PostgreSQL instead of bloating MongoDB Atlas
          supabaseService.archiveSuspensionAudits(auditRows).catch(() => { });
        }
      }

      // Broadcast changes via Socket.IO
      const io = ioInstance;
      if (io) {
        const emitIds = [cleanId, altId];
        if (match.roanuzMatchKey && !emitIds.includes(match.roanuzMatchKey)) emitIds.push(match.roanuzMatchKey);
        for (const tid of emitIds) {
          io.emit('fancy_market_update', { matchId: tid, fancyMarkets: updatedSections.fancyMarkets });
          io.emit('figure_market_update', { matchId: tid, figureMarkets: updatedSections.figureMarkets });
          io.emit('even_odd_market_update', { matchId: tid, evenOddMarkets: updatedSections.evenOddMarkets });
          io.emit('suspension_status_update', {
            matchId: tid,
            fancyMarkets: updatedSections.fancyMarkets,
            figureMarkets: updatedSections.figureMarkets,
            evenOddMarkets: updatedSections.evenOddMarkets,
          });
        }
      }

      // Push SSE update to subscribed clients
      pushSSE(matchId, {
        matchId,
        timestamp: now,
        fancyMarkets: updatedSections.fancyMarkets,
        figureMarkets: updatedSections.figureMarkets,
        evenOddMarkets: updatedSections.evenOddMarkets,
      });
    }

    return updatedSections;
  } catch (err) {
    console.error(`[SuspensionEngine] Error evaluating match ${matchId}:`, err);
  }
}

/** Push Server-Sent Events (SSE) to connected clients */
export function pushSSE(matchId, payload) {
  const clients = sseClients.get(matchId);
  if (!clients || clients.size === 0) return;
  const dataStr = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(dataStr);
    } catch (e) {
      clients.delete(res);
    }
  }
}

/** SSE handler endpoint for HTTP router */
export function handleSSEStream(req, res) {
  const matchId = req.params.matchId;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  if (!sseClients.has(matchId)) {
    sseClients.set(matchId, new Set());
  }
  const clients = sseClients.get(matchId);
  clients.add(res);

  // Send initial ping
  res.write(`data: ${JSON.stringify({ type: 'connected', matchId })}\n\n`);

  req.on('close', () => {
    clients.delete(res);
    if (clients.size === 0) sseClients.delete(matchId);
  });
}

/** Trader manual hold toggle kill switch */
export async function setManualHold(matchId, marketName, isHeld) {
  if (!matchManualHoldMap.has(matchId)) {
    matchManualHoldMap.set(matchId, new Set());
  }
  const holds = matchManualHoldMap.get(matchId);
  if (isHeld) {
    holds.add(marketName);
  } else {
    holds.delete(marketName);
  }
  return evaluateMatch(matchId, { now: Date.now() });
}

/** Start the background evaluation timer (3s with overlap guard to avoid DB/event-loop saturation) */
export function init(io) {
  ioInstance = io;
  if (timerHandle) clearInterval(timerHandle);

  let isTickRunning = false;
  timerHandle = setInterval(async () => {
    if (isTickRunning) return;
    isTickRunning = true;
    try {
      if (Match.db?.readyState !== 1) return;
      const activeMatches = await Match.find({
        status: 'live',
      }).select('matchId status inplay').lean();

      const now = Date.now();
      for (const m of activeMatches) {
        await evaluateMatch(m.matchId, { now });
      }
    } catch (err) {
      // Non-fatal periodic tick error
    } finally {
      isTickRunning = false;
    }
  }, 3000);

  console.log('✅ SuspensionEngine initialized: evaluation on stateSeq changes + 3-second timer');
}

export function stop() {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
}

export default {
  init,
  stop,
  evaluateMatch,
  setManualHold,
  handleSSEStream,
  parseLegalBalls,
  parseRuns,
  parseMarketSpec,
  buildQuote,
};
