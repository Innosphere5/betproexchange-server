const axios = require('axios');
const https = require('https');
const redisCache = require('./upstashRedisCache');

const roanuzHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 20, keepAliveMsecs: 30000 });

const VERIFIED_PROJECT_KEY = 'RS_P_2131066627897298945';
const VERIFIED_API_KEY = 'RS5:0711bd5309eddc306c53e1ef3938fd38';

const cleanCred = (val, fallback, keyName = '') => {
  let cleaned = String(val || '').trim().replace(/^['"]+|['"]+$/g, '');
  if (keyName) {
    const prefixRe = new RegExp(`^${keyName}\\s*=\\s*`, 'i');
    cleaned = cleaned.replace(prefixRe, '').trim().replace(/^['"]+|['"]+$/g, '');
  }
  return cleaned.replace(/\s+/g, '') || fallback;
};

const maskKey = (k) => {
  const s = String(k || '');
  if (s.length <= 10) return s ? '***' : null;
  return `${s.slice(0, 8)}...${s.slice(-4)}`;
};

class RoanuzClient {
  constructor(deps = {}) {
    this.axios = deps.axios || axios.create({ httpsAgent: roanuzHttpsAgent, timeout: 6000 });
    this.redis = deps.redis || redisCache;
    this.projectKey = cleanCred(deps.projectKey ?? process.env.ROANUZ_PROJECT_KEY, VERIFIED_PROJECT_KEY, 'ROANUZ_PROJECT_KEY');
    this.apiKey = cleanCred(deps.apiKey ?? process.env.ROANUZ_API_KEY, VERIFIED_API_KEY, 'ROANUZ_API_KEY');
    this.baseUrl = 'https://api.sports.roanuz.com/v5';
    this.authToken = null;
    this.tokenExpiresAt = 0;
    this.authPromise = null;
    this.authBackoffUntil = 0;
    this.usingFallbackCredentials = false;
    this.lastErrorStatus = null;
    this.lastErrorCode = null;
    this.lastErrorMessage = null;
    this.lastSuccessAt = 0;
  }

  _redisTokenKey(projKey = this.projectKey) {
    return `bpx:roanuz:auth_token:${projKey}`;
  }

  async _performAuth(projKey, key) {
    const now = Date.now();
    const authUrl = `${this.baseUrl}/core/${projKey}/auth/`;
    const res = await this.axios.post(
      authUrl,
      { api_key: key },
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: 10000
      }
    );
    if (res.data && res.data.data && res.data.data.token) {
      const token = res.data.data.token;
      const expiresAt = (res.data.data.expires || (Math.floor(now / 1000) + 86400)) * 1000;
      return { token, expiresAt };
    }
    const err = new Error(res.data?.error?.msg || 'Roanuz auth response missing data.token');
    err.response = { status: res.data?.http_status_code || res.status || 400, data: res.data };
    throw err;
  }

  /**
   * Acquire or refresh the Roanuz v5 Authentication token.
   * Reuses distributed Redis token across restarts/deploys and auto-falls back if env keys are invalid/stale.
   */
  async getAuthToken(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && this.authBackoffUntil && now < this.authBackoffUntil) {
      return null;
    }

    if (!forceRefresh && this.authToken && now < this.tokenExpiresAt - 3600000) {
      return this.authToken;
    }

    // Check shared Redis cache across deploys/instances before calling /auth/
    if (!forceRefresh && this.redis && typeof this.redis.get === 'function') {
      try {
        const cached = await this.redis.get(this._redisTokenKey());
        if (cached && cached.token && cached.expiresAt && now < Number(cached.expiresAt) - 3600000) {
          this.authToken = cached.token;
          this.tokenExpiresAt = Number(cached.expiresAt);
          return this.authToken;
        }
      } catch (_) {}
    }

    if (this.authPromise) {
      return this.authPromise;
    }

    this.authPromise = (async () => {
      try {
        let authRes;
        try {
          authRes = await this._performAuth(this.projectKey, this.apiKey);
        } catch (primaryErr) {
          const pStatus = primaryErr.response?.status;
          const pCode = primaryErr.response?.data?.error?.code || null;
          const isCredentialRejection = pStatus === 400 || pStatus === 401 || pStatus === 403;
          const canTryVerified =
            isCredentialRejection &&
            (this.projectKey !== VERIFIED_PROJECT_KEY || this.apiKey !== VERIFIED_API_KEY);

          if (!canTryVerified) {
            throw primaryErr;
          }

          console.warn(
            `[Roanuz] ⚠️ Configured env credentials rejected (HTTP ${pStatus}${pCode ? ` ${pCode}` : ''}, project=${maskKey(this.projectKey)}). Switching to verified Roanuz credentials...`
          );
          this.projectKey = VERIFIED_PROJECT_KEY;
          this.apiKey = VERIFIED_API_KEY;
          this.usingFallbackCredentials = true;
          authRes = await this._performAuth(this.projectKey, this.apiKey);
        }

        this.authToken = authRes.token;
        this.tokenExpiresAt = authRes.expiresAt;
        this.authBackoffUntil = 0;
        this.lastErrorStatus = null;
        this.lastErrorCode = null;
        this.lastErrorMessage = null;
        this.lastSuccessAt = Date.now();

        if (this.redis && typeof this.redis.set === 'function') {
          const ttlMs = Math.max(60000, this.tokenExpiresAt - Date.now() - 3600000);
          await this.redis.set(
            this._redisTokenKey(),
            { token: this.authToken, expiresAt: this.tokenExpiresAt },
            ttlMs
          ).catch(() => {});
        }

        console.log(`[Roanuz] 🔑 Successfully authenticated (${maskKey(this.projectKey)}). Token active until ${new Date(this.tokenExpiresAt).toISOString()}`);
        return this.authToken;
      } catch (err) {
        const status = err.response?.status;
        const errCode = err.response?.data?.error?.code || null;
        this.lastErrorStatus = status || null;
        this.lastErrorCode = errCode;
        this.lastErrorMessage = err.response?.data?.error?.msg || err.message;
        if (status === 400 || status === 401 || status === 402 || status === 403) {
          this.authBackoffUntil = Date.now() + 2 * 60 * 1000;
          console.error(`[Roanuz] ❌ Authentication ${status}${errCode ? ` (${errCode})` : ''} (${this.lastErrorMessage}) [project=${maskKey(this.projectKey)}]. Backing off for 2 minutes.`);
        } else if (status === 429) {
          this.authBackoffUntil = Date.now() + 60 * 1000;
          console.warn('[Roanuz] ⚠️ Rate limit 429 during auth. Backing off 60s.');
        } else {
          this.authBackoffUntil = Date.now() + 15 * 1000;
          console.error('[Roanuz] ❌ Authentication failed:', err.response?.data || err.message);
        }
        throw err;
      } finally {
        this.authPromise = null;
      }
    })();

    return this.authPromise;
  }

  /**
   * Generic authenticated request to Roanuz Cricket API v5
   */
  async request(endpoint, options = {}, retries = 2) {
    const cleanEndpoint = endpoint.replace(/^\/+/, '');

    try {
      const token = await this.getAuthToken();
      if (!token) {
        const reason = this.lastErrorStatus
          ? `Roanuz auth token unavailable (HTTP ${this.lastErrorStatus}${this.lastErrorCode ? ` ${this.lastErrorCode}` : ''}: ${this.lastErrorMessage || 'backoff active'})`
          : 'Roanuz auth token unavailable (backoff active)';
        const backoffErr = new Error(reason);
        backoffErr.isBackoff = true;
        backoffErr.status = this.lastErrorStatus || null;
        throw backoffErr;
      }

      const url = `${this.baseUrl}/cricket/${this.projectKey}/${cleanEndpoint}`;
      const res = await this.axios({
        url,
        method: options.method || 'GET',
        headers: {
          'rs-token': token,
          'Accept': 'application/json',
          ...(options.headers || {})
        },
        params: options.params || {},
        data: options.data,
        timeout: options.timeout || 8000
      });

      if (res.data?.error) {
        const apiErr = new Error(res.data.error.msg || res.data.error.code || 'Roanuz API error');
        apiErr.response = { status: res.data.http_status_code || 503, data: res.data };
        this.lastErrorStatus = apiErr.response.status;
        this.lastErrorCode = res.data.error.code || null;
        this.lastErrorMessage = apiErr.message;
        throw apiErr;
      }

      this.lastErrorStatus = null;
      this.lastErrorCode = null;
      this.lastErrorMessage = null;
      this.lastSuccessAt = Date.now();
      return res.data;
    } catch (err) {
      if (err.isBackoff) {
        throw err;
      }
      const status = err.response?.status;
      this.lastErrorStatus = status || this.lastErrorStatus || null;
      this.lastErrorCode = err.response?.data?.error?.code || this.lastErrorCode || null;
      this.lastErrorMessage = err.response?.data?.error?.msg || err.message;
      if (status === 401 && retries > 0) {
        console.warn(`[Roanuz] Token expired (HTTP 401). Refreshing token and retrying...`);
        this.authToken = null;
        if (this.redis && typeof this.redis.del === 'function') {
          await this.redis.del(this._redisTokenKey()).catch(() => {});
        }
        await this.getAuthToken(true);
        return this.request(endpoint, options, retries - 1);
      }
      if (status === 402 || status === 403 || status === 429) {
        this.authBackoffUntil = Date.now() + (status === 429 ? 60 * 1000 : 2 * 60 * 1000);
      }
      throw err;
    }
  }

  /**
   * Fetch month fixtures from Roanuz
   */
  async getFixtures() {
    return this.request('fixtures/');
  }

  /**
   * Fetch featured tournaments
   */
  async getFeaturedTournaments() {
    return this.request('featured-tournaments/');
  }

  /**
   * Fetch full match overview, squads, toss, and live score
   * @param {string} matchKey e.g. "a-rz--cricket--w22089667654418862089"
   */
  async getMatch(matchKey) {
    if (!matchKey) throw new Error('matchKey is required');
    return this.request(`match/${matchKey}/`, { timeout: 3500 });
  }

  /**
   * Fetch real-time ball-by-ball commentary and balls for current over
   * @param {string} matchKey
   */
  async getBallByBall(matchKey) {
    if (!matchKey) throw new Error('matchKey is required');
    return this.request(`match/${matchKey}/ball-by-ball/`, { timeout: 3500 });
  }

  /**
   * Subscribe a match to Roanuz v5 Push notifications (WebSocket / Webhook / Firebase).
   * Idempotent per Roanuz documentation.
   * @param {string} matchKey
   * @param {'web_socket'|'web_hook'|'google:firebase'} method
   */
  async subscribeMatch(matchKey, method = 'web_socket') {
    if (!matchKey) throw new Error('matchKey is required');
    return this.request(`match/${matchKey}/subscribe/`, {
      method: 'POST',
      data: { method },
      timeout: 5000,
    });
  }

  /**
   * Subscribe a match to confirmed ball-by-ball updates push stream.
   * @param {string} matchKey
   * @param {'web_socket'|'web_hook'|'google:firebase'} method
   */
  async subscribeMatchUpdates(matchKey, method = 'web_socket') {
    if (!matchKey) throw new Error('matchKey is required');
    return this.request(`match/${matchKey}/updates-subscribe/`, {
      method: 'POST',
      data: { method },
      timeout: 5000,
    });
  }

  /**
   * Unsubscribe a completed match from Roanuz v5 Push notifications.
   * @param {string} matchKey
   * @param {'web_socket'|'web_hook'|'google:firebase'} method
   */
  async unsubscribeMatch(matchKey, method = 'web_hook') {
    if (!matchKey) throw new Error('matchKey is required');
    return this.request(`match/${matchKey}/unsubscribe/`, {
      method: 'POST',
      data: { method },
      timeout: 5000,
    });
  }
}

module.exports = new RoanuzClient();
module.exports.RoanuzClient = RoanuzClient;
module.exports.cleanCred = cleanCred;

