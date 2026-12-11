const test = require('node:test');
const assert = require('node:assert/strict');
const User = require('../models/User');
const hierarchyHelper = require('../services/hierarchyHelper');
const { invalidateLimitCache } = require('../services/limitService');
const aviatorManager = require('../services/aviatorManager');

function createMockIo() {
  const emitted = [];
  const makeEmitter = (room) => ({
    emit: (event, payload) => emitted.push({ room, event, payload }),
  });
  return {
    emitted,
    sockets: { adapter: { rooms: new Map() } },
    to: (room) => makeEmitter(room),
    emit: (event, payload) => emitted.push({ room: 'GLOBAL', event, payload }),
  };
}

function createMockSocket(id = 'av-sock-1') {
  const rooms = new Set();
  const events = [];
  return {
    id,
    rooms,
    events,
    join: (r) => rooms.add(r),
    leave: (r) => rooms.delete(r),
    emit: (event, payload) => events.push({ event, payload }),
  };
}

test('Aviator provably fair RNG and flight curve math are deterministic and verifiable', () => {
  const roundId = 'AVI-TEST-1000';
  const fair = aviatorManager.generateProvablyFairCrash(roundId);
  assert.ok(fair.crashPoint >= 1.0 && fair.crashPoint <= 100.0);
  assert.equal(fair.seedHash.length, 64);
  assert.equal(fair.serverSeed.length, 64);

  const verified = aviatorManager.verifyCrashPoint(roundId, fair.serverSeed);
  assert.equal(verified.seedHash, fair.seedHash);
  assert.equal(verified.crashPoint, fair.crashPoint);

  // Physics growth curve check: at t = 0 -> 1.00x; at elapsedMsForMultiplier(2.0) -> >= 2.00x
  assert.equal(aviatorManager.calcMultiplierAtElapsedMs(0), 1.0);
  const ms2x = aviatorManager.elapsedMsForMultiplier(2.0);
  assert.ok(aviatorManager.calcMultiplierAtElapsedMs(ms2x) >= 2.0);
});

test('Aviator manager enforces 0-CPU IDLE lifecycle, redacts crashPoint/serverSeed while active, and room-scopes emissions', async () => {
  aviatorManager._resetForTest();
  const mockIo = createMockIo();
  aviatorManager.initAviatorManager(mockIo);

  const idleState = aviatorManager.getCurrentState();
  assert.equal(idleState.status, 'IDLE');
  assert.equal(idleState.roundId, null);
  assert.equal(mockIo.emitted.length, 0);

  const sock = createMockSocket('av-sock-idle');
  const [s1, s2] = await Promise.all([
    aviatorManager.playerReady({ socket: sock, userId: 'pilot1' }),
    aviatorManager.playerReady({ userId: 'pilot1' }),
  ]);

  assert.equal(s1.status, 'BETTING');
  assert.equal(s1.roundId, s2.roundId);
  assert.ok(s1.seedHash);
  assert.equal(s1.crashPoint, null, 'crashPoint MUST be hidden until CRASHED');
  assert.equal(s1.serverSeed, null, 'serverSeed MUST be hidden until CRASHED');
  assert.ok(mockIo.emitted.every((e) => e.room === 'aviator'), 'Emissions must stay room-scoped');

  const left = aviatorManager.playerLeave({ socket: sock, userId: 'pilot1' });
  assert.equal(left.status, 'IDLE');
  aviatorManager._resetForTest();
});

test('Aviator dual-slot betting, atomic cancel, cashout double-spend guard, auto-cashout sweep, and queueing', async () => {
  aviatorManager._resetForTest();
  const mockIo = createMockIo();
  aviatorManager.initAviatorManager(mockIo);

  // Stub User wallet & limits atomically in-memory without touching live MongoDB
  const wallets = new Map([
    ['alice', { _id: 'u1', username: 'alice', role: 'user', status: 'active', bettingAllowed: true, walletBalance: 5000, credit: 0, maxBetSizes: { casino: 50000 }, profitLimits: { isEnabled: true, casino: 500000, maxProfit: 1000000 } }],
  ]);

  const origFindOne = User.findOne;
  const origFindOneAndUpdate = User.findOneAndUpdate;
  const origFindUserByKey = hierarchyHelper.findUserByKey;
  const origGetAncestorChain = hierarchyHelper.getAncestorChain;

  hierarchyHelper.findUserByKey = async (k) => wallets.get(String(k).toLowerCase()) || null;
  hierarchyHelper.getAncestorChain = async () => [];
  invalidateLimitCache('alice');

  User.findOne = (query) => {
    const u = wallets.get(query?.username) || null;
    return {
      select: () => ({
        lean: async () => (u ? { ...u } : null),
      }),
      lean: async () => (u ? { ...u } : null),
    };
  };
  User.findOneAndUpdate = async (filter, update) => {
    const u = wallets.get(filter?.username);
    if (!u) return null;
    const delta = update?.$inc?.walletBalance || 0;
    const minReq = filter?.walletBalance?.$gte;
    if (minReq !== undefined && u.walletBalance < minReq) return null;
    u.walletBalance = Math.round((u.walletBalance + delta) * 100) / 100;
    return { ...u };
  };

  try {
    const sock = createMockSocket('av-sock-alice');
    await aviatorManager.playerReady({ socket: sock, userId: 'alice' });

    // Force a generous crashPoint for deterministic test timing (>= 3.50x)
    const round = aviatorManager.getCurrentRound();
    round.crashPoint = 3.5;

    // Place dual bets: Slot 0 manual, Slot 1 auto-cashout @ 2.00x
    const bet0 = await aviatorManager.placeBet('alice', { slotIndex: 0, amount: 500 });
    assert.equal(bet0.success, true);
    assert.equal(wallets.get('alice').walletBalance, 4500);

    // Duplicate bet in same slot must reject
    await assert.rejects(() => aviatorManager.placeBet('alice', { slotIndex: 0, amount: 200 }), /already have an active bet/);

    // Cancel slot 0 -> refund full 500
    const cancelRes = await aviatorManager.cancelBet('alice', { slotIndex: 0 });
    assert.equal(cancelRes.success, true);
    assert.equal(wallets.get('alice').walletBalance, 5000);

    // Re-bet slot 0 (1000) and slot 1 (1000 with autoCashout @ 2.00x)
    await aviatorManager.placeBet('alice', { slotIndex: 0, amount: 1000 });
    await aviatorManager.placeBet('alice', { slotIndex: 1, amount: 1000, autoCashout: true, autoMult: 2.0 });
    assert.equal(wallets.get('alice').walletBalance, 3000);

    // Transition into FLYING starting 4s ago (~e^(0.095*4) = 1.46x)
    const flightStart = Date.now() - 4000;
    await aviatorManager._beginFlight(flightStart);

    // Cancelling after takeoff must reject
    await assert.rejects(() => aviatorManager.cancelBet('alice', { slotIndex: 0 }), /before takeoff/);

    // Authoritative manual cashout on Slot 0 -> settles cleanly, ignores duplicate call
    const cash0 = await aviatorManager.cashoutBet('alice', { slotIndex: 0 });
    assert.equal(cash0.success, true);
    assert.ok(cash0.cashoutMult >= 1.4 && cash0.cashoutMult < 3.5);
    await assert.rejects(() => aviatorManager.cashoutBet('alice', { slotIndex: 0 }), /No active bet/);

    // Auto-cashout sweep before crash settles Slot 1 at exact 2.00x (= Rs 2,000 payout)
    const balBeforeCrash = wallets.get('alice').walletBalance;
    await aviatorManager._handleCrash(Date.now());
    assert.equal(wallets.get('alice').walletBalance, balBeforeCrash + 2000);

    // Crashed state exposes crashPoint & serverSeed for verification
    const crashedState = aviatorManager.getCurrentState();
    assert.equal(crashedState.status, 'CRASHED');
    assert.equal(crashedState.crashPoint, 3.5);
    assert.ok(crashedState.serverSeed);

    // Queue next round bet during CRASHED phase and verify cancel-queue
    const qRes = aviatorManager.queueNextRoundBet('alice', { slotIndex: 0, amount: 250, autoCashout: true, autoMult: 1.5 });
    assert.equal(qRes.success, true);
    const snap = await aviatorManager.getUserSnapshot('alice');
    assert.equal(snap.queuedBets.length, 1);
    aviatorManager.cancelQueuedBet('alice', { slotIndex: 0 });

    aviatorManager._resetForTest();
  } finally {
    User.findOne = origFindOne;
    User.findOneAndUpdate = origFindOneAndUpdate;
    hierarchyHelper.findUserByKey = origFindUserByKey;
    hierarchyHelper.getAncestorChain = origGetAncestorChain;
    invalidateLimitCache('alice');
    aviatorManager._resetForTest();
  }
});
