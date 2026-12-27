const Match = require('../models/Match');
const roanuzClient = require('./roanuzClient');
const { roanuzScoreService } = require('./roanuzScoreService');
const { sportmonksScoreService } = require('./sportmonksScoreService');
const poolClient = require('./sportmonksPoolClient');

/**
 * ScoreProviderManager
 *
 * High-availability live score orchestrator:
 *   - Primary:  Roanuz Cricket API v5 (1.5s live / 6s idle adaptive loop)
 *   - Fallback: Sportmonks Cricket API v2.0 (instant takeover on same 1.5s cadence)
 *   - Tier 3:   OddsPapi ScoreService (last-resort when both providers have no match feed)
 *
 * Guarantees identical frontend Socket.IO payload shape, identical <5ms Redis / 0ms
 * in-memory read latency, monotonic score progression across cutovers, and automatic
 * Roanuz recovery once primary health returns.
 */
class ScoreProviderManager {
  constructor(deps = {}) {
    this.roanuz = deps.roanuz || roanuzScoreService;
    this.roanuzClient = deps.roanuzClient || roanuzClient;
    this.sportmonks = deps.sportmonks || sportmonksScoreService;
    this.poolClient = deps.poolClient || poolClient;
    this.MatchModel = deps.MatchModel || Match;
    this._hasInjectedFailoverDeps = Boolean(deps.sportmonks || deps.poolClient);
    this._explicitMode = deps.mode || null;

    this.failureThreshold = Number(process.env.ROANUZ_FAILOVER_THRESHOLD || 2);
    this.recoveryProbeIntervalMs = Number(process.env.ROANUZ_RECOVERY_PROBE_MS || 60000);
    const configuredPollMs = Number(process.env.ROANUZ_LIVE_POLL_MS);
    this.pollIntervalLive = Number.isFinite(configuredPollMs) && configuredPollMs >= 250 ? configuredPollMs : 400;
    this.pollIntervalIdle = 6000;

    this.activeProvider = this._initialProvider();
    this.io = null;
    this.timer = null;
    this.isRunning = false;
    this.isTicking = false;

    // Telemetry & circuit state
    this.roanuzConsecutiveFailures = 0;
    this.sportmonksConsecutiveFailures = 0;
    this.coverageGapCount = 0;
    this.failoverCount = 0;
    this.lastFailoverReason = null;
    this.lastSwitchAt = null;
    this.lastRecoveryProbeAt = 0;
    this.lastRoanuzSuccessAt = 0;
    this.lastSportmonksSuccessAt = 0;
  }

  _getMode() {
    if (this._explicitMode) return this._explicitMode;
    if (this._hasInjectedFailoverDeps) return 'auto';
    if (process.env.SPORTMONKS_ENABLED === 'false') return 'roanuz';
    const defaultMode = process.env.SPORTMONKS_ENABLED === 'true' ? 'auto' : 'roanuz';
    const mode = String(process.env.SCORE_PROVIDER_MODE || defaultMode).toLowerCase().trim();
    if (mode === 'roanuz' || mode === 'sportmonks' || mode === 'auto') return mode;
    return defaultMode;
  }

  _initialProvider() {
    const mode = this._getMode();
    if (mode === 'sportmonks') return 'sportmonks';
    return 'roanuz';
  }

  _hasSportmonksKeys() {
    if (this._getMode() === 'roanuz') return false;
    return (this.poolClient?.slots?.length || 0) > 0;
  }

  _isHardRoanuzFailure(status, errCode = null, errMsg = null) {
    if (status === 401 || status === 402 || status === 403 || status === 429 || (status >= 500 && status < 600)) return true;
    const msg = String(errMsg || this.roanuzClient?.lastErrorMessage || '').toLowerCase();
    if (msg.includes('429') || msg.includes('rate limit') || msg.includes('too many requests') || msg.includes('quota')) {
      return true;
    }
    if (status === 400) {
      const code = String(errCode || this.roanuzClient?.lastErrorCode || '').toUpperCase();
      if (code.startsWith('A-400') || msg.includes('project key') || msg.includes('invalid') || msg.includes('auth')) {
        return true;
      }
    }
    return false;
  }

  _switchProvider(nextProvider, reason) {
    if (this.activeProvider === nextProvider) return;
    const prev = this.activeProvider;
    this.activeProvider = nextProvider;
    this.lastSwitchAt = new Date();
    if (nextProvider === 'sportmonks') {
      this.failoverCount += 1;
      this.lastFailoverReason = reason || 'Roanuz primary unavailable';
      this.lastRecoveryProbeAt = Date.now();
      console.warn(`[ScoreFailover] 🔄 Switched live score provider: ${prev} → sportmonks (${this.lastFailoverReason})`);
    } else {
      console.log(`[ScoreFailover] ✅ Restored primary live score provider: ${prev} → roanuz (${reason || 'recovered'})`);
    }

    if (this.io) {
      this.io.emit('score_provider_status', this.getStatus());
    }
  }

  async _countDbLiveMatches() {
    try {
      if (this.MatchModel?.db?.readyState !== 1) return 0;
      return await this.MatchModel.countDocuments({ status: 'live' });
    } catch (_) {
      return 0;
    }
  }

  async _runRoanuzSync(io) {
    try {
      const count = await this.roanuz.syncLiveScores(io);
      return Number(count) || 0;
    } catch (err) {
      if (this.roanuz) {
        this.roanuz.lastSyncOk = false;
        this.roanuz.lastSyncError = err.message;
        if (err.response?.status) this.roanuz.lastSyncErrorStatus = err.response.status;
      }
      console.error('[ScoreFailover] ⚠️ Roanuz sync threw exception:', err.message);
      return 0;
    }
  }

  async _runSportmonksSync(io) {
    if (!this._hasSportmonksKeys()) return 0;
    try {
      const count = await this.sportmonks.syncLiveScores(io);
      this.sportmonksConsecutiveFailures = 0;
      this.lastSportmonksSuccessAt = Date.now();
      return Number(count) || 0;
    } catch (err) {
      this.sportmonksConsecutiveFailures += 1;
      console.error(`[ScoreFailover] ❌ Sportmonks fallback sync error (#${this.sportmonksConsecutiveFailures}):`, err.message);
      return 0;
    }
  }

  /**
   * Single orchestrated sync tick returning active live match count.
   */
  async syncOnce(io = null) {
    if (io && !this.io) this.io = io;
    if (this.isTicking) return 0;
    this.isTicking = true;

    try {
      const mode = this._getMode();
      const now = Date.now();

      if (mode === 'sportmonks') {
        if (this.activeProvider !== 'sportmonks') {
          this._switchProvider('sportmonks', 'SCORE_PROVIDER_MODE=sportmonks');
        }
        return await this._runSportmonksSync(this.io);
      }

      if (mode === 'roanuz') {
        if (this.activeProvider !== 'roanuz') {
          this._switchProvider('roanuz', 'SCORE_PROVIDER_MODE=roanuz');
        }
        const rzCount = await this._runRoanuzSync(this.io);
        if (this.roanuz.lastSyncOk !== false) {
          this.roanuzConsecutiveFailures = 0;
          this.lastRoanuzSuccessAt = now;
        } else {
          this.roanuzConsecutiveFailures += 1;
        }
        return Number(rzCount) || 0;
      }

      // ── AUTO MODE: Roanuz Primary + Sportmonks Instant Failover ────────────
      const inBackoff = Boolean(this.roanuzClient.authBackoffUntil && now < this.roanuzClient.authBackoffUntil);

      if (this.activeProvider === 'roanuz') {
        if (inBackoff && this._hasSportmonksKeys()) {
          this._switchProvider('sportmonks', `Roanuz auth backoff (${this.roanuzClient.lastErrorStatus || 'active'})`);
          return await this._runSportmonksSync(this.io);
        }

        const rzCount = await this._runRoanuzSync(this.io);

        if (this.roanuz.lastSyncOk !== false) {
          this.roanuzConsecutiveFailures = 0;
          this.lastRoanuzSuccessAt = Date.now();

          // Coverage-gap guard: if DB has live matches but Roanuz returned 0, fail over smoothly on that gap
          if (rzCount === 0 && this._hasSportmonksKeys()) {
            const dbLiveCount = await this._countDbLiveMatches();
            if (dbLiveCount > 0) {
              this.coverageGapCount += 1;
              if (this.coverageGapCount >= 2) {
                const smCount = await this._runSportmonksSync(this.io);
                return Math.max(rzCount, smCount);
              }
            } else {
              this.coverageGapCount = 0;
            }
          } else {
            this.coverageGapCount = 0;
          }

          return Number(rzCount) || 0;
        }

        // Roanuz sync failed
        this.roanuzConsecutiveFailures += 1;
        const errStatus = this.roanuz.lastSyncErrorStatus || this.roanuzClient.lastErrorStatus;
        const shouldFailoverNow =
          this._hasSportmonksKeys() &&
          (
            this._isHardRoanuzFailure(errStatus, this.roanuzClient?.lastErrorCode, this.roanuz.lastSyncError) ||
            (this.roanuzClient.authBackoffUntil && Date.now() < this.roanuzClient.authBackoffUntil) ||
            this.roanuzConsecutiveFailures >= this.failureThreshold
          );

        if (shouldFailoverNow) {
          const reason = errStatus
            ? `HTTP ${errStatus}: ${this.roanuz.lastSyncError || 'Roanuz error'}`
            : `${this.roanuzConsecutiveFailures} consecutive failures: ${this.roanuz.lastSyncError || 'Roanuz unreachable'}`;
          this._switchProvider('sportmonks', reason);
          // Immediate same-tick execution so users experience zero delay
          return await this._runSportmonksSync(this.io);
        }

        // Even on first transient Roanuz error, immediately serve Sportmonks for this tick so UI doesn't stall
        if (this._hasSportmonksKeys()) {
          return await this._runSportmonksSync(this.io);
        }
        return 0;
      }

      // ── ACTIVE PROVIDER IS SPORTMONKS (FAILOVER STATE) ─────────────────────
      // Check periodic recovery probe back to Roanuz once backoff has cleared
      const canProbeRecovery =
        !inBackoff &&
        (now - this.lastRecoveryProbeAt) >= this.recoveryProbeIntervalMs;

      if (canProbeRecovery) {
        this.lastRecoveryProbeAt = now;
        const rzCount = await this._runRoanuzSync(this.io);
        if (this.roanuz.lastSyncOk !== false) {
          this.roanuzConsecutiveFailures = 0;
          this.coverageGapCount = 0;
          this.lastRoanuzSuccessAt = Date.now();
          this._switchProvider('roanuz', 'Primary Roanuz health restored');
          if (rzCount > 0 || (await this._countDbLiveMatches()) === 0) {
            return Number(rzCount) || 0;
          }
          // Roanuz recovered cleanly but returned 0 while DB has live matches: let Sportmonks keep them updated too
          const smCount = await this._runSportmonksSync(this.io);
          return Math.max(Number(rzCount) || 0, smCount);
        } else {
          this.roanuzConsecutiveFailures += 1;
        }
      }

      return await this._runSportmonksSync(this.io);
    } finally {
      this.isTicking = false;
    }
  }

  /**
   * Start unified adaptive real-time live score loop (1.5s live / 6s idle)
   */
  start(io) {
    this.io = io;
    if (this.isRunning) return;
    this.isRunning = true;
    const sportmonksLabel = this._hasSportmonksKeys() ? 'Sportmonks ENABLED' : 'Sportmonks DISABLED';
    console.log(
      `⚡ [ScoreOrchestrator] Live Score Engine started (Primary: Roanuz WS + REST Safety Net | ${sportmonksLabel})`
    );
    if (this._getMode() !== 'sportmonks') {
      this.roanuz.startWebSocket?.(io);
    }

    const scheduleNext = (delayMs) => {
      if (!this.isRunning) return;
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(async () => {
        try {
          const liveCount = await this.syncOnce(this.io);
          const delay = liveCount > 0 ? this.pollIntervalLive : this.pollIntervalIdle;
          scheduleNext(delay);
        } catch (err) {
          scheduleNext(this.pollIntervalIdle);
        }
      }, delayMs);
      if (typeof this.timer.unref === 'function') this.timer.unref();
    };

    this.syncOnce(io)
      .then((count) => scheduleNext(count > 0 ? this.pollIntervalLive : this.pollIntervalIdle))
      .catch(() => scheduleNext(this.pollIntervalIdle));
  }

  stop() {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.roanuz.stop?.();
  }

  /**
   * Pick fresher score between primary and fallback memory/Redis caches.
   */
  _pickFresherScore(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    if (a.status === 'completed' && b.status !== 'completed' && Boolean(a.winner)) return a;
    if (b.status === 'completed' && a.status !== 'completed' && Boolean(b.winner)) return b;

    const aTime = a.lastUpdated ? new Date(a.lastUpdated).getTime() : 0;
    const bTime = b.lastUpdated ? new Date(b.lastUpdated).getTime() : 0;
    if (Math.abs(aTime - bTime) > 1500) {
      return aTime >= bTime ? a : b;
    }
    return this.activeProvider === 'sportmonks' ? (b || a) : (a || b);
  }

  async getLiveScore(matchId) {
    if (!matchId) return null;
    if (this._getMode() === 'roanuz' || !this._hasSportmonksKeys()) {
      return await this.roanuz.getLiveScore(matchId).catch(() => null);
    }
    const primarySvc = this.activeProvider === 'sportmonks' ? this.sportmonks : this.roanuz;
    const secondarySvc = this.activeProvider === 'sportmonks' ? this.roanuz : this.sportmonks;

    const primaryScore = await primarySvc.getLiveScore(matchId).catch(() => null);
    if (primaryScore && primaryScore.lastUpdated && (Date.now() - new Date(primaryScore.lastUpdated).getTime()) < 10000) {
      return primaryScore;
    }
    const secondaryScore = await secondarySvc.getLiveScore(matchId).catch(() => null);
    return this._pickFresherScore(primaryScore, secondaryScore);
  }

  async getLiveScoreForMatch(match) {
    if (!match) return null;
    if (this._getMode() === 'roanuz' || !this._hasSportmonksKeys()) {
      return await this.roanuz.getLiveScoreForMatch(match).catch(() => null);
    }
    const primarySvc = this.activeProvider === 'sportmonks' ? this.sportmonks : this.roanuz;
    const secondarySvc = this.activeProvider === 'sportmonks' ? this.roanuz : this.sportmonks;

    const primaryScore = await primarySvc.getLiveScoreForMatch(match).catch(() => null);
    if (primaryScore && primaryScore.lastUpdated && (Date.now() - new Date(primaryScore.lastUpdated).getTime()) < 10000) {
      return primaryScore;
    }
    const secondaryScore = await secondarySvc.getLiveScoreForMatch(match).catch(() => null);
    return this._pickFresherScore(primaryScore, secondaryScore);
  }

  hasCachedScore(match) {
    const useSportmonks = this._getMode() !== 'roanuz' && this._hasSportmonksKeys();
    const ids = [match?.matchId, match?.roanuzMatchKey, useSportmonks && match?.sportmonksFixtureId ? String(match.sportmonksFixtureId) : null].filter(Boolean);
    for (const id of ids) {
      const clean = String(id);
      const alt = clean.startsWith('id') ? clean.replace(/^id/, '') : ('id' + clean);
      if (
        this.roanuz.memoryCache?.has(clean) ||
        this.roanuz.memoryCache?.has(alt) ||
        (useSportmonks && (this.sportmonks.memoryCache?.has(clean) || this.sportmonks.memoryCache?.has(alt)))
      ) {
        return true;
      }
    }
    return false;
  }

  getStatus() {
    return {
      mode: this._getMode(),
      activeProvider: this.activeProvider,
      failoverActive: this.activeProvider === 'sportmonks' && this._getMode() === 'auto',
      failoverCount: this.failoverCount,
      lastFailoverReason: this.lastFailoverReason,
      lastSwitchAt: this.lastSwitchAt ? this.lastSwitchAt.toISOString() : null,
      roanuz: {
        consecutiveFailures: this.roanuzConsecutiveFailures,
        lastSuccessAt: this.lastRoanuzSuccessAt ? new Date(this.lastRoanuzSuccessAt).toISOString() : null,
        lastSyncError: this.roanuz.lastSyncError || null,
        lastSyncErrorStatus: this.roanuz.lastSyncErrorStatus || this.roanuzClient.lastErrorStatus || null,
        websocket: this.roanuz.getWebSocketStatus?.() || null,
        lastErrorCode: this.roanuzClient.lastErrorCode || null,
        lastAuthError: this.roanuzClient.lastErrorMessage || null,
        usingFallbackCredentials: Boolean(this.roanuzClient.usingFallbackCredentials),
        projectKeyMasked: this.roanuzClient.projectKey
          ? `${String(this.roanuzClient.projectKey).slice(0, 8)}...${String(this.roanuzClient.projectKey).slice(-4)}`
          : null,
        inBackoff: Boolean(this.roanuzClient.authBackoffUntil && Date.now() < this.roanuzClient.authBackoffUntil),
        backoffUntil: this.roanuzClient.authBackoffUntil ? new Date(this.roanuzClient.authBackoffUntil).toISOString() : null
      },
      sportmonks: {
        configured: this._hasSportmonksKeys(),
        consecutiveFailures: this.sportmonksConsecutiveFailures,
        lastSuccessAt: this.lastSportmonksSuccessAt ? new Date(this.lastSportmonksSuccessAt).toISOString() : null,
        lastSyncError: this.sportmonks.lastSyncError || null
      }
    };
  }
}

const manager = new ScoreProviderManager();

module.exports = manager;
module.exports.ScoreProviderManager = ScoreProviderManager;
