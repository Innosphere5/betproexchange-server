const crypto = require('crypto');
const mongoose = require('mongoose');
const AviatorRound = require('../models/AviatorRound');
const AviatorBet = require('../models/AviatorBet');
const { distributeCasinoPL } = require('./hierarchyService');
const { validateBetLimit, capProfitByLimit } = require('./limitService');
const {
  round2,
  debitPlayerWallet,
  creditPlayerWallet,
} = require('./cardGameEngine');

const ROOM_NAME = 'aviator';
const REST_PLAYER_TTL_MS = 45000;
const MAX_HISTORY_ITEMS = 30;
const MAX_LIVE_FEED_ITEMS = 40;
const GROWTH_RATE = 0.095; // e^(0.095 * tSec) matching frontend flight canvas curve
const MAX_CRASH_MULTIPLIER = 100.0;
const HOUSE_EDGE_MOD = 25n; // ~4% instant 1.00x crash probability, remaining 96% smooth Pareto curve

const TIMINGS = {
  BETTING_DURATION: 5.0,     // 5s countdown before takeoff
  CRASH_HOLD_DURATION: 3.0,  // 3s "Flew Away!" hold before next round
  TICK_INTERVAL_MS: 100,     // 100ms authoritative server flight ticks
  MIN_STAKE: 10,
  MIN_AUTO_MULT: 1.01,
  MAX_AUTO_MULT: 100.0,
};

let io = null;
let currentRound = null;
let phase = 'IDLE'; // IDLE | BETTING | FLYING | CRASHED
let phaseStartedAt = 0;
let phaseEndsAt = 0;
let flightStartedAt = 0;
let crashAtMs = 0;
let tickInterval = null;
let phaseTimeout = null;
let isStartingRound = false;
let isTickProcessing = false;
let isSettlingCrash = false;
let historyLoaded = false;
let roundSeqCounter = 0;

const activeSockets = new Map(); // socket.id -> userId | null
const activeUsers = new Map();   // username -> lastSeenMs
const slotLocks = new Set();     // `${roundId}:${userId}:${slotIndex}` mutex against rapid double-taps
const settlingBetIds = new Set(); // in-memory cashout mutex per betId
const queuedBets = new Map();    // `${normUser}:${slotIndex}` -> queued bet descriptor

let roundBets = []; // Active/settled bets for the current round
let history = [];   // Capped array of { roundId, displayId, crashPoint, seedHash, serverSeed, crashedAt }

function normalizeUserKey(userId) {
  return String(userId || '').trim().toLowerCase();
}

function maskDisplayName(userId) {
  const s = String(userId || 'player').trim();
  if (s.length <= 3) return `${s[0] || '*'}**`;
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

function calcMultiplierAtElapsedMs(elapsedMs) {
  const sec = Math.max(0, Number(elapsedMs) || 0) / 1000;
  const val = Math.floor(Math.exp(GROWTH_RATE * sec) * 100) / 100;
  return Math.max(1.0, val);
}

function elapsedMsForMultiplier(mult) {
  const safeMult = Math.max(1.0, Number(mult) || 1.0);
  if (safeMult <= 1.0) return 0;
  return Math.ceil((Math.log(safeMult) / GROWTH_RATE) * 1000);
}

/**
 * Derive deterministic crash multiplier from (roundId, serverSeed) using HMAC-SHA256.
 * Exported via verifyCrashPoint so any round can be independently audited once crashed.
 */
function deriveCrashPointFromSeed(roundId, serverSeed) {
  const hmac = crypto.createHmac('sha256', serverSeed).update(String(roundId)).digest('hex');
  const modCheck = BigInt('0x' + hmac.slice(0, 8)) % HOUSE_EDGE_MOD;
  if (modCheck === 0n) {
    return 1.0;
  }
  const h = Number(BigInt('0x' + hmac.slice(8, 21))); // 52 bits
  const e = 4503599627370496; // 2^52
  const raw = (0.99 * e) / (e - h);
  const floored = Math.floor(raw * 100) / 100;
  return Math.min(MAX_CRASH_MULTIPLIER, Math.max(1.01, floored));
}

function generateProvablyFairCrash(roundId) {
  const serverSeed = crypto.randomBytes(32).toString('hex');
  const seedHash = crypto
    .createHash('sha256')
    .update(`${roundId}:${serverSeed}`)
    .digest('hex');
  const crashPoint = deriveCrashPointFromSeed(roundId, serverSeed);
  return { serverSeed, seedHash, crashPoint };
}

function verifyCrashPoint(roundId, serverSeed) {
  const seedHash = crypto
    .createHash('sha256')
    .update(`${roundId}:${serverSeed}`)
    .digest('hex');
  const crashPoint = deriveCrashPointFromSeed(roundId, serverSeed);
  return { seedHash, crashPoint };
}

function clearTimers() {
  if (tickInterval) {
    clearInterval(tickInterval);
    tickInterval = null;
  }
  if (phaseTimeout) {
    clearTimeout(phaseTimeout);
    phaseTimeout = null;
  }
}

function pruneStaleRestPlayers(now = Date.now()) {
  for (const [uid, ts] of activeUsers.entries()) {
    if (now - ts > REST_PLAYER_TTL_MS) {
      activeUsers.delete(uid);
    }
  }
}

function getActivePlayerCount(now = Date.now()) {
  pruneStaleRestPlayers(now);
  const uniqueIds = new Set();
  for (const uid of activeUsers.keys()) {
    uniqueIds.add(`u:${normalizeUserKey(uid)}`);
  }
  for (const [sockId, uid] of activeSockets.entries()) {
    uniqueIds.add(uid ? `u:${normalizeUserKey(uid)}` : `s:${sockId}`);
  }
  const roomSize = io?.sockets?.adapter?.rooms?.get(ROOM_NAME)?.size || 0;
  return Math.max(uniqueIds.size, roomSize > 0 && uniqueIds.size === 0 ? roomSize : 0);
}

function hasActivePlayers(now = Date.now()) {
  return getActivePlayerCount(now) > 0;
}

function hasOpenCommitments() {
  const hasActive = roundBets.some((b) => b.status === 'ACTIVE');
  return hasActive || queuedBets.size > 0;
}

async function ensureHistoryLoaded() {
  if (historyLoaded) return;
  historyLoaded = true;
  if (mongoose.connection.readyState !== 1) return;
  try {
    const past = await AviatorRound.find({ status: 'CRASHED' })
      .sort({ startTime: -1 })
      .limit(MAX_HISTORY_ITEMS)
      .select('roundId crashPoint seedHash serverSeed crashedAt startTime')
      .lean();
    if (Array.isArray(past) && past.length > 0) {
      history = past.map((r) => ({
        roundId: r.roundId,
        crashPoint: r.crashPoint,
        seedHash: r.seedHash,
        serverSeed: r.serverSeed,
        crashedAt: r.crashedAt || r.startTime,
      }));
    }
  } catch (err) {
    console.warn('[AVIATOR] History preload warning:', err.message);
  }
}

function sanitizeLiveBetsForFeed() {
  return roundBets
    .filter((b) => b.status !== 'CANCELLED')
    .slice(-MAX_LIVE_FEED_ITEMS)
    .reverse()
    .map((b) => ({
      id: String(b._id),
      roundId: b.roundId,
      slotIndex: b.slotIndex,
      user: maskDisplayName(b.userId),
      amount: b.amount,
      cashedOut: b.status === 'CASHED_OUT',
      cashoutMult: b.cashoutMult || 0,
      payout: b.payout || 0,
      status: b.status,
    }));
}

function computeLiveMultiplier(now = Date.now()) {
  if (!currentRound || phase === 'IDLE') return 1.0;
  if (phase === 'BETTING') return 1.0;
  if (phase === 'CRASHED') return currentRound.crashPoint;
  const elapsed = Math.max(0, now - flightStartedAt);
  const raw = calcMultiplierAtElapsedMs(elapsed);
  if (raw >= currentRound.crashPoint && currentRound.crashPoint > 1.0) {
    return Number((currentRound.crashPoint - 0.01).toFixed(2));
  }
  return raw;
}

function sanitizeRoundForClient(now = Date.now()) {
  if (!currentRound || phase === 'IDLE') {
    return {
      roundId: null,
      status: 'IDLE',
      multiplier: 1.0,
      countdown: 0,
      maxCountdown: TIMINGS.BETTING_DURATION,
      crashPoint: null,
      seedHash: null,
      serverSeed: null,
      history: history.map((h) => h.crashPoint),
      detailedHistory: history,
      liveBets: [],
      playerCount: getActivePlayerCount(now),
      serverTimestamp: now,
      growthRate: GROWTH_RATE,
    };
  }

  const isCrashed = phase === 'CRASHED';
  const countdown = phase === 'BETTING'
    ? Math.max(0, Number(((phaseEndsAt - now) / 1000).toFixed(2)))
    : 0;

  return {
    roundId: currentRound.roundId,
    status: phase,
    multiplier: computeLiveMultiplier(now),
    countdown,
    maxCountdown: TIMINGS.BETTING_DURATION,
    flightStartedAt: phase === 'FLYING' ? flightStartedAt : null,
    elapsedMs: phase === 'FLYING' ? Math.max(0, now - flightStartedAt) : 0,
    crashPoint: isCrashed ? currentRound.crashPoint : null,
    seedHash: currentRound.seedHash,
    serverSeed: isCrashed ? currentRound.serverSeed : null,
    history: history.map((h) => h.crashPoint),
    detailedHistory: history,
    liveBets: sanitizeLiveBetsForFeed(),
    playerCount: getActivePlayerCount(now),
    serverTimestamp: now,
    growthRate: GROWTH_RATE,
  };
}

function broadcastState(targetSocket = null, now = Date.now()) {
  const payload = sanitizeRoundForClient(now);
  if (targetSocket) {
    targetSocket.emit('aviator_state', payload);
    return;
  }
  if (io) {
    io.to(ROOM_NAME).emit('aviator_state', payload);
  }
}

function emitUserEvent(userId, event, payload) {
  if (!io || !userId) return;
  const raw = String(userId).trim();
  const lower = raw.toLowerCase();
  io.to(`user:${raw}`).emit(event, payload);
  if (lower !== raw) {
    io.to(`user:${lower}`).emit(event, payload);
  }
}

function transitionToIdle() {
  clearTimers();
  isStartingRound = false;
  isTickProcessing = false;
  phase = 'IDLE';
  currentRound = null;
  phaseStartedAt = 0;
  phaseEndsAt = 0;
  flightStartedAt = 0;
  crashAtMs = 0;
  roundBets = [];
  slotLocks.clear();
  broadcastState();
}

/**
 * Core atomic cashout settlement for a single ACTIVE bet.
 * Guarded by `settlingBetIds` in-memory lock AND conditional DB transition `status: 'ACTIVE' -> 'CASHED_OUT'`.
 */
async function settleCashoutInternal(bet, mult, { isAuto = false } = {}) {
  if (!bet || bet.status !== 'ACTIVE') return null;
  const betIdStr = String(bet._id);
  if (settlingBetIds.has(betIdStr)) return null;
  settlingBetIds.add(betIdStr);

  try {
    const cleanMult = Math.max(1.01, Math.floor(Number(mult) * 100) / 100);
    const grossPayout = round2(bet.amount * cleanMult);
    const rawProfit = round2(grossPayout - bet.amount);

    const { netProfit, wasCapped } = await capProfitByLimit(bet.userId, 'casino', rawProfit);
    const finalProfit = round2(netProfit);
    const finalPayout = round2(bet.amount + finalProfit);
    const now = new Date();

    if (mongoose.connection.readyState === 1 && bet._id && !String(bet._id).startsWith('mem-')) {
      const updatedDoc = await AviatorBet.findOneAndUpdate(
        { _id: bet._id, status: 'ACTIVE' },
        {
          $set: {
            status: 'CASHED_OUT',
            cashoutMult: cleanMult,
            payout: finalPayout,
            netProfit: finalProfit,
            cashedOutAt: now,
          },
        },
        { returnDocument: 'after' }
      );
      if (!updatedDoc) {
        return null; // Already cashed out or settled concurrently
      }
    }

    // Mutate in-memory record immediately
    bet.status = 'CASHED_OUT';
    bet.cashoutMult = cleanMult;
    bet.payout = finalPayout;
    bet.netProfit = finalProfit;
    bet.cashedOutAt = now;

    if (currentRound) {
      currentRound.totalPayout = round2((currentRound.totalPayout || 0) + finalPayout);
    }

    const walletRes = await creditPlayerWallet(bet.userId, finalPayout, io);

    // Hierarchy share distribution (negative netHousePL = house loss paid to winner)
    if (finalProfit > 0) {
      distributeCasinoPL(
        bet.userId,
        -finalProfit,
        {
          matchName: `Aviator Round ${bet.roundId}`,
          selection: `Cashout @ ${cleanMult.toFixed(2)}x${isAuto ? ' (Auto)' : ''}`,
        },
        io
      ).catch(() => {});
    }

    const roomPayload = {
      id: betIdStr,
      roundId: bet.roundId,
      slotIndex: bet.slotIndex,
      user: maskDisplayName(bet.userId),
      amount: bet.amount,
      cashoutMult: cleanMult,
      payout: finalPayout,
    };
    if (io) {
      io.to(ROOM_NAME).emit('aviator_cashout', roomPayload);
    }

    const userPayload = {
      betId: betIdStr,
      userId: bet.userId,
      roundId: bet.roundId,
      slotIndex: bet.slotIndex,
      amount: bet.amount,
      cashoutMult: cleanMult,
      payout: finalPayout,
      netProfit: finalProfit,
      wasCapped: Boolean(wasCapped),
      isAuto,
      balance: walletRes?.effectiveBalance ?? null,
    };
    emitUserEvent(bet.userId, 'aviator_wallet_payout', userPayload);

    return {
      success: true,
      betId: betIdStr,
      roundId: bet.roundId,
      slotIndex: bet.slotIndex,
      cashoutMult: cleanMult,
      payout: finalPayout,
      netProfit: finalProfit,
      balance: walletRes?.effectiveBalance ?? null,
    };
  } finally {
    settlingBetIds.delete(betIdStr);
  }
}

/**
 * Sweeps active auto-cashout bets whose target multiplier has been crossed before crash.
 * Guarantees deterministic fair auto-cashouts even under timer jitter.
 */
async function sweepAutoCashouts(currentMult, crashPoint, isCrashSweep = false) {
  const candidates = roundBets.filter(
    (b) =>
      b.status === 'ACTIVE' &&
      b.autoCashout === true &&
      Number.isFinite(b.autoMult) &&
      b.autoMult >= TIMINGS.MIN_AUTO_MULT &&
      b.autoMult < crashPoint &&
      (isCrashSweep || currentMult >= b.autoMult)
  );

  for (const bet of candidates) {
    try {
      await settleCashoutInternal(bet, bet.autoMult, { isAuto: true });
    } catch (err) {
      console.warn(`[AVIATOR] Auto-cashout warning for ${bet.userId}:`, err.message);
    }
  }
}

async function handleCrash(now = Date.now()) {
  if (!currentRound || phase !== 'FLYING' || isSettlingCrash) return;
  isSettlingCrash = true;
  clearTimers();

  try {
    const round = currentRound;
    const cp = round.crashPoint;

    // 1. Settle any remaining auto-cashout bets strictly below crashPoint before crashing
    await sweepAutoCashouts(cp, cp, true);

    // 2. Transition authoritative phase to CRASHED
    phase = 'CRASHED';
    round.status = 'CRASHED';
    round.crashedAt = new Date(now);
    phaseStartedAt = now;
    phaseEndsAt = now + TIMINGS.CRASH_HOLD_DURATION * 1000;

    // 3. Collect all uncashed active bets as LOST
    const lostBets = [];
    for (const b of roundBets) {
      if (b.status === 'ACTIVE') {
        b.status = 'LOST';
        b.payout = 0;
        b.netProfit = -b.amount;
        lostBets.push(b);
      }
    }

    // 4. Prepend crash history
    const histEntry = {
      roundId: round.roundId,
      crashPoint: cp,
      seedHash: round.seedHash,
      serverSeed: round.serverSeed,
      crashedAt: round.crashedAt,
    };
    history = [histEntry, ...history.filter((h) => h.roundId !== round.roundId)].slice(
      0,
      MAX_HISTORY_ITEMS
    );

    // 5. Broadcast crash immediately (<1ms latency) BEFORE async DB/hierarchy writes
    if (io) {
      io.to(ROOM_NAME).emit('aviator_crash', {
        roundId: round.roundId,
        status: 'CRASHED',
        crashPoint: cp,
        multiplier: cp,
        seedHash: round.seedHash,
        serverSeed: round.serverSeed,
        history: history.map((h) => h.crashPoint),
        detailedHistory: history,
        liveBets: sanitizeLiveBetsForFeed(),
        playerCount: getActivePlayerCount(now),
        serverTimestamp: now,
      });
    }

    // Notify individual users who lost in-round bets
    const lostByUser = new Map();
    for (const lb of lostBets) {
      const k = lb.userId;
      if (!lostByUser.has(k)) lostByUser.set(k, []);
      lostByUser.get(k).push({
        betId: String(lb._id),
        roundId: round.roundId,
        slotIndex: lb.slotIndex,
        amount: lb.amount,
        crashPoint: cp,
      });
    }
    for (const [uid, items] of lostByUser.entries()) {
      emitUserEvent(uid, 'aviator_round_lost', {
        roundId: round.roundId,
        crashPoint: cp,
        bets: items,
      });
    }

    // 6. Persist batched LOST settlement + finalized round doc asynchronously
    if (mongoose.connection.readyState === 1) {
      if (lostBets.length > 0) {
        AviatorBet.updateMany(
          { roundId: round.roundId, status: 'ACTIVE' },
          { $set: { status: 'LOST', payout: 0 } }
        ).catch((err) => console.warn('[AVIATOR] Batch lost bet update warning:', err.message));
      }

      AviatorRound.findOneAndUpdate(
        { roundId: round.roundId },
        {
          $set: {
            status: 'CRASHED',
            crashPoint: cp,
            seedHash: round.seedHash,
            serverSeed: round.serverSeed,
            crashedAt: round.crashedAt,
            totalBets: roundBets.filter((b) => b.status !== 'CANCELLED').length,
            totalStaked: round.totalStaked || 0,
            totalPayout: round.totalPayout || 0,
          },
        },
        { upsert: true }
      ).catch(() => {});
    }

    // 7. Asynchronous hierarchy P/L distribution (+stake = house profit)
    for (const lb of lostBets) {
      distributeCasinoPL(
        lb.userId,
        lb.amount,
        {
          matchName: `Aviator Round ${round.roundId}`,
          selection: `Crash @ ${cp.toFixed(2)}x (Slot ${lb.slotIndex + 1})`,
        },
        io
      ).catch(() => {});
    }

    // 8. Schedule next BETTING round or IDLE sleep
    phaseTimeout = setTimeout(() => {
      if (hasActivePlayers() || queuedBets.size > 0) {
        startNewRound().catch((err) => {
          console.error('[AVIATOR] Next round error:', err.message);
          transitionToIdle();
        });
      } else {
        transitionToIdle();
      }
    }, TIMINGS.CRASH_HOLD_DURATION * 1000);
    if (phaseTimeout.unref) phaseTimeout.unref();
  } catch (err) {
    console.error('[AVIATOR] Crash handling error:', err.message);
  } finally {
    isSettlingCrash = false;
  }
}

async function beginFlight(now = Date.now()) {
  if (!currentRound || phase !== 'BETTING') return;
  clearTimers();

  const round = currentRound;
  phase = 'FLYING';
  round.status = 'FLYING';
  flightStartedAt = now;
  round.flightStartedAt = new Date(now);
  phaseStartedAt = now;
  crashAtMs = flightStartedAt + elapsedMsForMultiplier(round.crashPoint);
  phaseEndsAt = crashAtMs;

  if (mongoose.connection.readyState === 1) {
    AviatorRound.findOneAndUpdate(
      { roundId: round.roundId },
      { $set: { status: 'FLYING', flightStartedAt: round.flightStartedAt } }
    ).catch(() => {});
  }

  if (io) {
    io.to(ROOM_NAME).emit('aviator_takeoff', {
      roundId: round.roundId,
      status: 'FLYING',
      multiplier: 1.0,
      flightStartedAt,
      seedHash: round.seedHash,
      liveBets: sanitizeLiveBetsForFeed(),
      playerCount: getActivePlayerCount(now),
      serverTimestamp: now,
      growthRate: GROWTH_RATE,
    });
  }

  // Handle instant 1.00x crash immediately without waiting a full tick
  if (round.crashPoint <= 1.0 || now >= crashAtMs) {
    await handleCrash(now);
    return;
  }

  tickInterval = setInterval(async () => {
    if (isTickProcessing || !currentRound || phase !== 'FLYING') return;
    isTickProcessing = true;

    try {
      const tickNow = Date.now();
      if (tickNow >= crashAtMs) {
        await handleCrash(tickNow);
        return;
      }

      const currentMult = computeLiveMultiplier(tickNow);
      await sweepAutoCashouts(currentMult, currentRound.crashPoint, false);

      if (phase === 'FLYING' && io) {
        io.to(ROOM_NAME).emit('aviator_tick', {
          roundId: currentRound.roundId,
          status: 'FLYING',
          multiplier: currentMult,
          elapsedMs: tickNow - flightStartedAt,
          liveBets: sanitizeLiveBetsForFeed(),
          playerCount: getActivePlayerCount(tickNow),
          serverTimestamp: tickNow,
        });
      }
    } catch (err) {
      console.error('[AVIATOR] Flight tick error:', err.message);
    } finally {
      isTickProcessing = false;
    }
  }, TIMINGS.TICK_INTERVAL_MS);

  if (tickInterval.unref) tickInterval.unref();
}

async function promoteQueuedBetsForNewRound() {
  if (queuedBets.size === 0 || !currentRound || phase !== 'BETTING') return;
  const entries = Array.from(queuedBets.entries());
  queuedBets.clear();

  for (const [, q] of entries) {
    try {
      const placed = await placeBet(q.userId, {
        slotIndex: q.slotIndex,
        amount: q.amount,
        autoCashout: q.autoCashout,
        autoMult: q.autoMult,
      });
      emitUserEvent(q.userId, 'aviator_queue_result', {
        success: true,
        slotIndex: q.slotIndex,
        roundId: currentRound.roundId,
        bet: placed.bet,
        balance: placed.balance,
      });
    } catch (err) {
      emitUserEvent(q.userId, 'aviator_queue_result', {
        success: false,
        slotIndex: q.slotIndex,
        roundId: currentRound?.roundId || null,
        error: err.message || 'Queued bet could not be placed',
      });
    }
  }
}

async function startNewRound() {
  if (isStartingRound) {
    return sanitizeRoundForClient(Date.now());
  }
  if (!hasActivePlayers() && queuedBets.size === 0) {
    transitionToIdle();
    return null;
  }

  isStartingRound = true;
  clearTimers();

  try {
    await ensureHistoryLoaded();

    if (!hasActivePlayers() && queuedBets.size === 0) {
      transitionToIdle();
      return null;
    }

    roundSeqCounter += 1;
    const now = Date.now();
    const hexTag = crypto.randomBytes(4).toString('hex').toUpperCase();
    const roundId = `AVI-${now}-${roundSeqCounter}-${hexTag}`;
    const fair = generateProvablyFairCrash(roundId);

    currentRound = {
      roundId,
      status: 'BETTING',
      crashPoint: fair.crashPoint,
      seedHash: fair.seedHash,
      serverSeed: fair.serverSeed,
      startTime: new Date(now),
      flightStartedAt: null,
      crashedAt: null,
      totalBets: 0,
      totalStaked: 0,
      totalPayout: 0,
    };

    phase = 'BETTING';
    phaseStartedAt = now;
    phaseEndsAt = now + TIMINGS.BETTING_DURATION * 1000;
    flightStartedAt = 0;
    crashAtMs = 0;
    roundBets = [];
    slotLocks.clear();

    if (mongoose.connection.readyState === 1) {
      AviatorRound.create({
        roundId,
        status: 'BETTING',
        crashPoint: fair.crashPoint,
        seedHash: fair.seedHash,
        serverSeed: fair.serverSeed,
        startTime: currentRound.startTime,
      }).catch(() => {});
    }

    const payload = sanitizeRoundForClient(now);
    if (io) {
      io.to(ROOM_NAME).emit('aviator_round_start', payload);
    }

    // Promote any bets queued while previous round was flying/crashed
    await promoteQueuedBetsForNewRound();

    broadcastState(null, Date.now());

    // Emit periodic 200ms countdown updates during BETTING until takeoff
    tickInterval = setInterval(async () => {
      if (isTickProcessing || !currentRound || phase !== 'BETTING') return;
      isTickProcessing = true;
      try {
        const tickNow = Date.now();
        if (tickNow >= phaseEndsAt) {
          await beginFlight(tickNow);
        } else {
          broadcastState(null, tickNow);
        }
      } catch (err) {
        console.error('[AVIATOR] Betting countdown error:', err.message);
      } finally {
        isTickProcessing = false;
      }
    }, 200);

    if (tickInterval.unref) tickInterval.unref();
    return sanitizeRoundForClient(Date.now());
  } finally {
    isStartingRound = false;
  }
}

function initAviatorManager(socketIo) {
  io = socketIo;
  clearTimers();
  isStartingRound = false;
  isTickProcessing = false;
  isSettlingCrash = false;
  phase = 'IDLE';
  currentRound = null;
  phaseStartedAt = 0;
  phaseEndsAt = 0;
  flightStartedAt = 0;
  crashAtMs = 0;
  roundBets = [];
  slotLocks.clear();
  queuedBets.clear();
  console.log('[AVIATOR] Ready-to-Start provably fair crash engine initialized (IDLE, 0 background CPU).');
}

async function playerReady({ socket = null, userId = null } = {}) {
  const normUser = userId ? String(userId).trim() : null;
  if (socket) {
    socket.join(ROOM_NAME);
    const existingUid = activeSockets.get(socket.id) || normUser;
    activeSockets.set(socket.id, existingUid || null);
    if (normUser) socket.aviatorUserId = normUser;
  }
  if (normUser) {
    activeUsers.set(normUser, Date.now());
  }

  if (phase === 'IDLE' || !currentRound) {
    await startNewRound();
  } else {
    broadcastState(socket);
  }

  return sanitizeRoundForClient(Date.now());
}

function playerLeave({ socket = null, userId = null } = {}) {
  const effectiveUserId = userId || socket?.aviatorUserId;
  if (socket) {
    socket.leave(ROOM_NAME);
    activeSockets.delete(socket.id);
    socket.aviatorUserId = null;
  }
  if (effectiveUserId) {
    activeUsers.delete(String(effectiveUserId).trim());
    // Clear any un-debited queued bets when player explicitly exits table
    const normKey = normalizeUserKey(effectiveUserId);
    queuedBets.delete(`${normKey}:0`);
    queuedBets.delete(`${normKey}:1`);
  }

  if (!hasActivePlayers() && !hasOpenCommitments()) {
    transitionToIdle();
  }

  return sanitizeRoundForClient(Date.now());
}

function handleSocketDisconnect(socket) {
  if (!socket) return;
  const uid = activeSockets.get(socket.id) || socket.aviatorUserId;
  activeSockets.delete(socket.id);
  if (uid) {
    const targetNorm = normalizeUserKey(uid);
    const stillSocketed = Array.from(activeSockets.values()).some(
      (id) => id && normalizeUserKey(id) === targetNorm
    );
    if (!stillSocketed) {
      activeUsers.delete(String(uid).trim());
    }
  }
  if (!hasActivePlayers() && !hasOpenCommitments()) {
    transitionToIdle();
  }
}

function getCurrentState(now = Date.now(), { viewerUserId = null } = {}) {
  if (viewerUserId && activeUsers.has(String(viewerUserId))) {
    activeUsers.set(String(viewerUserId), now);
  }
  return sanitizeRoundForClient(now);
}

/**
 * Place an instant bet during BETTING phase for slot 0 or slot 1.
 */
async function placeBet(userId, { slotIndex = 0, amount, autoCashout = false, autoMult = null } = {}) {
  if (!userId) {
    throw new Error('Authentication required');
  }
  const slot = Number(slotIndex);
  if (slot !== 0 && slot !== 1) {
    throw new Error('Invalid bet slotIndex (must be 0 or 1)');
  }
  if (!currentRound || phase === 'IDLE') {
    throw new Error('Click Ready to Start before placing bets');
  }
  if (phase !== 'BETTING' || currentRound.status !== 'BETTING') {
    throw new Error('Betting window closed for current flight — queue for next round');
  }

  const stake = Math.round(parseFloat(amount) * 100) / 100;
  if (!stake || isNaN(stake) || stake < TIMINGS.MIN_STAKE) {
    throw new Error(`Minimum bet is ₹${TIMINGS.MIN_STAKE}`);
  }

  const useAuto = Boolean(autoCashout);
  let cleanAutoMult = null;
  if (useAuto) {
    cleanAutoMult = Math.floor((parseFloat(autoMult) || 0) * 100) / 100;
    if (
      !Number.isFinite(cleanAutoMult) ||
      cleanAutoMult < TIMINGS.MIN_AUTO_MULT ||
      cleanAutoMult > TIMINGS.MAX_AUTO_MULT
    ) {
      throw new Error(
        `Auto cashout multiplier must be between ${TIMINGS.MIN_AUTO_MULT.toFixed(2)}x and ${TIMINGS.MAX_AUTO_MULT.toFixed(2)}x`
      );
    }
  }

  const roundId = currentRound.roundId;
  const normUser = normalizeUserKey(userId);
  const lockKey = `${roundId}:${normUser}:${slot}`;
  if (slotLocks.has(lockKey)) {
    throw new Error('Bet request already processing for this slot');
  }
  slotLocks.add(lockKey);

  try {
    // Re-check phase in case await tick crossed BETTING -> FLYING
    if (!currentRound || phase !== 'BETTING' || currentRound.roundId !== roundId) {
      throw new Error('Betting window closed for current flight');
    }

    const alreadyActive = roundBets.some(
      (b) =>
        b.roundId === roundId &&
        normalizeUserKey(b.userId) === normUser &&
        b.slotIndex === slot &&
        b.status !== 'CANCELLED'
    );
    if (alreadyActive) {
      throw new Error(`You already have an active bet in Bet ${slot + 1}`);
    }

    if (mongoose.connection.readyState === 1) {
      const existingDbBet = await AviatorBet.exists({
        userId,
        roundId,
        slotIndex: slot,
        status: { $in: ['ACTIVE', 'CASHED_OUT', 'LOST'] },
      });
      if (existingDbBet) {
        throw new Error(`You already have an active bet in Bet ${slot + 1}`);
      }
    }

    activeUsers.set(String(userId), Date.now());

    // Enforce admin-configured max bet size & active betting privileges (reusing 'casino' limits)
    await validateBetLimit(userId, 'casino', stake, stake);

    // Re-check phase after async limit validation before touching wallet
    if (!currentRound || phase !== 'BETTING' || currentRound.roundId !== roundId) {
      throw new Error('Betting window closed before bet confirmation');
    }

    // Atomic debit
    const walletRes = await debitPlayerWallet(userId, stake, io);

    let betDoc;
    if (mongoose.connection.readyState === 1) {
      betDoc = await AviatorBet.create({
        userId,
        roundId,
        slotIndex: slot,
        amount: stake,
        autoCashout: useAuto,
        autoMult: cleanAutoMult,
        status: 'ACTIVE',
      });
    } else {
      betDoc = {
        _id: `mem-${roundId}-${normUser}-${slot}-${Date.now()}`,
        userId,
        roundId,
        slotIndex: slot,
        amount: stake,
        autoCashout: useAuto,
        autoMult: cleanAutoMult,
        status: 'ACTIVE',
        payout: 0,
        netProfit: 0,
        createdAt: new Date(),
      };
    }

    const memRecord = {
      _id: betDoc._id,
      userId,
      roundId,
      slotIndex: slot,
      amount: stake,
      autoCashout: useAuto,
      autoMult: cleanAutoMult,
      status: 'ACTIVE',
      cashoutMult: null,
      payout: 0,
      netProfit: 0,
      createdAt: betDoc.createdAt,
    };
    roundBets.push(memRecord);
    currentRound.totalStaked = round2((currentRound.totalStaked || 0) + stake);

    if (io) {
      io.to(ROOM_NAME).emit('aviator_bet_placed', {
        id: String(betDoc._id),
        roundId,
        slotIndex: slot,
        user: maskDisplayName(userId),
        amount: stake,
        liveBets: sanitizeLiveBetsForFeed(),
      });
    }

    return {
      success: true,
      balance: walletRes.effectiveBalance,
      bet: {
        id: String(betDoc._id),
        roundId,
        slotIndex: slot,
        amount: stake,
        autoCashout: useAuto,
        autoMult: cleanAutoMult,
        status: 'ACTIVE',
      },
    };
  } finally {
    slotLocks.delete(lockKey);
  }
}

/**
 * Cancel an active bet BEFORE takeoff (refunds stake atomically).
 */
async function cancelBet(userId, { slotIndex = 0 } = {}) {
  const slot = Number(slotIndex);
  if (slot !== 0 && slot !== 1) {
    throw new Error('Invalid slotIndex');
  }
  if (!currentRound || phase !== 'BETTING') {
    throw new Error('Bets can only be cancelled before takeoff');
  }

  const roundId = currentRound.roundId;
  const normUser = normalizeUserKey(userId);
  const lockKey = `${roundId}:${normUser}:${slot}`;
  if (slotLocks.has(lockKey)) {
    throw new Error('Action already in progress for this slot');
  }
  slotLocks.add(lockKey);

  try {
    if (!currentRound || phase !== 'BETTING' || currentRound.roundId !== roundId) {
      throw new Error('Plane already took off — cannot cancel bet');
    }

    const betIdx = roundBets.findIndex(
      (b) =>
        b.roundId === roundId &&
        normalizeUserKey(b.userId) === normUser &&
        b.slotIndex === slot &&
        b.status === 'ACTIVE'
    );
    if (betIdx === -1) {
      throw new Error('No active bet found to cancel in this slot');
    }

    const targetBet = roundBets[betIdx];

    if (mongoose.connection.readyState === 1 && targetBet._id && !String(targetBet._id).startsWith('mem-')) {
      const updated = await AviatorBet.findOneAndUpdate(
        { _id: targetBet._id, roundId, status: 'ACTIVE' },
        { $set: { status: 'CANCELLED' } },
        { returnDocument: 'after' }
      );
      if (!updated) {
        throw new Error('Bet already settled or cancelled');
      }
    }

    targetBet.status = 'CANCELLED';
    roundBets.splice(betIdx, 1);
    currentRound.totalStaked = round2(Math.max(0, (currentRound.totalStaked || 0) - targetBet.amount));

    const walletRes = await creditPlayerWallet(userId, targetBet.amount, io);

    if (io) {
      io.to(ROOM_NAME).emit('aviator_bet_cancelled', {
        id: String(targetBet._id),
        roundId,
        slotIndex: slot,
        liveBets: sanitizeLiveBetsForFeed(),
      });
    }

    return {
      success: true,
      slotIndex: slot,
      refundedAmount: targetBet.amount,
      balance: walletRes?.effectiveBalance ?? null,
    };
  } finally {
    slotLocks.delete(lockKey);
  }
}

/**
 * Authoritative manual cashout during active FLYING phase strictly before crashAtMs.
 */
async function cashoutBet(userId, { slotIndex = 0 } = {}) {
  const slot = Number(slotIndex);
  if (slot !== 0 && slot !== 1) {
    throw new Error('Invalid slotIndex');
  }
  if (!currentRound || phase !== 'FLYING') {
    throw new Error(phase === 'CRASHED' ? 'Plane already flew away' : 'No flight in progress');
  }

  const now = Date.now();
  if (now >= crashAtMs || currentRound.crashPoint <= 1.0) {
    throw new Error('Plane already flew away');
  }

  const normUser = normalizeUserKey(userId);
  const activeBet = roundBets.find(
    (b) =>
      b.roundId === currentRound.roundId &&
      normalizeUserKey(b.userId) === normUser &&
      b.slotIndex === slot &&
      b.status === 'ACTIVE'
  );
  if (!activeBet) {
    throw new Error('No active bet found in this slot');
  }

  // Server computes exact multiplier from authoritative clock (ignores any client-supplied value)
  const serverMult = calcMultiplierAtElapsedMs(now - flightStartedAt);
  if (serverMult >= currentRound.crashPoint) {
    throw new Error('Plane already flew away');
  }

  const settled = await settleCashoutInternal(activeBet, Math.max(1.01, serverMult), { isAuto: false });
  if (!settled) {
    throw new Error('Bet already cashed out or settled');
  }
  return settled;
}

/**
 * Queue a bet for the upcoming round while FLYING or CRASHED (no wallet debit until round start).
 */
function queueNextRoundBet(userId, { slotIndex = 0, amount, autoCashout = false, autoMult = null } = {}) {
  const slot = Number(slotIndex);
  if (slot !== 0 && slot !== 1) {
    throw new Error('Invalid slotIndex');
  }
  if (phase === 'IDLE') {
    throw new Error('Click Ready to Start before queuing bets');
  }
  const stake = Math.round(parseFloat(amount) * 100) / 100;
  if (!stake || isNaN(stake) || stake < TIMINGS.MIN_STAKE) {
    throw new Error(`Minimum bet is ₹${TIMINGS.MIN_STAKE}`);
  }

  const useAuto = Boolean(autoCashout);
  let cleanAutoMult = null;
  if (useAuto) {
    cleanAutoMult = Math.floor((parseFloat(autoMult) || 0) * 100) / 100;
    if (!Number.isFinite(cleanAutoMult) || cleanAutoMult < TIMINGS.MIN_AUTO_MULT || cleanAutoMult > TIMINGS.MAX_AUTO_MULT) {
      throw new Error(`Auto cashout multiplier must be between ${TIMINGS.MIN_AUTO_MULT.toFixed(2)}x and ${TIMINGS.MAX_AUTO_MULT.toFixed(2)}x`);
    }
  }

  const qKey = `${normalizeUserKey(userId)}:${slot}`;
  const record = {
    userId: String(userId).trim(),
    slotIndex: slot,
    amount: stake,
    autoCashout: useAuto,
    autoMult: cleanAutoMult,
    createdAt: Date.now(),
  };
  queuedBets.set(qKey, record);
  activeUsers.set(String(userId), Date.now());

  return { success: true, queued: record };
}

function cancelQueuedBet(userId, { slotIndex = 0 } = {}) {
  const slot = Number(slotIndex);
  if (slot !== 0 && slot !== 1) {
    throw new Error('Invalid slotIndex');
  }
  const qKey = `${normalizeUserKey(userId)}:${slot}`;
  const existed = queuedBets.delete(qKey);
  return { success: true, removed: existed, slotIndex: slot };
}

async function getUserSnapshot(userId) {
  const normUser = normalizeUserKey(userId);
  const currentActive = roundBets
    .filter(
      (b) =>
        currentRound &&
        b.roundId === currentRound.roundId &&
        normalizeUserKey(b.userId) === normUser &&
        b.status !== 'CANCELLED'
    )
    .map((b) => ({
      id: String(b._id),
      roundId: b.roundId,
      slotIndex: b.slotIndex,
      amount: b.amount,
      autoCashout: b.autoCashout,
      autoMult: b.autoMult,
      status: b.status,
      cashoutMult: b.cashoutMult,
      payout: b.payout,
      netProfit: b.netProfit,
    }));

  const currentQueued = [];
  for (const idx of [0, 1]) {
    const q = queuedBets.get(`${normUser}:${idx}`);
    if (q) currentQueued.push(q);
  }

  let recentBets = [];
  if (mongoose.connection.readyState === 1) {
    const dbSettled = await AviatorBet.find({
      userId,
      status: { $in: ['CASHED_OUT', 'LOST'] },
    })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();
    recentBets = dbSettled.map((b) => ({
      id: String(b._id),
      roundId: b.roundId,
      slotIndex: b.slotIndex,
      amount: b.amount,
      status: b.status === 'CASHED_OUT' ? 'WON' : 'LOST',
      cashoutMult: b.cashoutMult,
      payout: b.payout,
      crashMult: b.cashoutMult || null,
      createdAt: b.createdAt,
    }));
  } else {
    recentBets = roundBets
      .filter((b) => normalizeUserKey(b.userId) === normUser && (b.status === 'CASHED_OUT' || b.status === 'LOST'))
      .reverse()
      .map((b) => ({
        id: String(b._id),
        roundId: b.roundId,
        slotIndex: b.slotIndex,
        amount: b.amount,
        status: b.status === 'CASHED_OUT' ? 'WON' : 'LOST',
        cashoutMult: b.cashoutMult,
        payout: b.payout,
        crashMult: currentRound?.crashPoint || null,
        createdAt: b.createdAt,
      }));
  }

  return {
    activeBets: currentActive,
    queuedBets: currentQueued,
    recentBets,
  };
}

function getCurrentRound() {
  return currentRound;
}

function getHistory() {
  return history;
}

function _resetForTest() {
  clearTimers();
  activeSockets.clear();
  activeUsers.clear();
  slotLocks.clear();
  settlingBetIds.clear();
  queuedBets.clear();
  currentRound = null;
  phase = 'IDLE';
  phaseStartedAt = 0;
  phaseEndsAt = 0;
  flightStartedAt = 0;
  crashAtMs = 0;
  roundBets = [];
  history = [];
  historyLoaded = false;
  isStartingRound = false;
  isTickProcessing = false;
  isSettlingCrash = false;
  roundSeqCounter = 0;
  io = null;
}

module.exports = {
  TIMINGS,
  GROWTH_RATE,
  calcMultiplierAtElapsedMs,
  elapsedMsForMultiplier,
  generateProvablyFairCrash,
  verifyCrashPoint,
  initAviatorManager,
  playerReady,
  playerLeave,
  handleSocketDisconnect,
  getCurrentState,
  getCurrentRound,
  getHistory,
  placeBet,
  cancelBet,
  cashoutBet,
  queueNextRoundBet,
  cancelQueuedBet,
  getUserSnapshot,
  // Export internal helpers cleanly for unit test verification
  _settleCashoutInternal: settleCashoutInternal,
  _handleCrash: handleCrash,
  _beginFlight: beginFlight,
  _sweepAutoCashouts: sweepAutoCashouts,
  _resetForTest,
};
