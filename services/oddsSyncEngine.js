'use strict';

/**
 * OddsSyncEngine
 *
 * Synchronizes faster OddsPapi.io exchange ticks (~1s ahead of bpexch.live) with
 * slower Roanuz v5 live score updates (~1s behind bpexch.live) and eliminates
 * transient 0.02–0.30 whipsaw fluctuations during 4, 6, and Wicket/OUT events.
 *
 * Architecture:
 *  1. Safety-first suspension bypass (0ms):
 *     BALL CHALOO / SUSPENDED events emit immediately so users never bet into stale rates.
 *  2. Configurable delay & coalescing buffer (default ODDS_SYNC_DELAY_MS = 1000ms):
 *     Holds live price updates inside a short window and collapses rapid intermediate
 *     whipsaw ticks so the UI receives the settled rate simultaneously with bpexch.live.
 *  3. Boundary/Wicket shock-event stabilizer:
 *     Detects sharp price jumps (>= ODDS_SHOCK_JUMP_THRESHOLD, default 0.08) or explicit
 *     FOUR/SIX/WICKET score callbacks. Suspends Bookmaker immediately (matching bpexch.live)
 *     and waits for price convergence (2 consecutive ticks within <= 0.02) or
 *     ODDS_SHOCK_SETTLE_MS (default 1200ms) before reopening at the settled price.
 *  4. Delivery flush:
 *     When Roanuz confirms a new delivery (`ball_event_update`), any buffered settled
 *     price flushes immediately so score and odds update together in one synchronized beat.
 *  5. Monotonic sequence stamping (`syncSeq`, `emittedAt`):
 *     Guarantees frontends never overwrite a newer settled tick with an older frame.
 */

const SHOCK_EVENTS = new Set(['FOUR', 'SIX', 'WICKET', 'OUT']);

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function maxRunnerJump(prevPayload, nextPayload) {
  if (!prevPayload || !nextPayload) return 0;
  const pRunners = prevPayload.runners || [];
  const nRunners = nextPayload.runners || [];
  let maxDiff = 0;
  for (let i = 0; i < Math.min(pRunners.length, nRunners.length, 2); i++) {
    const pB = toNum(pRunners[i]?.back);
    const nB = toNum(nRunners[i]?.back);
    const pL = toNum(pRunners[i]?.lay);
    const nL = toNum(nRunners[i]?.lay);
    if (pB !== null && nB !== null) maxDiff = Math.max(maxDiff, Math.abs(nB - pB));
    if (pL !== null && nL !== null) maxDiff = Math.max(maxDiff, Math.abs(nL - pL));
  }
  return maxDiff;
}

function isPriceConverged(a, b, tolerance = 0.02) {
  if (!a || !b) return false;
  return maxRunnerJump(a, b) <= tolerance + 1e-9;
}

function isSameCorePrices(a, b) {
  if (!a || !b) return false;
  const ar = a.runners || [];
  const br = b.runners || [];
  if (ar.length !== br.length) return false;
  for (let i = 0; i < ar.length; i++) {
    if (ar[i]?.back !== br[i]?.back || ar[i]?.lay !== br[i]?.lay) return false;
  }
  return (
    a.bookmakerMarketStatus === b.bookmakerMarketStatus &&
    Boolean(a.ballChaloo) === Boolean(b.ballChaloo) &&
    a.marketStatus === b.marketStatus
  );
}

class OddsSyncEngine {
  constructor(opts = {}) {
    const envDelay = process.env.ODDS_SYNC_DELAY_MS;
    const defaultDelay = envDelay !== undefined && envDelay !== ''
      ? Number(envDelay)
      : (process.env.NODE_TEST_CONTEXT ? 0 : 1000);

    this.delayMs = Number.isFinite(defaultDelay) && defaultDelay >= 0 ? defaultDelay : 1000;
    this.shockJumpThreshold = Number(process.env.ODDS_SHOCK_JUMP_THRESHOLD || opts.shockJumpThreshold || 0.08);
    this.shockSettleMs = Number(process.env.ODDS_SHOCK_SETTLE_MS || opts.shockSettleMs || 1200);
    this.convergeTolerance = Number(opts.convergeTolerance ?? 0.02);

    if (opts.delayMs !== undefined) {
      this.delayMs = Math.max(0, Number(opts.delayMs) || 0);
    }

    // Per-match state: sid -> {
    //   lastEmittedPayload,
    //   pendingPayload,
    //   pendingEmitFn,
    //   timer,
    //   shockActive,
    //   shockStartedAt,
    //   shockTimer,
    //   prevTickPayload,
    //   seq,
    // }
    this.states = new Map();
  }

  _normalizeId(matchId) {
    return String(matchId || '').replace(/^id/i, '').toLowerCase();
  }

  _getState(matchId) {
    const key = this._normalizeId(matchId);
    let st = this.states.get(key);
    if (!st) {
      st = {
        lastEmittedPayload: null,
        pendingPayload: null,
        pendingEmitFn: null,
        timer: null,
        shockActive: false,
        shockStartedAt: 0,
        shockTimer: null,
        prevTickPayload: null,
        seq: 0,
      };
      this.states.set(key, st);
    }
    return st;
  }

  _stamp(st, payload) {
    st.seq += 1;
    return {
      ...payload,
      syncSeq: st.seq,
      emittedAt: Date.now(),
    };
  }

  _emitNow(st, payload, emitFn) {
    if (st.timer) {
      clearTimeout(st.timer);
      st.timer = null;
    }
    const stamped = this._stamp(st, payload);
    st.lastEmittedPayload = stamped;
    st.pendingPayload = null;
    st.pendingEmitFn = null;
    st.prevTickPayload = stamped;
    if (typeof emitFn === 'function') {
      emitFn(stamped);
    }
    return stamped;
  }

  _clearShock(st) {
    st.shockActive = false;
    st.shockStartedAt = 0;
    if (st.shockTimer) {
      clearTimeout(st.shockTimer);
      st.shockTimer = null;
    }
  }

  /**
   * Schedule an odds payload for synchronized emission.
   *
   * @param {string|number} matchId
   * @param {object} payload - market_odds_update payload
   * @param {function} emitFn - callback invoked with the stamped payload
   * @param {object} meta - { isLive, isImmediate, isBallChaloo }
   */
  schedule(matchId, payload, emitFn, meta = {}) {
    const st = this._getState(matchId);
    const isLive = Boolean(meta.isLive);
    const isSuspension = Boolean(
      meta.isImmediate ||
      meta.isBallChaloo ||
      payload?.ballChaloo === true ||
      payload?.marketStatus === 'SUSPENDED' ||
      (st.lastEmittedPayload?.bookmakerMarketStatus === 'OPEN' && payload?.bookmakerMarketStatus === 'SUSPENDED')
    );

    // 1. Pre-match, delayMs === 0, or safety-critical suspension -> emit immediately (0ms)
    if (!isLive || this.delayMs === 0 || isSuspension) {
      if (isSuspension && st.shockActive) {
        this._clearShock(st);
      }
      return {
        mode: 'immediate',
        emitted: this._emitNow(st, payload, emitFn),
      };
    }

    const now = Date.now();
    const jumpFromLast = st.lastEmittedPayload ? maxRunnerJump(st.lastEmittedPayload, payload) : 0;
    const isShockJump = jumpFromLast >= this.shockJumpThreshold;

    // 2. Detect boundary/wicket price shock (e.g. jump >= 0.08 in live play)
    if (isShockJump && !st.shockActive) {
      st.shockActive = true;
      st.shockStartedAt = now;
      st.prevTickPayload = payload;
      st.pendingPayload = payload;
      st.pendingEmitFn = emitFn;

      // Immediately suspend Bookmaker while Match Odds settle (matches bpexch.live at 03:21)
      if (typeof emitFn === 'function' && st.lastEmittedPayload?.bookmakerMarketStatus !== 'SUSPENDED') {
        const suspendPreview = this._stamp(st, {
          ...st.lastEmittedPayload,
          matchId: payload.matchId,
          matchIdNum: payload.matchIdNum,
          updatedAt: new Date(now),
          bookmakerMarketStatus: 'SUSPENDED',
          shockHold: true,
        });
        st.lastEmittedPayload = { ...st.lastEmittedPayload, bookmakerMarketStatus: 'SUSPENDED' };
        emitFn(suspendPreview);
      }

      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
      if (st.shockTimer) clearTimeout(st.shockTimer);
      st.shockTimer = setTimeout(() => {
        this.flushMatch(matchId, 'shock_settle_timeout');
      }, this.shockSettleMs);

      return { mode: 'shock_hold', jump: jumpFromLast };
    }

    // 3. While in shock hold, wait for 2 consecutive ticks to converge within tolerance
    if (st.shockActive) {
      const converged = isPriceConverged(st.prevTickPayload, payload, this.convergeTolerance);
      st.prevTickPayload = payload;
      st.pendingPayload = payload;
      st.pendingEmitFn = emitFn;

      if (converged && now - st.shockStartedAt >= Math.min(400, this.delayMs)) {
        this._clearShock(st);
        return {
          mode: 'shock_converged',
          emitted: this._emitNow(st, payload, emitFn),
        };
      }
      return { mode: 'shock_buffering' };
    }

    // 4. Standard live sync delay buffer: coalesce intermediate whipsaw ticks inside delayMs
    st.pendingPayload = payload;
    st.pendingEmitFn = emitFn;
    st.prevTickPayload = payload;

    // Emit the very first live tick immediately so opening a match never shows blank odds
    if (!st.lastEmittedPayload) {
      return {
        mode: 'initial',
        emitted: this._emitNow(st, payload, emitFn),
      };
    }

    if (!st.timer) {
      st.timer = setTimeout(() => {
        st.timer = null;
        if (!st.pendingPayload || !st.pendingEmitFn) return;
        const nextPayload = st.pendingPayload;
        const fn = st.pendingEmitFn;
        st.pendingPayload = null;
        st.pendingEmitFn = null;

        // Suppress pure round-trip noise that snapped right back to the last emitted prices
        if (
          st.lastEmittedPayload &&
          isSameCorePrices(st.lastEmittedPayload, nextPayload) &&
          st.lastEmittedPayload.depthBackA === nextPayload.depthBackA &&
          st.lastEmittedPayload.depthLayA === nextPayload.depthLayA
        ) {
          return;
        }
        this._emitNow(st, nextPayload, fn);
      }, this.delayMs);
    }

    return { mode: 'buffered', delayMs: this.delayMs };
  }

  /**
   * Called by Roanuz score service when a real ball event arrives.
   * - On FOUR / SIX / WICKET / OUT: flushes any pending settled price together with the score
   *   so score and odds land in the same UI beat (or arms shock hold if no post-ball tick exists yet).
   * - On any other delivery: flushes any buffered tick immediately to stay phase-locked.
   */
  notifyBallEvent(matchId, eventLabel) {
    const st = this._getState(matchId);
    const label = String(eventLabel || '').trim().toUpperCase();

    if (st.pendingPayload && st.pendingEmitFn) {
      return this.flushMatch(matchId, `ball_event:${label || 'DELIVERY'}`);
    }

    if (SHOCK_EVENTS.has(label) && !st.shockActive) {
      st.shockActive = true;
      st.shockStartedAt = Date.now();
      if (st.shockTimer) clearTimeout(st.shockTimer);
      st.shockTimer = setTimeout(() => {
        this.flushMatch(matchId, 'ball_shock_timeout');
      }, this.shockSettleMs);
    }
    return null;
  }

  /**
   * Immediately flush any buffered update for a match (used on delivery arrival / settle timeout).
   */
  flushMatch(matchId, reason = 'manual') {
    const st = this._getState(matchId);
    this._clearShock(st);
    if (st.timer) {
      clearTimeout(st.timer);
      st.timer = null;
    }
    if (!st.pendingPayload || !st.pendingEmitFn) return null;
    const nextPayload = st.pendingPayload;
    const fn = st.pendingEmitFn;
    st.pendingPayload = null;
    st.pendingEmitFn = null;
    return {
      reason,
      emitted: this._emitNow(st, nextPayload, fn),
    };
  }

  /**
   * Clean up timers and cached state for a completed/removed match.
   */
  clearMatch(matchId) {
    const key = this._normalizeId(matchId);
    const st = this.states.get(key);
    if (!st) return;
    if (st.timer) clearTimeout(st.timer);
    if (st.shockTimer) clearTimeout(st.shockTimer);
    this.states.delete(key);
  }

  getStatus(matchId) {
    const st = this.states.get(this._normalizeId(matchId));
    if (!st) return null;
    return {
      delayMs: this.delayMs,
      shockActive: st.shockActive,
      hasPending: Boolean(st.pendingPayload),
      seq: st.seq,
    };
  }
}

module.exports = new OddsSyncEngine();
module.exports.OddsSyncEngine = OddsSyncEngine;
module.exports.maxRunnerJump = maxRunnerJump;
module.exports.isPriceConverged = isPriceConverged;
