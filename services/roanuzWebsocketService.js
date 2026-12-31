'use strict';

const WebSocket = require('ws');
const zlib = require('zlib');
const roanuzClient = require('./roanuzClient');

/**
 * Decode any Roanuz WebSocket / Webhook match payload into a parsed JS object.
 * Supports:
 *  - Plain JS object
 *  - JSON string
 *  - Base64-encoded gzip string
 *  - Raw gzip Buffer (magic bytes 0x1f 0x8b)
 *  - Raw UTF-8 JSON Buffer
 */
function decodeRoanuzPayload(raw) {
  if (raw === null || raw === undefined) return null;

  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (buf.length === 0) return null;
    // Detect gzip header (0x1f 0x8b)
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      const inflated = zlib.gunzipSync(buf);
      return JSON.parse(inflated.toString('utf8'));
    }
    const str = buf.toString('utf8').trim();
    if (!str) return null;
    return JSON.parse(str);
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      return JSON.parse(trimmed);
    }
    // Check base64-encoded gzip (starts with H4sI in base64)
    if (trimmed.startsWith('H4sI')) {
      const gzBuf = Buffer.from(trimmed, 'base64');
      const inflated = zlib.gunzipSync(gzBuf);
      return JSON.parse(inflated.toString('utf8'));
    }
    return JSON.parse(trimmed);
  }

  if (typeof raw === 'object') {
    return raw;
  }

  return null;
}

/**
 * Unwrap Roanuz push message envelopes so callers always receive the core match object
 * (`{ key, teams, play, status, ... }`).
 */
function unwrapRoanuzMatchData(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.data && typeof payload.data === 'object') {
    if (payload.data.key && (payload.data.teams || payload.data.play || payload.data.status)) {
      return payload.data;
    }
    if (payload.data.match && typeof payload.data.match === 'object') {
      return payload.data.match;
    }
  }
  if (payload.match && typeof payload.match === 'object' && payload.match.key) {
    return payload.match;
  }
  if (payload.key && (payload.teams || payload.play || payload.status)) {
    return payload;
  }
  return null;
}

/**
 * Parse a Socket.IO packet string coming over Engine.IO text frame (type '4').
 * Handles namespace prefix (e.g. '/cricket,'), binary attachment count ('451-/cricket,[...]'),
 * and JSON payload array.
 */
function parseSocketIOPacket(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const sioType = text[0]; // '0'=CONNECT, '1'=DISCONNECT, '2'=EVENT, '3'=ACK, '4'=ERROR, '5'=BINARY_EVENT
  let rest = text.slice(1);
  let attachments = 0;

  if (sioType === '5' || sioType === '6') {
    const dashIdx = rest.indexOf('-');
    if (dashIdx === -1) return null;
    attachments = parseInt(rest.slice(0, dashIdx), 10) || 0;
    rest = rest.slice(dashIdx + 1);
  }

  let namespace = '/';
  if (rest.startsWith('/')) {
    const commaIdx = rest.indexOf(',');
    if (commaIdx === -1) {
      namespace = rest;
      rest = '';
    } else {
      namespace = rest.slice(0, commaIdx);
      rest = rest.slice(commaIdx + 1);
    }
  }

  // Strip optional numeric ack id before '[' or '{'
  const jsonStart = rest.search(/[\[{]/);
  let data = null;
  if (jsonStart >= 0) {
    try {
      data = JSON.parse(rest.slice(jsonStart));
    } catch (_) {
      data = null;
    }
  }

  return { sioType, attachments, namespace, data };
}

/**
 * Replace Socket.IO binary placeholders (`{ _placeholder: true, num: i }`) with received Buffers.
 */
function injectBinaryAttachments(value, buffers) {
  if (!value || typeof value !== 'object') return value;
  if (value._placeholder === true && typeof value.num === 'number') {
    return buffers[value.num] ?? value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => injectBinaryAttachments(item, buffers));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = injectBinaryAttachments(v, buffers);
  }
  return out;
}

/**
 * RoanuzWebsocketService
 *
 * Zero-dependency Engine.IO / Socket.IO WebSocket client for Roanuz Cricket API v5
 * (`socket.sports.roanuz.com`, path `/v5/websocket`, namespace `/cricket`).
 *
 * - Auto-negotiates Engine.IO v4 (Socket.IO v3/v4) and falls back to v3 (Socket.IO v2).
 * - Registers REST push subscription (`POST /match/{key}/subscribe/` with `{ method: 'web_socket' }`)
 *   and joins the match room (`connect_to_match`).
 * - Handles plain JSON, JSON strings, gzipped buffers, base64 gzip, and binary Socket.IO frames.
 * - Tracks per-match freshness so REST polling steps down to a light safety heartbeat while WS is live,
 *   and instantly steps back up if the socket drops or goes quiet.
 */
class RoanuzWebsocketService {
  constructor(deps = {}) {
    this.WebSocketImpl = deps.WebSocket || WebSocket;
    this.client = deps.roanuzClient || roanuzClient;

    this.enabled = process.env.ROANUZ_WS_ENABLED !== 'false';
    this.webhookEnabled = deps.webhookEnabled !== undefined
      ? Boolean(deps.webhookEnabled)
      : process.env.ROANUZ_WEBHOOK_SUBSCRIBE !== 'false';
    this.updatesSubscribeEnabled = deps.updatesSubscribeEnabled !== undefined
      ? Boolean(deps.updatesSubscribeEnabled)
      : process.env.ROANUZ_UPDATES_SUBSCRIBE !== 'false';
    this.baseUrl = String(
      deps.baseUrl ||
      process.env.ROANUZ_WS_URL ||
      'wss://socket.sports.roanuz.com/v5/websocket/'
    ).replace(/\/?$/, '/');
    this.namespace = deps.namespace || '/cricket';

    // Try Engine.IO v4 first; auto-fallback to v3 if the server rejects v4
    this.eioCandidates = [4, 3];
    this.eioIndex = 0;
    this.activeEioVersion = null;

    this.ws = null;
    this.connected = false;
    this.connecting = false;
    this.namespaceConnected = false;
    this.stopped = false;

    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.pingIntervalMs = 25000;
    this.pendingBinaryEvent = null;

    this.subscribedMatches = new Set();           // desired live + pre-toss matchKeys
    this.restSubscribedMatches = new Set();       // matchKeys registered via POST /subscribe/ (web_socket)
    this.webhookSubscribedMatches = new Set();    // matchKeys registered via POST /subscribe/ (web_hook)
    this.webhookUpdatesSubscribedMatches = new Set(); // matchKeys registered via POST /updates-subscribe/ (web_hook)
    this.joinedMatches = new Set();               // matchKeys confirmed by on_match_joined
    this.lastWebhookSubscribeError = null;
    this.lastUpdateByMatch = new Map();     // matchKey -> timestampMs
    this.lastUpdateAt = 0;
    this.lastError = null;
    this.updateCount = 0;
    this.connectCount = 0;

    this.onMatchUpdate = null;
  }

  setMatchUpdateHandler(handler) {
    this.onMatchUpdate = typeof handler === 'function' ? handler : null;
  }

  _buildSocketUrl(eioVersion) {
    const sep = this.baseUrl.includes('?') ? '&' : '?';
    return `${this.baseUrl}${sep}EIO=${eioVersion}&transport=websocket`;
  }

  _clearTimers() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  start() {
    if (!this.enabled) {
      console.log('[RoanuzWS] Disabled via ROANUZ_WS_ENABLED=false');
      return;
    }
    this.stopped = false;
    if (this.connected || this.connecting) return;
    this._connect();
  }

  stop() {
    this.stopped = true;
    this._clearTimers();
    this.connected = false;
    this.connecting = false;
    this.namespaceConnected = false;
    this.joinedMatches.clear();
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch (_) {}
      this.ws = null;
    }
  }

  _scheduleReconnect(tryNextEio = false) {
    if (this.stopped || !this.enabled) return;
    if (tryNextEio && this.eioCandidates.length > 1) {
      this.eioIndex = (this.eioIndex + 1) % this.eioCandidates.length;
    }
    if (this.reconnectTimer) return;
    const baseDelay = Math.min(30000, 1000 * Math.pow(1.6, Math.min(this.reconnectAttempts, 8)));
    const delay = Math.round(baseDelay + Math.random() * 400);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref();
  }

  _connect() {
    if (this.stopped || !this.enabled || this.connecting) return;
    this.connecting = true;
    this.namespaceConnected = false;
    this.pendingBinaryEvent = null;
    this.joinedMatches.clear();

    const eioVersion = this.eioCandidates[this.eioIndex];
    const url = this._buildSocketUrl(eioVersion);
    let openedOnce = false;
    let rotatedForSocket = false;

    let socket;
    try {
      socket = new this.WebSocketImpl(url, { handshakeTimeout: 8000 });
      this.ws = socket;
    } catch (err) {
      this.connecting = false;
      this.lastError = err.message;
      this._scheduleReconnect(true);
      return;
    }

    socket.on('open', () => {
      openedOnce = true;
      this.connecting = false;
      this.connected = true;
      this.activeEioVersion = eioVersion;
      this.reconnectAttempts = 0;
      this.connectCount += 1;
      this.lastError = null;
      console.log(`[RoanuzWS] ⚡ Connected to Roanuz WebSocket (EIO=${eioVersion}) at ${this.baseUrl}`);
    });

    socket.on('message', (data, isBinary) => {
      this._handleFrame(data, isBinary);
    });

    socket.on('unexpected-response', (_req, res) => {
      this.lastError = `HTTP ${res?.statusCode || 'unknown'} on EIO=${eioVersion} handshake`;
      console.warn(`[RoanuzWS] ⚠️ Handshake rejected (${this.lastError}). Trying fallback EIO version...`);
      this.connecting = false;
      this.connected = false;
      rotatedForSocket = true;
      this._scheduleReconnect(true);
      try { socket.terminate(); } catch (_) {}
    });

    socket.on('error', (err) => {
      this.lastError = err?.message || 'WebSocket error';
      if (!openedOnce) {
        console.warn(`[RoanuzWS] ⚠️ Connection error (EIO=${eioVersion}): ${this.lastError}`);
      }
    });

    socket.on('close', (code) => {
      const wasConnected = this.connected;
      this.connecting = false;
      this.connected = false;
      this.namespaceConnected = false;
      this.joinedMatches.clear();
      this.pendingBinaryEvent = null;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (wasConnected) {
        console.warn(`[RoanuzWS] 🔌 Disconnected (code=${code}). Reconnecting with REST fallback active...`);
      }
      if (!rotatedForSocket) {
        this._scheduleReconnect(!openedOnce);
      }
    });
  }

  _sendRaw(frame) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(frame);
      return true;
    } catch (_) {
      return false;
    }
  }

  _emitEvent(eventName, payload) {
    if (!this.namespaceConnected) return false;
    const prefix = this.namespace && this.namespace !== '/' ? `${this.namespace},` : '';
    return this._sendRaw(`42${prefix}${JSON.stringify([eventName, payload])}`);
  }

  _handleFrame(rawData, isBinary = false) {
    // Handle binary attachment frame following a Socket.IO '5' header
    if (isBinary || (Buffer.isBuffer(rawData) && rawData.length > 0 && rawData[0] === 0x04)) {
      const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
      const attachment = buf.length > 0 && buf[0] === 0x04 ? buf.subarray(1) : buf;
      if (this.pendingBinaryEvent) {
        this.pendingBinaryEvent.buffers.push(attachment);
        if (this.pendingBinaryEvent.buffers.length >= this.pendingBinaryEvent.expected) {
          const completed = this.pendingBinaryEvent;
          this.pendingBinaryEvent = null;
          const hydrated = injectBinaryAttachments(completed.data, completed.buffers);
          this._handleSocketIOEvent(hydrated);
        }
      }
      return;
    }

    const text = Buffer.isBuffer(rawData) ? rawData.toString('utf8') : String(rawData || '');
    if (!text) return;

    const eioType = text[0];
    const body = text.slice(1);

    if (eioType === '0') {
      // Engine.IO OPEN
      try {
        const meta = JSON.parse(body);
        if (Number(meta.pingInterval) > 0) {
          this.pingIntervalMs = Number(meta.pingInterval);
        }
      } catch (_) {}

      // Start client-initiated ping for Engine.IO v3 (v4 server pings client instead)
      if (this.pingTimer) clearInterval(this.pingTimer);
      if (this.activeEioVersion === 3) {
        this.pingTimer = setInterval(() => this._sendRaw('2'), Math.max(5000, this.pingIntervalMs));
        if (typeof this.pingTimer.unref === 'function') this.pingTimer.unref();
      }

      // Connect to /cricket namespace
      if (this.namespace && this.namespace !== '/') {
        this._sendRaw(`40${this.namespace}`);
      } else {
        this.namespaceConnected = true;
        this._resubscribeAll();
      }
      return;
    }

    if (eioType === '2') {
      // Server ping -> respond with pong
      this._sendRaw('3');
      return;
    }

    if (eioType === '3') {
      // Pong acknowledged
      return;
    }

    if (eioType === '4') {
      const pkt = parseSocketIOPacket(body);
      if (!pkt) return;
      if (pkt.namespace && this.namespace && pkt.namespace !== this.namespace && pkt.namespace !== '/') {
        return;
      }

      if (pkt.sioType === '0') {
        // Namespace CONNECT ACK
        this.namespaceConnected = true;
        console.log(`[RoanuzWS] ✅ Joined namespace ${this.namespace}. Subscribing ${this.subscribedMatches.size} live match(es)...`);
        this._resubscribeAll();
        return;
      }

      if (pkt.sioType === '4') {
        this.lastError = typeof pkt.data === 'object' ? JSON.stringify(pkt.data) : body;
        console.warn(`[RoanuzWS] ⚠️ Namespace error: ${this.lastError}`);
        return;
      }

      if (pkt.sioType === '5' && pkt.attachments > 0 && Array.isArray(pkt.data)) {
        this.pendingBinaryEvent = {
          expected: pkt.attachments,
          data: pkt.data,
          buffers: [],
        };
        return;
      }

      if (pkt.sioType === '2' && Array.isArray(pkt.data)) {
        this._handleSocketIOEvent(pkt.data);
      }
    }
  }

  _handleSocketIOEvent(eventTuple) {
    if (!Array.isArray(eventTuple) || eventTuple.length === 0) return;
    const [eventName, rawPayload] = eventTuple;

    if (eventName === 'on_match_joined') {
      let info = rawPayload;
      try { info = decodeRoanuzPayload(rawPayload); } catch (_) {}
      const key = info?.key || info?.match_key || (typeof rawPayload === 'string' ? rawPayload : null);
      if (key) {
        this.joinedMatches.add(String(key));
        console.log(`[RoanuzWS] 🎯 Subscribed live room: ${key}`);
      }
      return;
    }

    if (eventName === 'on_error') {
      let errObj = rawPayload;
      try { errObj = decodeRoanuzPayload(rawPayload); } catch (_) {}
      this.lastError = typeof errObj === 'object' ? JSON.stringify(errObj) : String(errObj);
      console.warn(`[RoanuzWS] ⚠️ Server error event: ${this.lastError}`);
      const errStr = this.lastError.toLowerCase();
      if (errStr.includes('token') || errStr.includes('auth') || errStr.includes('401')) {
        this.client.getAuthToken(true)
          .then(() => this._resubscribeAll())
          .catch(() => {});
      }
      return;
    }

    if (eventName === 'on_match_update') {
      try {
        const decoded = decodeRoanuzPayload(rawPayload);
        const matchData = unwrapRoanuzMatchData(decoded);
        if (!matchData || !matchData.key) return;
        const key = String(matchData.key);
        const now = Date.now();
        this.lastUpdateAt = now;
        this.lastUpdateByMatch.set(key, now);
        this.updateCount += 1;

        if (this.onMatchUpdate) {
          Promise.resolve(this.onMatchUpdate(matchData, 'websocket')).catch((err) => {
            console.warn(`[RoanuzWS] Update handler error for ${key}:`, err.message);
          });
        }
      } catch (err) {
        this.lastError = `decode_error: ${err.message}`;
        console.warn('[RoanuzWS] Failed to decode on_match_update payload:', err.message);
      }
    }
  }

  async _ensureRestSubscribe(matchKey) {
    if (this.restSubscribedMatches.has(matchKey)) return true;
    if (typeof this.client?.subscribeMatch !== 'function') return false;
    try {
      await this.client.subscribeMatch(matchKey, 'web_socket');
      this.restSubscribedMatches.add(matchKey);
      return true;
    } catch (err) {
      // Idempotent / plan-limited fallback: socket room join may still succeed
      console.warn(`[RoanuzWS] ⚠️ REST subscribe(${matchKey}, web_socket) note: ${err.message}`);
      return false;
    }
  }

  async _joinMatchRoom(matchKey) {
    if (!this.connected || !this.namespaceConnected) return false;
    try {
      const token = await this.client.getAuthToken();
      if (!token) return false;
      this._ensureRestSubscribe(matchKey).catch(() => {});
      return this._emitEvent('connect_to_match', {
        token,
        match_key: matchKey,
      });
    } catch (err) {
      this.lastError = err.message;
      return false;
    }
  }

  _resubscribeAll() {
    for (const matchKey of this.subscribedMatches) {
      this._joinMatchRoom(matchKey).catch(() => {});
    }
  }

  async ensureWebhookSubscribe(matchKey) {
    if (!this.webhookEnabled || !matchKey) return false;
    const key = String(matchKey);
    let ok = false;

    if (!this.webhookSubscribedMatches.has(key) && typeof this.client?.subscribeMatch === 'function') {
      try {
        await this.client.subscribeMatch(key, 'web_hook');
        this.webhookSubscribedMatches.add(key);
        this.lastWebhookSubscribeError = null;
        console.log(`[RoanuzPush] 🔔 Subscribed webhook push for match: ${key}`);
        ok = true;
      } catch (err) {
        this.lastWebhookSubscribeError = err.message;
        console.warn(`[RoanuzPush] ⚠️ REST subscribe(${key}, web_hook) note: ${err.message}`);
      }
    } else if (this.webhookSubscribedMatches.has(key)) {
      ok = true;
    }

    if (
      this.updatesSubscribeEnabled &&
      !this.webhookUpdatesSubscribedMatches.has(key) &&
      typeof this.client?.subscribeMatchUpdates === 'function'
    ) {
      try {
        await this.client.subscribeMatchUpdates(key, 'web_hook');
        this.webhookUpdatesSubscribedMatches.add(key);
      } catch (_) {
        // Optional higher-tier endpoint; silently ignore if not enabled on plan
      }
    }

    return ok;
  }

  async unsubscribeFinishedMatch(matchKey) {
    if (!matchKey) return false;
    const key = String(matchKey);
    const wasWebhookSub = this.webhookSubscribedMatches.has(key);
    this.subscribedMatches.delete(key);
    this.joinedMatches.delete(key);
    this.restSubscribedMatches.delete(key);
    this.webhookSubscribedMatches.delete(key);
    this.webhookUpdatesSubscribedMatches.delete(key);

    if (wasWebhookSub && typeof this.client?.unsubscribeMatch === 'function') {
      try {
        await this.client.unsubscribeMatch(key, 'web_hook');
        console.log(`[RoanuzPush] 🔕 Unsubscribed completed match webhook: ${key}`);
        return true;
      } catch (err) {
        console.warn(`[RoanuzPush] ⚠️ Unsubscribe(${key}, web_hook) note: ${err.message}`);
      }
    }
    return false;
  }

  /**
   * Synchronize the desired live + pre-toss match subscriptions with BOTH:
   *  - Roanuz Webhook Push (`POST /match/{key}/subscribe/` with `method: 'web_hook'`) — primary lowest-latency
   *  - Roanuz WebSocket Push (`connect_to_match`) — instant backup stream
   */
  syncSubscriptions(matchKeys = []) {
    if (!this.enabled && !this.webhookEnabled) return;
    const nextSet = new Set(matchKeys.filter(Boolean).map((k) => String(k)));

    // Remove finished matches from tracking & cleanly unsubscribe webhooks
    for (const prevKey of Array.from(this.subscribedMatches)) {
      if (!nextSet.has(prevKey)) {
        this.unsubscribeFinishedMatch(prevKey).catch(() => {});
      }
    }

    // Add newly live / pre-toss matches: trigger webhook push independently of WS state
    let added = false;
    for (const key of nextSet) {
      if (this.webhookEnabled && !this.webhookSubscribedMatches.has(key)) {
        this.ensureWebhookSubscribe(key).catch(() => {});
      }
      if (!this.subscribedMatches.has(key)) {
        this.subscribedMatches.add(key);
        added = true;
        if (this.enabled && this.connected && this.namespaceConnected) {
          this._joinMatchRoom(key).catch(() => {});
        }
      } else if (this.enabled && this.connected && this.namespaceConnected && !this.joinedMatches.has(key)) {
        this._joinMatchRoom(key).catch(() => {});
      }
    }

    if (this.enabled && (nextSet.size > 0 || added) && !this.connected && !this.connecting) {
      this.start();
    }
  }

  /**
   * Returns true if this match received a real Roanuz WebSocket push within `maxAgeMs`.
   */
  isMatchFresh(matchKey, maxAgeMs = Number(process.env.ROANUZ_WS_HEALTHY_MS || 15000)) {
    if (!this.connected || !matchKey) return false;
    const ts = this.lastUpdateByMatch.get(String(matchKey)) || 0;
    return ts > 0 && (Date.now() - ts) <= maxAgeMs;
  }

  getStatus() {
    return {
      enabled: this.enabled,
      url: this.baseUrl,
      connected: this.connected,
      namespaceConnected: this.namespaceConnected,
      eioVersion: this.activeEioVersion,
      subscribedCount: this.subscribedMatches.size,
      joinedCount: this.joinedMatches.size,
      webhookSubscribeEnabled: this.webhookEnabled,
      webhookSubscribedCount: this.webhookSubscribedMatches.size,
      webhookSubscribedMatches: Array.from(this.webhookSubscribedMatches),
      lastWebhookSubscribeError: this.lastWebhookSubscribeError,
      subscribedMatches: Array.from(this.subscribedMatches),
      joinedMatches: Array.from(this.joinedMatches),
      updateCount: this.updateCount,
      connectCount: this.connectCount,
      lastUpdateAt: this.lastUpdateAt ? new Date(this.lastUpdateAt).toISOString() : null,
      lastError: this.lastError,
    };
  }
}

module.exports = new RoanuzWebsocketService();
module.exports.RoanuzWebsocketService = RoanuzWebsocketService;
module.exports.decodeRoanuzPayload = decodeRoanuzPayload;
module.exports.unwrapRoanuzMatchData = unwrapRoanuzMatchData;
module.exports.parseSocketIOPacket = parseSocketIOPacket;
