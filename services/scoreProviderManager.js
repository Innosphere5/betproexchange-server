const roanuzClient = require('./roanuzClient');
const { roanuzScoreService } = require('./roanuzScoreService');

/**
 * ScoreProviderManager (Roanuz-Only Live Score Orchestrator)
 *
 * Exclusive live score engine powered by Roanuz Cricket API v5:
 *   - Primary: Roanuz WebSocket push + Webhook push + adaptive REST safety net
 *   - Tier 2 (fallback when a fixture has no Roanuz coverage): OddsPapi ScoreService
 *
 * Sportmonks has been completely removed from the codebase.
 */
class ScoreProviderManager {
  constructor(deps = {}) {
    this.roanuz = deps.roanuz || roanuzScoreService;
    this.roanuzClient = deps.roanuzClient || roanuzClient;
    const configuredPollMs = Number(process.env.ROANUZ_LIVE_POLL_MS);
    this.pollIntervalLive = Number.isFinite(configuredPollMs) && configuredPollMs >= 250 ? configuredPollMs : 400;
    this.pollIntervalIdle = 6000;

    this.activeProvider = 'roanuz';
    this.io = null;
    this.timer = null;
    this.isRunning = false;
    this.isTicking = false;

    // Telemetry
    this.roanuzConsecutiveFailures = 0;
    this.lastRoanuzSuccessAt = 0;
  }

  _getMode() {
    return 'roanuz';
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
      console.error('[ScoreOrchestrator] ⚠️ Roanuz sync threw exception:', err.message);
      return 0;
    }
  }

  /**
   * Single Roanuz sync tick returning active live match count.
   */
  async syncOnce(io = null) {
    if (io && !this.io) this.io = io;
    if (this.isTicking) return 0;
    this.isTicking = true;

    try {
      const rzCount = await this._runRoanuzSync(this.io);
      if (this.roanuz.lastSyncOk !== false) {
        this.roanuzConsecutiveFailures = 0;
        this.lastRoanuzSuccessAt = Date.now();
      } else {
        this.roanuzConsecutiveFailures += 1;
      }
      return Number(rzCount) || 0;
    } finally {
      this.isTicking = false;
    }
  }

  /**
   * Start unified adaptive real-time Roanuz live score loop
   */
  start(io) {
    this.io = io;
    if (this.isRunning) return;
    this.isRunning = true;
    console.log('⚡ [ScoreOrchestrator] Live Score Engine started (Roanuz WS + Webhook + REST Safety Net)');
    this.roanuz.startWebSocket?.(io);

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

  async getLiveScore(matchId) {
    if (!matchId) return null;
    return await this.roanuz.getLiveScore(matchId).catch(() => null);
  }

  async getLiveScoreForMatch(match) {
    if (!match) return null;
    return await this.roanuz.getLiveScoreForMatch(match).catch(() => null);
  }

  hasCachedScore(match) {
    const ids = [match?.matchId, match?.roanuzMatchKey].filter(Boolean);
    for (const id of ids) {
      const clean = String(id);
      const alt = clean.startsWith('id') ? clean.replace(/^id/, '') : ('id' + clean);
      if (this.roanuz.memoryCache?.has(clean) || this.roanuz.memoryCache?.has(alt)) {
        return true;
      }
    }
    return false;
  }

  getStatus() {
    return {
      mode: 'roanuz',
      activeProvider: 'roanuz',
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
      }
    };
  }
}

const manager = new ScoreProviderManager();

module.exports = manager;
module.exports.ScoreProviderManager = ScoreProviderManager;
