'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OddsSyncEngine, maxRunnerJump, isPriceConverged } = require('../services/oddsSyncEngine');

function makePayload(matchId, aBack, aLay, bBack, bLay, extra = {}) {
  return {
    matchId: String(matchId),
    matchIdNum: Number(matchId) || 0,
    marketStatus: 'OPEN',
    bookmakerMarketStatus: 'OPEN',
    ballChaloo: false,
    runners: [
      { name: 'Sydney Sixers', back: aBack, lay: aLay },
      { name: 'Brisbane Heat', back: bBack, lay: bLay },
    ],
    depthBackA: '10K',
    depthLayA: '10K',
    ...extra,
  };
}

test('OddsSyncEngine emits initial live tick immediately and buffers subsequent rapid ticks', async () => {
  const engine = new OddsSyncEngine({ delayMs: 80, shockJumpThreshold: 0.25, shockSettleMs: 120 });
  const emitted = [];
  const emit = (p) => emitted.push(p);

  try {
    // 1. Initial tick emits right away so UI is never blank
    const r0 = engine.schedule('m1', makePayload('m1', 1.76, 1.77, 2.28, 2.32), emit, { isLive: true });
    assert.equal(r0.mode, 'initial');
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].syncSeq, 1);

    // 2. Rapid intermediate ticks within delayMs coalesce to the final settled tick
    engine.schedule('m1', makePayload('m1', 1.79, 1.80, 2.24, 2.26), emit, { isLive: true });
    engine.schedule('m1', makePayload('m1', 1.81, 1.82, 2.22, 2.24), emit, { isLive: true });
    engine.schedule('m1', makePayload('m1', 1.82, 1.83, 2.20, 2.22), emit, { isLive: true });
    assert.equal(emitted.length, 1, 'Intermediate ticks must be buffered inside delayMs window');

    await new Promise((r) => setTimeout(r, 110));
    assert.equal(emitted.length, 2, 'Only the settled coalesced tick should emit after delayMs');
    assert.equal(emitted[1].runners[0].back, 1.82);
    assert.equal(emitted[1].runners[1].back, 2.20);
    assert.equal(emitted[1].syncSeq, 2);
  } finally {
    engine.clearMatch('m1');
  }
});

test('OddsSyncEngine detects 4/6/OUT price shock, suspends Bookmaker immediately, and reopens on convergence', async () => {
  const engine = new OddsSyncEngine({ delayMs: 80, shockJumpThreshold: 0.08, shockSettleMs: 300, convergeTolerance: 0.02 });
  const emitted = [];
  const emit = (p) => emitted.push(p);

  try {
    engine.schedule('m2', makePayload('m2', 1.75, 1.77, 2.28, 2.34), emit, { isLive: true });
    assert.equal(emitted.length, 1);

    // Sudden wicket whipsaw: 1.75 -> 1.98 (jump 0.23 >= 0.08)
    const shockRes = engine.schedule('m2', makePayload('m2', 1.98, 2.02, 1.98, 2.00), emit, { isLive: true });
    assert.equal(shockRes.mode, 'shock_hold');
    assert.equal(emitted.length, 2, 'Bookmaker suspension preview must emit immediately');
    assert.equal(emitted[1].bookmakerMarketStatus, 'SUSPENDED');
    assert.equal(emitted[1].shockHold, true);

    // Wild intermediate whipsaw stays buffered
    const bufRes = engine.schedule('m2', makePayload('m2', 1.89, 1.91, 2.08, 2.12), emit, { isLive: true });
    assert.equal(bufRes.mode, 'shock_buffering');
    assert.equal(emitted.length, 2);

    // Settled consecutive ticks converge at 1.82/1.83 vs 2.20/2.22 after hold window
    await new Promise((r) => setTimeout(r, 95));
    engine.schedule('m2', makePayload('m2', 1.83, 1.84, 2.18, 2.20), emit, { isLive: true });
    const convRes = engine.schedule('m2', makePayload('m2', 1.82, 1.83, 2.20, 2.22), emit, { isLive: true });
    assert.equal(convRes.mode, 'shock_converged');
    const last = emitted[emitted.length - 1];
    assert.equal(last.runners[0].back, 1.82);
    assert.equal(last.runners[1].back, 2.20);
    assert.equal(last.bookmakerMarketStatus, 'OPEN');
    assert.ok(last.syncSeq > emitted[1].syncSeq);
  } finally {
    engine.clearMatch('m2');
  }
});

test('OddsSyncEngine bypasses delay on BALL CHALOO/SUSPENDED and flushes cleanly on Roanuz ball event', () => {
  const engine = new OddsSyncEngine({ delayMs: 500, shockJumpThreshold: 0.25, shockSettleMs: 500 });
  const emitted = [];
  const emit = (p) => emitted.push(p);

  try {
    engine.schedule('m3', makePayload('m3', 1.82, 1.83, 2.20, 2.22), emit, { isLive: true });
    // Safety-critical suspension emits immediately (0ms)
    const susp = engine.schedule('m3', makePayload('m3', 1.82, 1.83, 2.20, 2.22, { ballChaloo: true, bookmakerMarketStatus: 'SUSPENDED' }), emit, { isLive: true, isBallChaloo: true });
    assert.equal(susp.mode, 'immediate');
    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].ballChaloo, true);

    // Next live tick buffers until Roanuz confirms delivery
    engine.schedule('m3', makePayload('m3', 1.86, 1.87, 2.14, 2.16), emit, { isLive: true });
    assert.equal(emitted.length, 2);

    const flushed = engine.notifyBallEvent('m3', 'WICKET');
    assert.ok(flushed, 'Roanuz ball event should flush buffered settled price immediately');
    assert.equal(emitted.length, 3);
    assert.equal(emitted[2].runners[0].back, 1.86);
  } finally {
    engine.clearMatch('m3');
  }
});

test('OddsSyncEngine helper functions measure jumps and convergence accurately', () => {
  const a = makePayload('m', 1.75, 1.77, 2.28, 2.34);
  const b = makePayload('m', 1.83, 1.84, 2.18, 2.20);
  const c = makePayload('m', 1.82, 1.83, 2.20, 2.22);

  assert.ok(Math.abs(maxRunnerJump(a, b) - 0.14) < 0.001);
  assert.equal(isPriceConverged(b, c, 0.02), true);
  assert.equal(isPriceConverged(a, b, 0.02), false);
});
