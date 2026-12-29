const WebSocket = require("ws");
const Match = require("../models/Match");
const MarketOdds = require("../models/MarketOdds");
const OddsMarket = require("../models/OddsMarket");
const oddsApiRest = require("./oddsApiRest");
const { shouldIncludeFixture, isTestMatchFormat } = require("./fixtureFilter");
const fancyMarketsService = require("./fancyMarketsService");
const {
  selectAccurateMatchOddsMarket,
  extractRunnerDepthFromQuote,
  formatLiquidityVolume,
  resolveBetfairFancyMeta,
} = require("./oddspapiCricketCatalog");
const {
  computeLimitedOversWinProb,
  snapToBetfairTick,
  tickForPrice,
} = require("./matchWinProbability");
const oddsSyncEngine = require("./oddsSyncEngine");
const {
  validateMatchOddsBook,
  detectWinningStageFromScore,
  normalizeWinningStageBook,
  deriveBookmaker,
} = require("./oddsValidator");
require("dotenv").config();

// ─── Configuration ─────────────────────────────────────────────────────────────

const API_KEY = process.env.ODDS_API_KEY || "47867a6c1b58b5b0c53fdf6fe4fed924";
const WS_BASE_URL = "wss://v5.oddspapi.io/ws";
const SPORT = "cricket";
const MARKETS = "h2h";
const CHANNELS = "odds,scores,status";
// Bookmaker targets are filtered here if needed, but the WS url might fetch all.
// The user noted: "Your current code targets betfair-ex (exchange) and pinnacle. On odds-api.io, the equivalent would be Betfair Exchange and Pinnacle. I'll use odds-api.io's naming convention."
// However, the internal API keys for these are typically betfair_ex and bet365.
const BOOKMAKERS = ["betfair-ex", "betfair_ex", "pinnacle"];
const STALE_TIMEOUT_MS = 60 * 60 * 1000; // 60 minutes — cricket natural pauses (innings breaks ~30-45 min, rain delays)

/**
 * Derive guarded Bookmaker odds from validated exchange best back/lay prices
 * using probability-space margin (`BM_MARGIN`) and end-game guard (`BM_MIN_FAV_PRICE`).
 * Returns `bmStatus: 'SUSPENDED'` with null prices whenever the book is one-sided,
 * invalid, inverted, or fav best back <= BM_MIN_FAV_PRICE.
 */
function computeBookmakerOdds({
  teamABack,
  teamALay,
  teamBBack,
  teamBLay,
  drawBack = null,
  drawLay = null,
  isTestMatch = false,
  cfg = {},
}) {
  const numOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const aB = numOrNull(teamABack);
  const aL = numOrNull(teamALay);
  const bB = numOrNull(teamBBack);
  const bL = numOrNull(teamBLay);
  const dB = numOrNull(drawBack);
  const dL = numOrNull(drawLay);

  if (!isTestMatch) {
    const isAFav = (aB && bB) ? (aB <= bB) : Boolean(aB && !bB);
    const fav = isAFav ? { back: aB, lay: aL } : { back: bB, lay: bL };
    const dog = isAFav ? { back: bB, lay: bL } : { back: aB, lay: aL };
    const res = deriveBookmaker(fav, dog, cfg);

    if (res.status !== 'OPEN') {
      return {
        bmBackA: null,
        bmLayA: null,
        bmBackB: null,
        bmLayB: null,
        bmBackDraw: null,
        bmLayDraw: null,
        bmStatus: 'SUSPENDED',
        bmReason: res.reason,
      };
    }

    return {
      bmBackA: isAFav ? res.fav.back : res.dog.back,
      bmLayA: isAFav ? res.fav.lay : res.dog.lay,
      bmBackB: isAFav ? res.dog.back : res.fav.back,
      bmLayB: isAFav ? res.dog.lay : res.fav.lay,
      bmBackDraw: null,
      bmLayDraw: null,
      bmStatus: 'OPEN',
      bmReason: null,
    };
  }

  // 3-way Test match runner pricing with strict range & ordering guards
  const validPair = (b, l) =>
    Boolean(b && l && b >= 1.01 && b <= 1000 && l >= 1.01 && l <= 1000 && b < l);
  if (!validPair(aB, aL) || !validPair(bB, bL) || (dB && dL && !validPair(dB, dL))) {
    return {
      bmBackA: null,
      bmLayA: null,
      bmBackB: null,
      bmLayB: null,
      bmBackDraw: null,
      bmLayDraw: null,
      bmStatus: 'SUSPENDED',
      bmReason: 'invalid test book',
    };
  }
  return {
    bmBackA: Number(aB.toFixed(2)),
    bmLayA: Number(aL.toFixed(2)),
    bmBackB: Number(bB.toFixed(2)),
    bmLayB: Number(bL.toFixed(2)),
    bmBackDraw: dB ? Number(dB.toFixed(2)) : null,
    bmLayDraw: dL ? Number(dL.toFixed(2)) : null,
    bmStatus: 'OPEN',
    bmReason: null,
  };
}

class OddsApiLiveService {
  constructor() {
    this.ws = null;
    this.io = null;

    // Resume state
    this.lastSeq = null;

    // Reconnect
    this.reconnectAttempts = 0;
    this.maxReconnectDelay = 30000;
    this.reconnectTimer = null;
    this.isConnecting = false;

    // Fixture mapping: eventId → primary DB matchId, and eventId → Set of all linked DB matchIds
    this.eventToMatchId = new Map();
    this.eventToMatchIds = new Map();
    // eventId → fixture metadata (home, away, etc.)
    this.eventMetadata = new Map();
    // WS first-tick REST seed tracking & heartbeat state
    this.wsSeededEvents = new Set();
    this.wsHeartbeatInterval = null;
    this.lastWsMessageAt = 0;

    // Persistent raw odds storage per event: eventId -> { [bookmaker]: { [quoteKey]: quote } }
    // Enables continuous delta accumulation so single-runner WebSocket updates never get dropped
    this.eventQuotes = new Map();

    // Cached needsSwap per matchId to prevent DB queries on every tick
    this.swapCache = new Map();

    // Throttle for score-driven synthetic odds refreshes
    this.syntheticSyncTimes = new Map();

    // Tracks latest real external exchange/bookmaker timestamp per matchId
    this.lastExchangeQuoteAt = new Map();

    // Odds cache: DB matchId → latest odds payload (for dedup)
    this.oddsCache = new Map();

    // Batched DB write queue: DB matchId → update payload
    this.writeQueue = new Map();
    this.writeInterval = null;
    this.computeBookmakerOdds = computeBookmakerOdds;

    // Stale check interval
    this.staleCheckInterval = null;

    // Soft-delete grace period tracking: eventId → setTimeout handle
    this.deletedGraceTimers = new Map();

    // Live "BALL CHALOO!!" (bowler ready / exchange ball-in-play suspension) state per matchId
    this.ballChalooState = new Map();
    this.lastUnchangedFancyAt = new Map();

    // High-frequency WS flood guards & zero-latency serialization
    this.dbMatchCache = new Map();       // matchId -> { doc, fetchedAt }
    this.eventQueues = new Map();        // eventId -> Promise chain
    this.lastDepthEmitAt = new Map();    // matchId -> timestamp of last depth-only emit
    this.lastFancyTriggerAt = new Map(); // matchId -> timestamp of last Fancy recalc on price change
    this.lastOpenBetMatchAt = new Map(); // matchId -> timestamp of last in-tick open-bet check
    this.apiKeyInvalid = false;
    this.apiKeyError = null;
  }

  _enqueueEventTask(eventId, fn) {
    const key = String(eventId || 'default');
    const prev = this.eventQueues.get(key) || Promise.resolve();
    const next = prev
      .then(() => fn())
      .catch((err) => {
        console.warn(`[OddsApiLive] Event queue task error (${key}):`, err?.message || err);
      });
    const tracked = next.finally(() => {
      if (this.eventQueues.get(key) === tracked) {
        this.eventQueues.delete(key);
      }
    });
    this.eventQueues.set(key, tracked);
    return tracked;
  }

  async _getCachedDbMatch(matchId) {
    const sid = String(matchId || '');
    if (!sid) return null;
    const now = Date.now();
    const cached = this.dbMatchCache.get(sid);
    if (cached && now - cached.fetchedAt < 5000) {
      return cached.doc;
    }
    if (Match.db?.readyState !== 1 && !Object.prototype.hasOwnProperty.call(Match, 'findOne')) {
      return null;
    }
    try {
      const q = Match.findOne({ matchId: sid });
      const doc = q && typeof q.lean === 'function' ? await q.lean() : await q;
      this.dbMatchCache.set(sid, { doc: doc || null, fetchedAt: now });
      if (this.dbMatchCache.size > 200) {
        const oldest = this.dbMatchCache.keys().next().value;
        this.dbMatchCache.delete(oldest);
      }
      return doc || null;
    } catch (_) {
      return cached?.doc || null;
    }
  }

  isBallChalooActive(matchId) {
    if (!matchId) return false;
    const sid = String(matchId);
    const altId = sid.startsWith("id") ? sid.replace(/^id/, "") : ("id" + sid);
    return Boolean(this.ballChalooState.get(sid)?.active || this.ballChalooState.get(altId)?.active);
  }

  clearBallChaloo(matchId, { emit = true, reason = "delivery_completed" } = {}) {
    if (!matchId) return false;
    const sid = String(matchId);
    const altId = sid.startsWith("id") ? sid.replace(/^id/, "") : ("id" + sid);
    const entry = this.ballChalooState.get(sid) || this.ballChalooState.get(altId);
    if (!entry || !entry.active) return false;

    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    this.ballChalooState.set(sid, { active: false, since: Date.now(), timer: null });
    this.ballChalooState.set(altId, { active: false, since: Date.now(), timer: null });

    for (const id of [sid, altId]) {
      const cached = this.oddsCache.get(id);
      if (cached) {
        this.oddsCache.set(id, { ...cached, ballChaloo: false, bookmakerMarketStatus: "OPEN" });
      }
    }

    if (Match.db?.readyState === 1) {
      Match.updateMany(
        { $or: [{ matchId: sid }, { matchId: altId }, { roanuzMatchKey: sid }, { roanuzMatchKey: altId }] },
        { $set: { ballChaloo: false, ballChalooAt: null, bookmakerMarketStatus: "OPEN" } }
      ).catch(() => {});
    }

    if (emit && this.io) {
      for (const id of [sid, altId]) {
        this.io.emit("ball_event_update", {
          matchId: id,
          event: "",
          speakText: "",
          audioClip: "",
          ballChaloo: false,
          reason,
          emittedAt: Date.now(),
        });
        this.io.emit("market_odds_update", {
          matchId: id,
          bookmakerMarketStatus: "OPEN",
          ballChaloo: false,
          updatedAt: new Date(),
        });
      }
      fancyMarketsService.processLiveMarkets({
        matchId: sid,
        io: this.io,
        isLive: true,
        ballChaloo: false,
      });
    }
    return true;
  }

  init(io) {
    if (!API_KEY) {
      console.error("[OddsApiLive] ❌ Missing ODDS_API_KEY in environment");
      return;
    }

    this.io = io;
    this.writeInterval = setInterval(() => this.flushWriteQueue(), 1000);
    this.staleCheckInterval = setInterval(() => this.checkStaleOdds(), 60000); // Check every 60s
    this.restPollInterval = setInterval(() => this.pollLinkedFixtures(), 10000); // 10s — keep live exchange odds & depth fresh
    this.upcomingPollInterval = setInterval(
      () => this.pollUpcomingFixtures(),
      5 * 60 * 1000,
    );
    this.wsHeartbeatInterval = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (this.lastWsMessageAt > 0 && Date.now() - this.lastWsMessageAt > 50000) {
        console.warn("[OddsApiLive] ⚠️ WebSocket silent >50s — recycling stale connection...");
        try {
          this.ws.terminate();
        } catch (e) {}
        return;
      }
      try {
        this.ws.ping();
      } catch (e) {}
    }, 25000);
    // Real-time matching engine for open bets (checked every 2.5s)
    const { checkAndMatchOpenBets } = require('./openBetMatcher');
    this.openBetsMatcherInterval = setInterval(async () => {
      try {
        const Bet = require('../models/Bet');
        const openBetMatchIds = await Bet.distinct('matchId', { status: { $in: ['OPEN', 'open', 'unmatched'] } });
        for (const mId of openBetMatchIds) {
          const cleanMId = String(mId).replace(/^id/, '');
          const altMId = `id${cleanMId}`;
          const liveCached =
            this.oddsCache.get(mId) ||
            this.oddsCache.get(cleanMId) ||
            this.oddsCache.get(altMId) ||
            null;
          await checkAndMatchOpenBets(mId, this.io, liveCached ? {
            ...liveCached,
            matchId: mId,
            backOddsA: liveCached.teamABack,
            layOddsA: liveCached.teamALay,
            backOddsB: liveCached.teamBBack,
            layOddsB: liveCached.teamBLay,
            marketStatus: liveCached.marketStatus,
            bookmakerMarketStatus: liveCached.bookmakerMarketStatus,
            ballChaloo: liveCached.ballChaloo,
          } : null);
        }
      } catch (e) { }
    }, 2500);

    console.log("[OddsApiLive] 🚀 Initializing odds-api.io v3 integration...");
    this.connect();
    this.recoverLinkedFixtures();
  }

  connect() {
    if (this.isConnecting) return;
    this.isConnecting = true;
    console.log("[OddsApiLive] 🔌 Connecting to WebSocket...");
    try {
      this.ws = new WebSocket(WS_BASE_URL, { handshakeTimeout: 10000 });
    } catch (err) {
      console.error("[OddsApiLive] ❌ WebSocket creation failed:", err.message);
      this.isConnecting = false;
      this.scheduleReconnect();


      return;
    }

    this.ws.on("open", () => {
      console.log("[OddsApiLive] ✅ WebSocket connected. Authenticating...");
      this.isConnecting = false;
      this.lastWsMessageAt = Date.now();
      const loginPayload = {
        type: "login",
        apiKey: API_KEY,
        channels: ["fixtures", "odds", "scores", "status"],
        sportIds: [27],
        bookmakers: ["betfair-ex", "pinnacle"],
        receiveType: "json",
      };
      if (this.lastSeq) loginPayload.serverEpoch = this.lastSeq;
      this.ws.send(JSON.stringify(loginPayload));
    });

    this.ws.on("pong", () => {
      this.lastWsMessageAt = Date.now();
    });

    this.ws.on("message", (raw) => {
      this.lastWsMessageAt = Date.now();
      try {
        const str = raw.toString();
        const lines = str.split("\n").filter((l) => l.trim());
        for (const line of lines) {
          try {
            const msg = JSON.parse(line);
            this.handleMessage(msg);
          } catch (err) {
            console.error("[OddsApiLive] ❌ Message parse error:", err.message);
          }
        }
      } catch (err) { }
    });

    this.ws.on("close", (code) => {
      this.isConnecting = false;
      console.warn("[OddsApiLive] ⚠️ WebSocket closed (code: " + code + ")");
      this.scheduleReconnect();
    });

    this.ws.on("error", (err) => {
      this.isConnecting = false;
      console.error("[OddsApiLive] ❌ WebSocket error:", err.message);
    });
  }

  scheduleReconnect() {
    if (this.reconnectTimer) return;

    const baseDelay = Math.min(
      Math.pow(2, this.reconnectAttempts) * 1000,
      this.maxReconnectDelay,
    );
    const delay = this.apiKeyInvalid ? Math.max(baseDelay, 60000) : baseDelay;
    this.reconnectAttempts++;

    console.log(
      `[OddsApiLive] 🔄 Reconnecting in ${(delay / 1000).toFixed(1)}s (attempt ${this.reconnectAttempts})...`,
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  handleMessage(msg) {
    if (msg.serverEpoch) this.lastSeq = msg.serverEpoch;

    // 1. Handle system message types
    if (msg.type === "error") {
      const errMsg = String(msg.message || msg.error || "Unknown WebSocket error");
      if (msg.error === "login_failed" || /apikey|api key|inactive|unauthorized/i.test(errMsg)) {
        if (!this.apiKeyInvalid) {
          console.error(`[OddsApiLive] ❌ WebSocket auth rejected: ${errMsg}`);
        }
        this.apiKeyInvalid = true;
        this.apiKeyError = errMsg;
      } else {
        console.warn(`[OddsApiLive] ⚠️ WebSocket server error: ${errMsg}`);
      }
      return;
    }
    if (msg.type === "login_ok") {
      this.reconnectAttempts = 0;
      this.apiKeyInvalid = false;
      this.apiKeyError = null;
      console.log(
        "[OddsApiLive] ✅ Received login_ok. Triggering bootstrap...",
      );
      this.bootstrapUpcomingFixtures();
      return;
    }
    if (msg.type === "snapshot_required") {
      console.warn("[OddsApiLive] 🔄 Resync required.");
      this.lastSeq = null;
      if (this.ws) this.ws.close();
      return;
    }
    if (msg.type === "deleted" || msg.channel === "deleted") {
      this.handleDeleted(msg.payload || msg);
      return;
    }

    // 2. Route by channel (oddspapi WS sends { channel: "odds", type: "UPDATE", payload: {...} })
    const channel = msg.channel || msg.type;
    switch (channel) {
      case "odds":
        this.handleOddsData(msg);
        break;
      case "fixtures":
        this.storeFixtureMetadata(msg.payload || msg);
        break;
      case "scores":
        this.handleScoreUpdate(msg.payload || msg);
        break;
      case "status":
        this.handleStatusUpdate(msg.payload || msg);
        break;
      default:
        // Fallback: if type is UPDATE with odds payload
        if (msg.payload && msg.payload.odds) {
          this.handleOddsData(msg);
        }
        break;
    }
  }

  async bootstrapUpcomingFixtures() {
    console.log("[OddsApiLive] 📅 Bootstrapping upcoming + live fixtures...");
    try {
      // ✅ FIX 1: Include LIVE matches in bootstrap — not just upcoming.
      // When server restarts mid-match, live matches are already status='live' in DB
      // and were never bootstrapped, so they never get linked to an oddsApi eventId.
      const activeMatches = await Match.find({
        status: { $in: ["upcoming", "live"] },
      });
      if (activeMatches.length === 0) return;

      const datesToFetch = new Set();
      // Fetch yesterday (-1), today (0), and tomorrow (+1, within <2 days out)
      for (let i = -1; i <= 1; i++) {
        const d = new Date(Date.now() + i * 24 * 60 * 60 * 1000);
        datesToFetch.add(d.toISOString().split("T")[0]);
      }
      // Also include start dates of active matches (e.g. live multi-day Test matches)
      for (const match of activeMatches) {
        if (match.status === 'live' && match.startTime) {
          const d = new Date(match.startTime);
          datesToFetch.add(d.toISOString().split("T")[0]);
        }
      }
      const dates = Array.from(datesToFetch);

      // Also try live fixtures endpoint to capture in-play events
      let liveFixtures = [];
      try {
        const liveData = await oddsApiRest.getFixturesLive();
        if (liveData && Array.isArray(liveData)) liveFixtures = liveData;
      } catch (err) {
        console.warn(
          "[OddsApiLive] ⚠️ Could not fetch live fixtures:",
          err.message,
        );
      }

      let totalLinked = 0;

      // Process live fixtures first (highest priority)
      for (const fixture of liveFixtures) {
        if (!shouldIncludeFixture(fixture)) continue;
        this.storeFixtureMetadata(fixture);
        const matchId = await this.linkEventToMatch(
          fixture.fixtureId || fixture.id,
        );
        if (matchId) {
          totalLinked++;
          try {
            const oddsData = await oddsApiRest.getFixtureOdds(
              fixture.fixtureId || fixture.id,
              BOOKMAKERS,
            );
            if (oddsData) {
              const dataArray = Array.isArray(oddsData) ? oddsData : [oddsData];
              for (const odd of dataArray) {
                await this.processOddsForEvent(odd, { isFullSnapshot: true });
              }
            }
          } catch (err) { }
        }
      }

      // Process date-based upcoming fixtures
      for (const dateStr of dates) {
        try {
          const fixtures = await oddsApiRest.getFixturesForDate(dateStr);
          if (fixtures && Array.isArray(fixtures)) {
            for (const fixture of fixtures) {
              if (!shouldIncludeFixture(fixture)) continue;
              this.storeFixtureMetadata(fixture);
              const matchId = await this.linkEventToMatch(
                fixture.fixtureId || fixture.id,
              );
              if (matchId) {
                totalLinked++;
                try {
                  const oddsData = await oddsApiRest.getFixtureOdds(
                    fixture.fixtureId || fixture.id,
                    BOOKMAKERS,
                  );
                  if (oddsData) {
                    const dataArray = Array.isArray(oddsData)
                      ? oddsData
                      : [oddsData];
                    for (const odd of dataArray) {
                      await this.processOddsForEvent(odd, { isFullSnapshot: true });
                    }
                  }
                } catch (err) { }
              }
            }
          }
        } catch (err) { }
      }
      // Log any active DB matches that still couldn't be linked (not on this API)
      const unlinkedActive = activeMatches.filter(
        (m) => !this.isMatchIdLinked(m.matchId),
      );
      if (unlinkedActive.length > 0) {
        console.warn(
          `[OddsApiLive] ⚠️ ${unlinkedActive.length} match(es) NOT found on odds API (no odds coverage):`,
          unlinkedActive
            .map((m) => `${m.teamA} v ${m.teamB} [${m.status}]`)
            .join(", "),
        );
      }
      console.log(
        `[OddsApiLive] 📅 Bootstrap complete: ${totalLinked} fixtures linked.`,
      );
    } catch (err) {
      console.error("[OddsApiLive] ❌ Bootstrap failed:", err.message);
    }
  }

  addEventMatchLink(eventId, matchId, { primary = false } = {}) {
    if (!eventId || !matchId) return [];
    const eKey = String(eventId);
    const mKey = String(matchId);
    if (!this.eventToMatchIds.has(eKey)) {
      this.eventToMatchIds.set(eKey, new Set());
    }
    this.eventToMatchIds.get(eKey).add(mKey);
    if (primary || !this.eventToMatchId.has(eKey)) {
      this.eventToMatchId.set(eKey, mKey);
    }
    return Array.from(this.eventToMatchIds.get(eKey));
  }

  getLinkedMatchIds(eventId) {
    if (!eventId) return [];
    const eKey = String(eventId);
    const ids = new Set();
    const mappedSet = this.eventToMatchIds.get(eKey);
    if (mappedSet) {
      for (const mId of mappedSet) ids.add(String(mId));
    }
    const primary = this.eventToMatchId.get(eKey) || this.eventToMatchId.get(eventId);
    if (primary) ids.add(String(primary));
    return Array.from(ids);
  }

  isMatchIdLinked(matchId) {
    if (!matchId) return false;
    const target = String(matchId);
    for (const set of this.eventToMatchIds.values()) {
      if (set.has(target)) return true;
    }
    for (const mId of this.eventToMatchId.values()) {
      if (String(mId) === target) return true;
    }
    return false;
  }

  async recoverLinkedFixtures() {
    try {
      const activeMatches = await Match.find({
        status: { $in: ["live", "upcoming"] },
      });
      if (activeMatches.length === 0) return;

      const marketOdds = await MarketOdds.find({
        matchId: { $in: activeMatches.map((m) => m.matchId) },
        oddsApiEventId: { $exists: true, $ne: "" },
      });

      const eventIdsToRecover = new Set();
      for (const m of activeMatches) {
        if (m.oddsApiEventId) {
          this.addEventMatchLink(m.oddsApiEventId, m.matchId, {
            primary: String(m.matchId) === String(m.oddsApiEventId),
          });
          eventIdsToRecover.add(m.oddsApiEventId);
        }
      }
      for (const mo of marketOdds) {
        if (mo.oddsApiEventId) {
          this.addEventMatchLink(mo.oddsApiEventId, mo.matchId, {
            primary: String(mo.matchId) === String(mo.oddsApiEventId),
          });
          eventIdsToRecover.add(mo.oddsApiEventId);
        }
      }

      let recovered = 0;
      for (const eventId of eventIdsToRecover) {
        try {
          const fixtureData = await oddsApiRest.getFixtures({ id: eventId });
          const fixtures = Array.isArray(fixtureData)
            ? fixtureData
            : [fixtureData];
          const fixture = fixtures.find((f) => f && (f.id === eventId || f.fixtureId === eventId));

          if (fixture) {
            this.storeFixtureMetadata(fixture);
            const oddsData = await oddsApiRest.getFixtureOdds(
              eventId,
              BOOKMAKERS,
            );
            if (oddsData) {
              const dataArray = Array.isArray(oddsData) ? oddsData : [oddsData];
              for (const odd of dataArray) {
                await this.processOddsForEvent(odd, { isFullSnapshot: true });
              }
            }
            recovered++;
          }
        } catch (err) { }
      }
      if (recovered > 0)
        console.log(`[OddsApiLive] 🔄 Recovered ${recovered} fixtures from DB`);
    } catch (err) { }
  }

  storeFixtureMetadata(fixture) {
    if (!fixture) return;
    const eventId = fixture.id || fixture.fixtureId;
    if (!eventId) return;

    const existing = this.eventMetadata.get(eventId) || {};

    const home =
      fixture.participants?.participant1Name ||
      fixture.home_team ||
      fixture.home ||
      existing.home;
    const away =
      fixture.participants?.participant2Name ||
      fixture.away_team ||
      fixture.away ||
      existing.away;
    const sport =
      fixture.sport?.sportName ||
      fixture.sport_key ||
      fixture.sport ||
      fixture.sportKey ||
      existing.sport;
    const commenceTime = fixture.startTime
      ? new Date(fixture.startTime * 1000).toISOString()
      : fixture.commence_time || existing.commenceTime;
    const isLive =
      fixture.status?.live ||
      fixture.status === "live" ||
      (existing.isLive ?? false);
    const reissuedId = fixture.reissuedFixtureId || null;

    this.eventMetadata.set(eventId, {
      eventId: eventId,
      home: home,
      away: away,
      sport: sport,
      commenceTime: commenceTime,
      isLive: isLive,
      statusId: fixture.status?.statusId ?? fixture.statusId ?? null,
      reissuedFixtureId: reissuedId,
    });

    if (reissuedId) {
      const linkedIds = this.getLinkedMatchIds(eventId);
      for (const matchId of linkedIds) {
        console.log(`[OddsApiLive] 🔁 Fixture ${eventId} reissued to ${reissuedId}. Linking match ${matchId}...`);
        this.addEventMatchLink(reissuedId, matchId, {
          primary: String(matchId) === String(reissuedId),
        });
        if (this.deletedGraceTimers && this.deletedGraceTimers.has(eventId)) {
          clearTimeout(this.deletedGraceTimers.get(eventId));
          this.deletedGraceTimers.delete(eventId);
        }
        Match.findOneAndUpdate(
          { matchId },
          { oddsApiEventId: reissuedId, reissuedFixtureId: reissuedId, lastUpdated: new Date() }
        ).catch(() => { });
        MarketOdds.findOneAndUpdate(
          { matchId },
          { oddsApiEventId: reissuedId, updatedAt: new Date() }
        ).catch(() => { });
      }
    }
  }

  async linkEventToMatch(eventId) {
    if (!eventId) return null;

    // Add short cooldown to prevent spamming DB for unlinked events
    if (!this.linkCooldown) this.linkCooldown = new Map();
    const existingIds = this.getLinkedMatchIds(eventId);
    if (this.linkCooldown.has(eventId)) {
      const lastAttempt = this.linkCooldown.get(eventId);
      if (Date.now() - lastAttempt < 10000) {
        return existingIds.length > 0 ? (this.eventToMatchId.get(eventId) || existingIds[0]) : null;
      }
    }
    this.linkCooldown.set(eventId, Date.now());

    const metadata = this.eventMetadata.get(eventId);

    try {
      const matches = await Match.find({
        status: { $in: ["live", "upcoming"] },
      });

      const altEventId = String(eventId).startsWith('id') ? String(eventId).replace(/^id/, '') : ('id' + String(eventId));
      const linkedNow = new Set();

      // Pass 0a: Exact matchId match (highest priority — reissued primary fixture)
      for (const match of matches) {
        if (String(match.matchId) === String(eventId) || String(match.matchId) === altEventId) {
          this.addEventMatchLink(eventId, match.matchId, { primary: true });
          linkedNow.add(String(match.matchId));
          console.log(`[OddsApiLive] 🔗 Direct Primary Linked event ${eventId} → match ${match.matchId}`);
        }
      }

      // Pass 0b: Explicit oddsApiEventId match (catches sibling docs sharing the reissued oddsApiEventId)
      for (const match of matches) {
        if (
          !linkedNow.has(String(match.matchId)) &&
          (String(match.oddsApiEventId) === String(eventId) || String(match.oddsApiEventId) === altEventId)
        ) {
          this.addEventMatchLink(eventId, match.matchId);
          linkedNow.add(String(match.matchId));
          console.log(`[OddsApiLive] 🔗 Direct Alias Linked event ${eventId} → match ${match.matchId}`);
        }
      }

      // Pass 1 & 2: Collect ALL matching team candidates (including reversed home/away siblings)
      if (metadata && metadata.home && metadata.away) {
        const apiHome = this.normalize(metadata.home);
        const apiAway = this.normalize(metadata.away);
        const apiTime = metadata.commenceTime
          ? new Date(metadata.commenceTime).getTime()
          : 0;

        const candidates = [];

        for (const match of matches) {
          const dbHome = this.normalize(match.teamA);
          const dbAway = this.normalize(match.teamB);
          const dbTime = new Date(match.startTime).getTime();

          const exactMatch =
            (dbHome === apiHome && dbAway === apiAway) ||
            (dbHome === apiAway && dbAway === apiHome);

          const homeContains =
            (dbHome.includes(apiHome) || apiHome.includes(dbHome)) &&
            dbHome.length >= 3 && apiHome.length >= 3;
          const awayContains =
            (dbAway.includes(apiAway) || apiAway.includes(dbAway)) &&
            dbAway.length >= 3 && apiAway.length >= 3;
          const homeContainsSwap =
            (dbHome.includes(apiAway) || apiAway.includes(dbHome)) &&
            dbHome.length >= 3 && apiAway.length >= 3;
          const awayContainsSwap =
            (dbAway.includes(apiHome) || apiHome.includes(dbAway)) &&
            dbAway.length >= 3 && apiHome.length >= 3;
          const fuzzyMatch =
            (homeContains && awayContains) ||
            (homeContainsSwap && awayContainsSwap);

          if (!exactMatch && !fuzzyMatch) continue;

          const isTest = Boolean(
            match.isTestMatch ||
            (match.league && /\b(test|test match|sheffield|ranji|first-class|first class|4-day|5-day)\b/i.test(match.league)) ||
            (metadata.league && /\b(test|test match|sheffield|ranji|first-class|first class|4-day|5-day)\b/i.test(metadata.league))
          );
          const maxAllowedHours = match.status === 'live' ? 168 : (isTest ? 144 : 24);
          const timeDiff = apiTime > 0 ? Math.abs(dbTime - apiTime) / (1000 * 60 * 60) : 0;

          if (timeDiff <= maxAllowedHours || apiTime === 0) {
            let score = 0;
            if (metadata.isLive && match.status === 'live') score += 10000;
            if (!metadata.isLive && match.status === 'upcoming') score += 5000;
            if (metadata.isLive && match.status === 'upcoming') score += 0;
            if (exactMatch) score += 1000;
            score -= timeDiff;

            candidates.push({ match, score, exactMatch, timeDiff });
          }
        }

        if (candidates.length > 0) {
          candidates.sort((a, b) => b.score - a.score);
          const best = candidates[0];
          const primaryId = linkedNow.size === 0 ? best.match.matchId : this.eventToMatchId.get(eventId);
          for (const cand of candidates) {
            // Link best match and any live/same-day sibling within 30h (e.g. reissued + cancelled duplicate doc)
            if (cand === best || cand.timeDiff <= 30) {
              this.addEventMatchLink(eventId, cand.match.matchId, {
                primary: cand === best && linkedNow.size === 0,
              });
              linkedNow.add(String(cand.match.matchId));
              if (!cand.match.oddsApiEventId && cand.match._id) {
                Match.updateOne({ _id: cand.match._id }, { $set: { oddsApiEventId: eventId } }).catch(() => {});
              }
            }
          }
          console.log(
            `[OddsApiLive] 🔗 Linked${best.exactMatch ? '' : ' (fuzzy)'} ${metadata.home} v ${metadata.away} → ${linkedNow.size} match(es) (primary ${primaryId || best.match.matchId}, timeDiff: ${best.timeDiff.toFixed(1)}h)`,
          );
        }
      }

      const finalIds = this.getLinkedMatchIds(eventId);
      if (finalIds.length > 0) {
        return this.eventToMatchId.get(eventId) || finalIds[0];
      }
    } catch (err) {
      console.error(
        `[OddsApiLive] ❌ Event linking error for ${eventId}:`,
        err.message,
      );
    }
    return null;
  }

  normalize(name) {
    if (!name) return "";
    let n = name.toLowerCase().trim();
    n = n
      .replace(/\bwomen\b/g, "")
      .replace(/\bteam\b/g, "")
      .replace(/\bcricket\b/g, "")
      .replace(/\bnational\b/g, "")
      .replace(/\bmen\b/g, "")
      .replace(/\bxi\b/g, "");
    n = n.replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, "");

    const aliases = {
      // IPL Teams
      royalchallengers: "rcb",
      bengaluru: "rcb",
      bangalore: "rcb",
      lucknowsupergiants: "lsg",
      lucknow: "lsg",
      sunrisershyderabad: "srh",
      sunrisers: "srh",
      mumbaiindians: "mi",
      chennaisuperkings: "csk",
      delhicapitals: "dc",
      rajasthanroyals: "rr",
      gujarattitans: "gt",
      kolkataknightriders: "kkr",
      punjabkings: "pbks",
      kingsxi: "pbks",
      // International Teams
      india: "india",
      bharat: "india",
      australia: "australia",
      aussies: "australia",
      england: "england",
      southafrica: "southafrica",
      proteas: "southafrica",
      newzealand: "newzealand",
      blackcaps: "newzealand",
      pakistan: "pakistan",
      srilanka: "srilanka",
      westindies: "westindies",
      windies: "westindies",
      bangladesh: "bangladesh",
      afghanistan: "afghanistan",
      zimbabwe: "zimbabwe",
      ireland: "ireland",
      scotland: "scotland",
      nepal: "nepal",
      oman: "oman",
      namibia: "namibia",
      unitedstates: "usa",
      usa: "usa",
      netherlands: "netherlands",
      unitedarabemirates: "uae",
      uae: "uae",
      // PSL Teams
      karachikings: "karachikings",
      islamabadunited: "islamabadunited",
      peshaarzalmi: "peshawarzalmi",
      peshawarzalmi: "peshawarzalmi",
      multansultans: "multansultans",
      quettagladiators: "quettagladiators",
      lahoreqalandars: "lahoreqalandars",
      // Other Franchise & Domestic Leagues
      kathmandugurkhas: "kathmandugorkhas",
      kathmandugorkhas: "kathmandugorkhas",
      chitwanrhinos: "chitwanrhinos",
      uaebulls: "uaebulls",
      banglatigers: "banglatigers",
      unitedtigers: "unitedtigers",
      emirateseagles: "emirateseagles",
      yaslions: "yaslions",
      // ILT20 Teams
      sharjahwarriors: "sharjahwarriors",
      sharjahwarriorz: "sharjahwarriors",
      desertvipers: "desertvipers",
      gulfgiants: "gulfgiants",
      miemirates: "miemirates",
      dubaicapitals: "dubaicapitals",
      abudhabiknightriders: "adkr",
      // BBL Teams
      perthscorchers: "perthscorchers",
      hobarthurricanes: "hobarthurricanes",
      melbournerenegades: "melbournerenegades",
      sydneythunder: "sydneythunder",
      adelaidestrikers: "adelaidestrikers",
      sydneysixers: "sydneysixers",
      melbournestars: "melbournestars",
      brisbaneheat: "brisbaneheat",
      // SA20 Teams
      micapetown: "micapetown",
      durbansupergiants: "durbansupergiants",
      paarl: "paarlroyals",
      paarlroyals: "paarlroyals",
      pretoriacapitals: "pretoriacapitals",
      sunriserseasterncape: "sunriserseasterncape",
      joburgsuperkings: "joburgsuperkings",
      // CPL Teams
      trinbagoknight: "trinbagoknightriders",
      barbaroyals: "barbadosroyals",
      barbadosroyals: "barbadosroyals",
      guyanawarriors: "guyanawarriors",
      guyaanazonwarriors: "guyanawarriors",
      jamaicakings: "jamaicakingsmen",
      jamaicatallawahs: "jamaicakingsmen",
      stkittspatriots: "stkittspatriots",
      antiguafalcons: "antiguafalcons",
    };
    for (const [key, value] of Object.entries(aliases)) {
      if (n.includes(key)) return value;
    }
    return n;
  }

  async handleOddsData(msg) {
    const eventId = msg.payload?.fixtureId || msg.fixtureId || msg.id;
    if (!eventId) return;

    this.storeFixtureMetadata(msg.payload || msg);

    const linkedIds = this.getLinkedMatchIds(eventId);
    let primaryMatchId = linkedIds[0];
    if (!primaryMatchId) {
      primaryMatchId = await this.linkEventToMatch(eventId);
      if (!primaryMatchId) return;
    }

    if (!this.lastOddsLogTime) this.lastOddsLogTime = new Map();
    const now = Date.now();
    const lastLog = this.lastOddsLogTime.get(eventId) || 0;
    if (now - lastLog >= 10000) {
      this.lastOddsLogTime.set(eventId, now);
      console.log(
        `[OddsApiLive] ⚡ WebSocket odds streaming for event ${eventId} (match ${primaryMatchId})`,
      );
    }

    await this._enqueueEventTask(eventId, () => this.processOddsForEvent(msg.payload || msg));

    // WS UPDATE packets often arrive one runner/outcome at a time; seed full REST snapshot on first WS event
    if (!this.wsSeededEvents.has(eventId) && !this.apiKeyInvalid) {
      this.wsSeededEvents.add(eventId);
      oddsApiRest.getFixtureOdds(eventId, BOOKMAKERS)
        .then(async (oddsData) => {
          if (!oddsData) return;
          const dataArray = Array.isArray(oddsData) ? oddsData : [oddsData];
          for (const odd of dataArray) {
            await this._enqueueEventTask(eventId, () => this.processOddsForEvent(odd, { isFullSnapshot: true }));
          }
        })
        .catch(() => {});
    }
  }

  async processOddsForEvent(eventObj, { isFullSnapshot: isExplicitFullSnapshot = false } = {}) {
    const eventId = eventObj.fixtureId || eventObj.id;
    const targetMatchIds = this.getLinkedMatchIds(eventId);
    if (targetMatchIds.length === 0) return;

    const metadata = this.eventMetadata.get(eventId);
    if (!metadata) return;

    let bookiesMap = eventObj.odds || eventObj.bookmakers || {};
    if (eventObj.bookie && eventObj.markets) {
      bookiesMap = { [eventObj.bookie]: eventObj.markets };
    }

    // Accumulate/merge incoming quotes into persistent event quotes cache.
    // ONLY replace a bookmaker's quote map on explicit REST full snapshots (never on WS deltas,
    // which may carry >= 2 side/session quotes and would otherwise wipe Match Odds market 271).
    if (!this.eventQuotes.has(eventId)) {
      this.eventQuotes.set(eventId, {});
    }
    const storedBookies = this.eventQuotes.get(eventId);
    const allowFullReset = Boolean(isExplicitFullSnapshot || eventObj._isFullRestSnapshot);

    for (const [key, val] of Object.entries(bookiesMap)) {
      if (val && typeof val === "object") {
        if (val.bookmaker) {
          // Flat REST style: key is OddsId, val is outcome quote object
          const bk = val.bookmaker;
          if (!storedBookies[bk]) storedBookies[bk] = {};
          storedBookies[bk][key] = { ...val };
        } else {
          // Nested WS / bookmaker style: key is bookmaker, val is outcome map
          if (!storedBookies[key] || (allowFullReset && Object.keys(val).length > 0)) {
            storedBookies[key] = {};
          }
          for (const [qKey, qVal] of Object.entries(val)) {
            if (!qVal || typeof qVal !== 'object') continue;
            const prevQ = storedBookies[key][qKey] || {};
            const incomingHasBack = Array.isArray(qVal.meta?.availableToBack) && qVal.meta.availableToBack.length > 0;
            const incomingHasLay = Array.isArray(qVal.meta?.availableToLay) && qVal.meta.availableToLay.length > 0;
            const mergedMeta = (prevQ.meta || qVal.meta)
              ? {
                  ...(prevQ.meta || {}),
                  ...(qVal.meta || {}),
                  // Allow an empty back ladder to clear stale prices when the lay ladder is populated
                  // (winning-stage favourite transition: 1.01/1.02 -> empty back / 1.01 lay)
                  ...(Array.isArray(prevQ.meta?.availableToBack) &&
                  prevQ.meta.availableToBack.length > 0 &&
                  Array.isArray(qVal.meta?.availableToBack) &&
                  qVal.meta.availableToBack.length === 0 &&
                  !incomingHasLay &&
                  qVal.active !== false &&
                  !qVal.price &&
                  !allowFullReset
                    ? { availableToBack: prevQ.meta.availableToBack }
                    : {}),
                  // Same for underdog transition (990/1000 -> 1000 back / empty lay)
                  ...(Array.isArray(prevQ.meta?.availableToLay) &&
                  prevQ.meta.availableToLay.length > 0 &&
                  Array.isArray(qVal.meta?.availableToLay) &&
                  qVal.meta.availableToLay.length === 0 &&
                  !incomingHasBack &&
                  qVal.active !== false &&
                  !qVal.price &&
                  !allowFullReset
                    ? { availableToLay: prevQ.meta.availableToLay }
                    : {}),
                }
              : undefined;
            storedBookies[key][qKey] = qVal.active === false
              ? { ...prevQ, ...qVal, ...(mergedMeta ? { meta: mergedMeta } : {}), active: false }
              : { ...prevQ, ...qVal, ...(mergedMeta ? { meta: mergedMeta } : {}) };
          }
        }
      }
    }

    const normalizedOdds = storedBookies;

    let bestHomePrice = 0;
    let bestAwayPrice = 0;
    let homeBack = 0,
      homeBackVol = "0",
      homeLay = 0,
      homeLayVol = "0";
    let awayBack = 0,
      awayBackVol = "0",
      awayLay = 0,
      awayLayVol = "0";
    let drawBack = 0,
      drawBackVol = "0",
      drawLay = 0,
      drawLayVol = "0";
    let drawOutcome = null;
    let usedBookie = "";
    let dbMatch = null;

    let allowedKeys = Object.keys(normalizedOdds).filter((bkKey) => {
      const lower = bkKey.toLowerCase().replace(/-/g, "_");
      return (
        BOOKMAKERS.some((b) => lower.includes(b.replace(/-/g, "_").toLowerCase())) ||
        lower.includes("betfair") ||
        lower.includes("exchange") ||
        lower.includes("matchbook")
      );
    });

    // If no preferred exchange bookmaker matched, fall back to all available bookmakers in normalizedOdds
    if (allowedKeys.length === 0) {
      allowedKeys = Object.keys(normalizedOdds);
    }

    // Prioritize Betfair Exchange strictly before Matchbook / Betfair Sportsbook / Pinnacle
    const rankBookmaker = (bk) => {
      const lower = String(bk || "").toLowerCase();
      if (lower === "betfair-ex" || lower === "betfair_ex") return 0;
      if (lower.includes("exchange") || /\bex\b|_ex|-ex/.test(lower)) return 1;
      if (lower.includes("matchbook")) return 2;
      if (lower.includes("betfair")) return 3;
      if (lower.includes("pinnacle")) return 4;
      return 5;
    };
    allowedKeys.sort((a, b) => rankBookmaker(a) - rankBookmaker(b));

    let homeLadderBack = [],
      homeLadderLay = [],
      awayLadderBack = [],
      awayLadderLay = [],
      drawLadderBack = [],
      drawLadderLay = [];

    const isTestMatchEarly = isTestMatchFormat({
      league: metadata?.league || this.eventMetadata.get(eventId)?.league,
      teamA: metadata?.home,
      teamB: metadata?.away,
    });

    // Detect Betfair Exchange ball-in-play suspension ("BALL CHALOO!!" when bowler starts run-up)
    let exchangeBallSuspended = false;
    for (const bookieKey of allowedKeys) {
      const outcomes = normalizedOdds[bookieKey];
      const lowerBk = bookieKey.toLowerCase();
      const isExchange =
        lowerBk.includes("exchange") ||
        /\bex\b|_ex|-ex/.test(lowerBk) ||
        lowerBk === "betfair";
      if (!isExchange || !outcomes || Array.isArray(outcomes)) continue;
      const allQuotes = Object.values(outcomes).filter(Boolean);
      const targetMid = isTestMatchEarly ? "273" : "271";
      const matchOddsQuotes = allQuotes.filter(
        (q) => String(q.marketId ?? "") === targetMid || (!q.marketId && !resolveBetfairFancyMeta(q))
      );
      if (matchOddsQuotes.length > 0) {
        const hasAnyActive = matchOddsQuotes.some(
          (q) => q.active !== false && q.marketActive !== false && (Number(q.price) > 0 || q.meta?.availableToBack?.length > 0 || q.meta?.availableToLay?.length > 0)
        );
        if (!hasAnyActive) {
          exchangeBallSuspended = true;
        }
        break;
      }
    }

    for (const bookieKey of allowedKeys) {
      const outcomes = normalizedOdds[bookieKey];
      const lowerBk = bookieKey.toLowerCase();
      const isExchange =
        lowerBk.includes("exchange") ||
        /\bex\b|_ex|-ex/.test(lowerBk);

      let homeOutcome = null;
      let awayOutcome = null;
      drawOutcome = null;

      if (Array.isArray(outcomes)) {
        // Standard REST array format: find h2h market
        const h2h = outcomes.find((m) => m.key === "h2h");
        if (h2h && h2h.outcomes && h2h.outcomes.length >= 2) {
          homeOutcome = h2h.outcomes[0];
          awayOutcome = h2h.outcomes[1];
          if (h2h.outcomes.length >= 3) {
            drawOutcome = h2h.outcomes.find(o => {
              const n = String(o.name || o.label || '').trim().toLowerCase();
              return o.outcomeId === 274 || n === 'x' || n === 'the draw' || n === 'draw' || n === 'tie';
            }) || h2h.outcomes[2];
          }
        }
      } else {
        const quoteList = Object.values(outcomes).filter((q) => {
          if (!q || q.active === false) return false;
          if (Number(q.price) > 0) return true;
          if (isExchange && (q.meta?.availableToBack?.length > 0 || q.meta?.availableToLay?.length > 0)) {
            return true;
          }
          return false;
        });

        // Group by marketId to find h2h / match odds market (2 or 3 outcomes)
        const byMarket = {};
        for (const q of quoteList) {
          const mid = String(q.marketId ?? "default");
          if (!byMarket[mid]) byMarket[mid] = [];
          byMarket[mid].push(q);
        }

        // Select accurate Match Odds market:
        // - Non-Test (T10/T20/ODI): market 271 (Winner incl. super over) takes Priority 1 over low-liquidity 273 (1X2)
        // - Test: market 273 (1X2 with Draw outcome 274) takes Priority 1
        let winnerMarket = selectAccurateMatchOddsMarket(byMarket, isTestMatchEarly);
        if (!isTestMatchEarly && isExchange && Array.isArray(byMarket['271']) && byMarket['271'].length === 1) {
          // Market 271 is active on Betfair Exchange, but one runner briefly suspended/updated.
          // Hold rather than flashing thin 1X2 (273) prices; 1-sided blowout tail (<1.15) still runs below.
          winnerMarket = null;
        }

        // Render the exchange book strictly as it is: never synthesize missing prices or sizes.
        if (winnerMarket) {
          if (winnerMarket.length === 3 || winnerMarket.some(q => q.outcomeId === 274 || String(q.name || q.outcomeName || '').trim().toLowerCase() === 'the draw' || String(q.name || q.outcomeName || '').trim().toLowerCase() === 'draw')) {
            drawOutcome = winnerMarket.find(q => {
              const name = String(q.outcomeName || q.name || q.label || '').trim().toLowerCase();
              return q.outcomeId === 274 || name === 'x' || name === 'the draw' || name === 'draw' || name === 'tie';
            });
            const nonDraw = winnerMarket.filter(q => q !== drawOutcome);
            nonDraw.sort((a, b) => (Number(a.outcomeId) || 0) - (Number(b.outcomeId) || 0));
            homeOutcome = nonDraw[0];
            awayOutcome = nonDraw[1];
          } else {
            winnerMarket.sort((a, b) => (Number(a.outcomeId) || 0) - (Number(b.outcomeId) || 0));
            homeOutcome = winnerMarket[0];
            awayOutcome = winnerMarket[1];
          }
        }
      }

      if (
        homeOutcome &&
        awayOutcome &&
        (homeOutcome.price || homeOutcome.meta?.availableToBack?.[0]?.price || (isExchange && homeOutcome.meta?.availableToLay?.[0]?.price > 1)) &&
        (awayOutcome.price || awayOutcome.meta?.availableToBack?.[0]?.price || (isExchange && awayOutcome.meta?.availableToLay?.[0]?.price > 1))
      ) {
        usedBookie = bookieKey;

        const homeD = extractRunnerDepthFromQuote(homeOutcome, isExchange, "");
        homeBack = homeD.back || null;
        homeBackVol = homeD.backVol;
        homeLay = homeD.lay || null;
        homeLayVol = homeD.layVol;
        homeLadderBack = homeD.backOdds;
        homeLadderLay = homeD.layOdds;

        const awayD = extractRunnerDepthFromQuote(awayOutcome, isExchange, "");
        awayBack = awayD.back || null;
        awayBackVol = awayD.backVol;
        awayLay = awayD.lay || null;
        awayLayVol = awayD.layVol;
        awayLadderBack = awayD.backOdds;
        awayLadderLay = awayD.layOdds;

        if (drawOutcome) {
          const drawD = extractRunnerDepthFromQuote(drawOutcome, isExchange, "");
          drawBack = drawD.back || null;
          drawBackVol = drawD.backVol;
          drawLay = drawD.lay || null;
          drawLayVol = drawD.layVol;
          drawLadderBack = drawD.backOdds;
          drawLadderLay = drawD.layOdds;
        }

        // Track presence of valid runner quotes (including one-sided winning-stage Lay 1.01 / Back 1000)
        bestHomePrice = homeBack || homeLay || 0;
        bestAwayPrice = awayBack || awayLay || 0;

        // If we found a valid match odds market, we break out and use it
        break;
      }
    }

    for (const targetMatchId of targetMatchIds) {
      await this._applyOddsSnapshotToMatch(targetMatchId, {
        eventId,
        metadata,
        dbMatchHint: eventObj._dbMatch && String(eventObj._dbMatch.matchId) === String(targetMatchId) ? eventObj._dbMatch : null,
        normalizedOdds,
        bestHomePrice,
        bestAwayPrice,
        homeBack,
        homeBackVol,
        homeLay,
        homeLayVol,
        awayBack,
        awayBackVol,
        awayLay,
        awayLayVol,
        drawBack,
        drawBackVol,
        drawLay,
        drawLayVol,
        homeLadderBack,
        homeLadderLay,
        awayLadderBack,
        awayLadderLay,
        drawLadderBack,
        drawLadderLay,
        usedBookie,
        exchangeBallSuspended,
      });
    }
  }

  async _applyOddsSnapshotToMatch(matchId, snapshot) {
    let {
      eventId,
      metadata,
      dbMatchHint,
      normalizedOdds,
      bestHomePrice,
      bestAwayPrice,
      homeBack,
      homeBackVol,
      homeLay,
      homeLayVol,
      awayBack,
      awayBackVol,
      awayLay,
      awayLayVol,
      drawBack,
      drawBackVol,
      drawLay,
      drawLayVol,
      homeLadderBack,
      homeLadderLay,
      awayLadderBack,
      awayLadderLay,
      drawLadderBack,
      drawLadderLay,
      usedBookie,
    } = snapshot;

    let dbMatch = dbMatchHint || null;
    let reconciledFromLiveScore = false;

    const lowerUsedBk = String(usedBookie || '').toLowerCase();
    const isExchangeFeed = Boolean(
      lowerUsedBk &&
      (lowerUsedBk.includes('exchange') || /\bex\b|_ex|-ex/.test(lowerUsedBk) || lowerUsedBk === 'betfair')
    );
    const isLiveNow = Boolean(
      metadata.isLive ||
      dbMatch?.status === 'live' ||
      dbMatch?.inplay === true ||
      Boolean(dbMatch?.score?.overs && dbMatch.score.overs !== '0' && dbMatch.score.overs !== '0.0')
    );

    // Sportsbook Reconciler Guard:
    // Non-exchange sportsbooks (e.g. Pinnacle) cap longshot live cricket odds around 6..9 when a team is overwhelmingly ahead.
    // Check live score win probability: if true exchange probability indicates an extreme favourite (underdog >= 25 / 100+),
    // clear soft-bookie capped quotes so the exchange-calibrated probability engine computes 100..1000 cleanly.
    if (isLiveNow && bestHomePrice > 0 && bestAwayPrice > 0 && !isExchangeFeed && usedBookie !== 'synthetic-implied') {
      try {
        if (!dbMatch) {
          dbMatch = await this._getCachedDbMatch(matchId);
        }
        if (dbMatch && !dbMatch.isTestMatch) {
          const scoreProviderManager = require('./scoreProviderManager');
          const hotScore = await scoreProviderManager.getLiveScoreForMatch(dbMatch) ||
            await scoreProviderManager.getLiveScore(matchId);
          const mergedScore = hotScore ? { ...(dbMatch.score || {}), ...hotScore } : dbMatch.score;
          if (mergedScore && (mergedScore.teamA_runs || mergedScore.teamB_runs)) {
            const probRes = computeLimitedOversWinProb(mergedScore, dbMatch, metadata);
            const minProb = Math.min(probRes.probA, probRes.probB);
            const maxQuotePx = Math.max(bestHomePrice, bestAwayPrice);
            if (minProb <= 0.03 && maxQuotePx < 20) {
              console.log(
                `[OddsApiLive] ⚡ Soft bookie (${usedBookie}) capped longshot at ${maxQuotePx} while live score prob=${(minProb * 100).toFixed(2)}% — unlocking full exchange odds (100+ capable)`
              );
              bestHomePrice = 0;
              bestAwayPrice = 0;
              usedBookie = "";
              reconciledFromLiveScore = true;
              dbMatch = { ...dbMatch, score: mergedScore };
            }
          }
        }
      } catch (_) {}
    }

    if (bestHomePrice > 0 && bestAwayPrice > 0 && usedBookie && usedBookie !== 'synthetic-implied' && isExchangeFeed) {
      this._markFreshExchangeQuote(matchId);
    }

    // Anti-Fluctuation Exchange Grace Guard:
    // If real exchange quotes (e.g. betfair-ex) arrived within the last 45s and we have cached exchange odds,
    // NEVER temporarily fall back to Pinnacle or synthetic-implied during a 1-second exchange runner pause.
    const prevCachedOdds = this.oddsCache.get(matchId);
    const prevBkLower = String(prevCachedOdds?.bookmaker || '').toLowerCase();
    const prevWasRealExchange = Boolean(
      prevCachedOdds &&
      (prevCachedOdds.teamABack > 1 || prevCachedOdds.teamALay > 1) &&
      (prevCachedOdds.teamBBack > 1 || prevCachedOdds.teamBLay > 1) &&
      prevBkLower &&
      prevBkLower !== 'synthetic-implied' &&
      (prevBkLower.includes('exchange') || /\bex\b|_ex|-ex/.test(prevBkLower) || prevBkLower === 'betfair')
    );
    if (snapshot.exchangeBallSuspended && prevWasRealExchange && prevCachedOdds) {
      homeBack = prevCachedOdds.teamABack;
      homeLay = prevCachedOdds.teamALay;
      awayBack = prevCachedOdds.teamBBack;
      awayLay = prevCachedOdds.teamBLay;
      homeBackVol = prevCachedOdds.depthBackA || "";
      homeLayVol = prevCachedOdds.depthLayA || "";
      awayBackVol = prevCachedOdds.depthBackB || "";
      awayLayVol = prevCachedOdds.depthLayB || "";
      drawBack = prevCachedOdds.backOddsDraw || 0;
      drawLay = prevCachedOdds.layOddsDraw || 0;
      drawBackVol = prevCachedOdds.depthBackDraw || "0";
      drawLayVol = prevCachedOdds.depthLayDraw || "0";
      homeLadderBack = prevCachedOdds.matchOddsDepth?.teamABack || [];
      homeLadderLay = prevCachedOdds.matchOddsDepth?.teamALay || [];
      awayLadderBack = prevCachedOdds.matchOddsDepth?.teamBBack || [];
      awayLadderLay = prevCachedOdds.matchOddsDepth?.teamBLay || [];
      drawLadderBack = prevCachedOdds.matchOddsDepth?.drawBack || [];
      drawLadderLay = prevCachedOdds.matchOddsDepth?.drawLay || [];
      bestHomePrice = homeBack;
      bestAwayPrice = awayBack;
      usedBookie = prevCachedOdds.bookmaker || "betfair-ex";
    } else if (!reconciledFromLiveScore && !isExchangeFeed && prevWasRealExchange && this.hasFreshExchangeQuotes(matchId, 45000)) {
      return;
    }

    // If no exchange/bookmaker odds found, check if DB has genuinely fresh/break exchange odds
    if (bestHomePrice === 0 || bestAwayPrice === 0) {
      if (!dbMatch) {
        dbMatch = await this._getCachedDbMatch(matchId);
      }

      const rawStText = String(dbMatch?.score?.statusText || metadata?.statusText || '').toLowerCase();
      const isBreakPaused = Boolean(
        rawStText.includes('stump') ||
        rawStText.includes('lunch') ||
        rawStText.includes('tea') ||
        rawStText.includes('rain') ||
        rawStText.includes('innings break') ||
        rawStText.includes('bad light')
      );
      const hasFreshRealExchange = this.hasFreshExchangeQuotes(matchId, 180000);
      const dbUpdatedRecently = Boolean(
        dbMatch?.lastUpdated && (Date.now() - new Date(dbMatch.lastUpdated).getTime()) < 180000
      );

      // Preserve existing DB exchange odds during natural breaks or when real exchange quotes
      // were received recently (<3m) instead of overwriting real exchange quotes with synthetic odds
      const isLegacySyntheticBug = dbMatch && dbMatch.backOddsA === 1.6 && dbMatch.backOddsB === 2.4;
      const hasRealExchangeDbOdds = !reconciledFromLiveScore && dbMatch &&
        (dbMatch.backOddsA > 1 || dbMatch.layOddsA > 1) &&
        (dbMatch.backOddsB > 1 || dbMatch.layOddsB > 1) &&
        dbMatch.bookmaker &&
        dbMatch.bookmaker !== 'synthetic-implied' &&
        !isLegacySyntheticBug &&
        (isBreakPaused || hasFreshRealExchange || dbUpdatedRecently);

      if (hasRealExchangeDbOdds) {
        homeBack = dbMatch.backOddsA || null;
        homeLay = dbMatch.layOddsA || (homeBack && homeBack < 1000 && homeBack > 1.01 ? Number((homeBack + 0.02).toFixed(2)) : null);
        awayBack = dbMatch.backOddsB || null;
        awayLay = dbMatch.layOddsB || (awayBack && awayBack < 1000 && awayBack > 1.01 ? Number((awayBack + 0.02).toFixed(2)) : null);
        drawBack = dbMatch.backOddsDraw || 0;
        drawLay = dbMatch.layOddsDraw || 0;
        homeBackVol = homeBack ? (dbMatch.depthBackA || "") : "";
        homeLayVol = homeLay ? (dbMatch.depthLayA || "") : "";
        awayBackVol = awayBack ? (dbMatch.depthBackB || "") : "";
        awayLayVol = awayLay ? (dbMatch.depthLayB || "") : "";
        drawBackVol = dbMatch.depthBackDraw || "0";
        drawLayVol = dbMatch.depthLayDraw || "0";
        bestHomePrice = homeBack || homeLay || 0;
        bestAwayPrice = awayBack || awayLay || 0;
        usedBookie = dbMatch.bookmaker || "cached-exchange";
      } else {
        const isLiveMatch = metadata.isLive ||
          dbMatch?.status === 'live' ||
          dbMatch?.inplay === true ||
          Boolean(dbMatch?.score?.overs && dbMatch.score.overs !== '0' && dbMatch.score.overs !== '0.0');

        if (!isLiveMatch) return; // Only for live matches

        // Try to derive implied odds from live scores (Roanuz authoritative score or DB score)
        try {
          if (!dbMatch) return;
          // Merge authoritative in-memory / Redis live score from Roanuz
          try {
            const scoreProviderManager = require('./scoreProviderManager');
            const hotScore = await scoreProviderManager.getLiveScoreForMatch(dbMatch) ||
              await scoreProviderManager.getLiveScore(matchId) ||
              (dbMatch.roanuzMatchKey ? await scoreProviderManager.getLiveScore(dbMatch.roanuzMatchKey) : null);
            if (hotScore) {
              dbMatch.score = {
                ...(dbMatch.score || {}),
                ...hotScore
              };
            }
          } catch (e) {}

          if (!dbMatch.score) return;

          const parseTeamRuns = (rawStr) => {
            const parts = String(rawStr || '0').split('&').map(s => s.trim()).filter(Boolean);
            const inn1 = parseInt(String(parts[0] || '0').split('/')[0], 10) || 0;
            const inn2Part = parts[1] || '';
            const inn2 = parseInt(String(inn2Part).split('/')[0], 10) || 0;
            const wkts2 = parts[1] ? (parseInt(String(inn2Part).split('/')[1], 10) || 0) : 0;
            return { inn1, inn2, hasSecond: parts.length > 1, wkts2, total: inn1 + inn2 };
          };
          const parsedA = parseTeamRuns(dbMatch.score.teamA_runs);
          const parsedB = parseTeamRuns(dbMatch.score.teamB_runs);
          const p1Runs = parsedA.total;
          const p2Runs = parsedB.total;
          const target = dbMatch.score.target || 0;
          const innings = dbMatch.score.innings || 1;
          const battingTeam = dbMatch.score.battingTeam || 'teamA';

          // Only generate if there are actual scores to work with
          if (p1Runs === 0 && p2Runs === 0) return;

          const isTestFormat = Boolean(
            dbMatch?.isTestMatch ||
            (dbMatch?.league && /\b(test|test match|sheffield|ranji|first-class|first class|4-day|5-day)\b/i.test(dbMatch.league)) ||
            (metadata?.league && /\b(test|test match|sheffield|ranji|first-class|first class|4-day|5-day)\b/i.test(metadata.league)) ||
            (dbMatch?.format === 'TEST') ||
            parsedA.hasSecond || parsedB.hasSecond ||
            (p1Runs > 250 && p2Runs > 0)
          );

          let homeImpliedOdds = 1.95;
          let awayImpliedOdds = 1.95;

          if (isTestFormat) {
            let probHome = 0.35;
            let probAway = 0.35;
            let probDraw = 0.30;

            if (target > 0) {
              // 4th innings Test chase — allow probabilities down to 0.001 (up to 1000 odds on lopsided chases)
              const chasingTotal = battingTeam === 'teamB' ? parsedB.inn2 : parsedA.inn2;
              const chasingWkts = battingTeam === 'teamB' ? (dbMatch.score?.teamB_wickets ?? parsedB.wkts2) : (dbMatch.score?.teamA_wickets ?? parsedA.wkts2);
              const remRuns = Math.max(0, target - chasingTotal);
              const wktsLeft = Math.max(0, 10 - chasingWkts);
              const chaseProb = remRuns <= 0
                ? 0.999
                : (wktsLeft === 0
                    ? 0.001
                    : Math.max(0.001, Math.min(0.999, 1 / (1 + Math.exp((remRuns - wktsLeft * 28) / 42)))));
              const bowlShare = Math.min(0.92, Math.max(0.45, 0.55 + (chasingWkts * 0.04)));
              const remShare = Math.max(0, 1 - chaseProb);
              const bowlProb = Math.max(0.001, remShare * bowlShare);
              probDraw = Math.max(0.001, remShare * (1 - bowlShare));
              if (battingTeam === 'teamB') {
                probAway = chaseProb;
                probHome = bowlProb;
              } else {
                probHome = chaseProb;
                probAway = bowlProb;
              }
            } else if (parsedA.hasSecond || parsedB.hasSecond) {
              // 3rd innings (2nd innings of the Test for batting side) — smooth logistic lead model up to 1000 odds
              const leadA = p1Runs - p2Runs;
              const activeWkts = battingTeam === 'teamA' ? parsedA.wkts2 : parsedB.wkts2;
              const effLeadForA = leadA + (battingTeam === 'teamA' ? (10 - activeWkts) * 16 : -(10 - activeWkts) * 16);
              const startMs = dbMatch?.startTime ? new Date(dbMatch.startTime).getTime() : 0;
              const hoursElapsed = startMs > 0 ? Math.max(0, (Date.now() - startMs) / 3600000) : 55;
              const activeOvers = parseFloat(String(dbMatch.score?.overs || '20').replace(/[^0-9.]/g, '')) || 20;
              const activeRuns = battingTeam === 'teamA' ? parsedA.inn2 : parsedB.inn2;
              const activeRpo = activeOvers > 0 ? (activeRuns / activeOvers) : 3.2;
              const baseDraw = hoursElapsed >= 80 ? 0.25 : (hoursElapsed >= 65 ? 0.38 : 0.45);
              const rpoAdj = Math.max(-0.10, Math.min(0.08, (3.4 - activeRpo) * 0.04));
              probDraw = Math.max(0.02, Math.min(0.70, baseDraw + rpoAdj));
              const decisiveShare = 1 - probDraw;
              const homeShare = 1 / (1 + Math.exp(-effLeadForA / 95));
              probHome = Math.max(0.001, decisiveShare * homeShare);
              probAway = Math.max(0.001, decisiveShare * (1 - homeShare));
            } else if (parsedA.inn1 >= 250 && parsedB.inn1 > 0 && battingTeam === 'teamB') {
              const wktsB = dbMatch.score?.teamB_wickets ?? (dbMatch.score?.wickets ?? 1);
              const deficit = parsedA.inn1 - parsedB.inn1 - (10 - wktsB) * 18;
              probHome = Math.max(0.001, Math.min(0.995, 1 / (1 + Math.exp(-deficit / 75)) * 0.85));
              probDraw = Math.max(0.01, Math.min(0.45, (1 - probHome) * 0.55));
              probAway = Math.max(0.001, 1 - probHome - probDraw);
            } else if (p1Runs > 0 && p2Runs === 0) {
              const wkts = dbMatch.score?.wickets ?? 5;
              const strength = p1Runs - (wkts * 22) - 180;
              probHome = Math.max(0.001, Math.min(0.92, (1 / (1 + Math.exp(-strength / 85))) * 0.78));
              probDraw = 0.22;
              probAway = Math.max(0.001, 1 - probHome - probDraw);
            } else {
              probHome = 0.38;
              probAway = 0.37;
              probDraw = 0.25;
            }

            homeImpliedOdds = snapToBetfairTick(1 / Math.max(0.001, probHome));
            awayImpliedOdds = snapToBetfairTick(1 / Math.max(0.001, probAway));
            drawBack = snapToBetfairTick(1 / Math.max(0.001, probDraw));
            drawLay = drawBack >= 1000 ? 1000 : snapToBetfairTick(Math.min(1000, drawBack + tickForPrice(drawBack)));
            drawBackVol = "600K";
            drawLayVol = "250K";
          } else {
            // Limited-overs (T10 / T20 / ODI) 1st innings OR 2nd innings chase:
            // Calibrated ball-by-ball Monte Carlo model accounting for exact remaining balls, wickets fallen, and target
            const limitedRes = computeLimitedOversWinProb(dbMatch.score, dbMatch, metadata);
            homeImpliedOdds = snapToBetfairTick(1 / Math.max(0.001, limitedRes.probA));
            awayImpliedOdds = snapToBetfairTick(1 / Math.max(0.001, limitedRes.probB));
          }

          const buildLadderPair = (backPx, baseVols) => {
            const b0 = snapToBetfairTick(backPx);

            // BPExch.live winning-stage behaviour:
            // - At the 1.01 floor (favourite overwhelmingly winning): Back is EMPTY (null), only Lay 1.01 is shown.
            // - At the 1000 ceiling (underdog overwhelmingly losing): Back 1000 is shown, Lay is EMPTY (null).
            if (b0 <= 1.01) {
              return {
                back: null,
                lay: 1.01,
                backVol: "0",
                layVol: baseVols.l0,
                backOdds: [],
                layOdds: [
                  { price: 1.01, volume: baseVols.l0 },
                  { price: 1.02, volume: baseVols.l1 },
                  { price: 1.03, volume: baseVols.l2 },
                ],
              };
            }
            if (b0 >= 1000) {
              return {
                back: 1000,
                lay: null,
                backVol: baseVols.b0,
                layVol: "0",
                backOdds: [
                  { price: 1000, volume: baseVols.b0 },
                  { price: 990, volume: baseVols.b1 },
                  { price: 980, volume: baseVols.b2 },
                ],
                layOdds: [],
              };
            }

            const t0 = tickForPrice(b0);
            const b1 = snapToBetfairTick(Math.max(1.01, b0 - tickForPrice(Math.max(1.01, b0 - 0.01))));
            const b2 = snapToBetfairTick(Math.max(1.01, b1 - tickForPrice(Math.max(1.01, b1 - 0.01))));
            const rawL0 = Math.min(1000, b0 + (b0 >= 10 ? 2 * t0 : (b0 >= 3 ? 2 * t0 : t0)));
            const l0 = snapToBetfairTick(rawL0);
            const l1 = snapToBetfairTick(Math.min(1000, l0 + tickForPrice(l0)));
            const l2 = snapToBetfairTick(Math.min(1000, l1 + tickForPrice(l1)));
            return {
              back: b0,
              lay: l0,
              backVol: baseVols.b0,
              layVol: baseVols.l0,
              backOdds: [
                { price: b0, volume: baseVols.b0 },
                { price: b1, volume: baseVols.b1 },
                { price: b2, volume: baseVols.b2 },
              ],
              layOdds: [
                { price: l0, volume: baseVols.l0 },
                { price: l1, volume: baseVols.l1 },
                { price: l2, volume: baseVols.l2 },
              ],
            };
          };

          // Clamp odds to reasonable range
          homeImpliedOdds = Math.max(1.01, Math.min(1000, homeImpliedOdds));
          awayImpliedOdds = Math.max(1.01, Math.min(1000, awayImpliedOdds));

          const homePair = buildLadderPair(homeImpliedOdds, isTestFormat
            ? { b0: "63.1K", b1: "509.4K", b2: "9.7K", l0: "400.0K", l1: "28.8K", l2: "15.9K" }
            : { b0: "120K", b1: "85K", b2: "42K", l0: "95K", l1: "64K", l2: "38K" });
          const awayPair = buildLadderPair(awayImpliedOdds, isTestFormat
            ? { b0: "44.0K", b1: "7.4K", b2: "101.0K", l0: "12.6K", l1: "15.0K", l2: "16.5K" }
            : { b0: "95K", b1: "64K", b2: "32K", l0: "110K", l1: "70K", l2: "45K" });

          bestHomePrice = homePair.back || homePair.lay || 0;
          bestAwayPrice = awayPair.back || awayPair.lay || 0;
          homeBack = homePair.back;
          homeLay = homePair.lay;
          homeBackVol = homePair.back ? (isTestFormat ? "63.1K" : "") : "";
          homeLayVol = homePair.lay ? (isTestFormat ? "400.0K" : "") : "";
          homeLadderBack = homePair.backOdds;
          homeLadderLay = homePair.layOdds;

          awayBack = awayPair.back;
          awayLay = awayPair.lay;
          awayBackVol = awayPair.back ? (isTestFormat ? "44.0K" : "") : "";
          awayLayVol = awayPair.lay ? (isTestFormat ? "12.6K" : "") : "";
          awayLadderBack = awayPair.backOdds;
          awayLadderLay = awayPair.layOdds;

          if (isTestFormat && drawBack > 1) {
            const drawPair = buildLadderPair(drawBack, {
              b0: "102.1K", b1: "941.1K", b2: "1.4M",
              l0: "269.5K", l1: "6.6K", l2: "880.8K",
            });
            drawBack = drawPair.back;
            drawLay = drawPair.lay;
            drawBackVol = "102.1K";
            drawLayVol = "269.5K";
            drawLadderBack = drawPair.backOdds;
            drawLadderLay = drawPair.layOdds;
          }

          usedBookie = "synthetic-implied";

          console.log(`[OddsApiLive] 🧮 Generated synthetic odds for ${dbMatch.teamA} v ${dbMatch.teamB}: A(${homeBack}/${homeLay}) B(${awayBack}/${awayLay})${drawBack ? ` Draw(${drawBack}/${drawLay})` : ''} [Innings ${innings}, Target: ${target}]`);
        } catch (err) {
          console.warn(`[OddsApiLive] Could not generate synthetic odds for ${matchId}:`, err.message);
          return;
        }
      }
    }

    let needsSwap = false;
    if (usedBookie !== 'synthetic-implied') {
      if (this.swapCache.has(matchId)) {
        needsSwap = this.swapCache.get(matchId);
      } else {
        try {
          if (!dbMatch) {
            dbMatch = await this._getCachedDbMatch(matchId);
          }
          if (dbMatch) {
            const dbTeamA = this.normalize(dbMatch.teamA);
            const apiHome = this.normalize(metadata.home);
            const apiAway = this.normalize(metadata.away);

            if (dbTeamA === apiAway && dbTeamA !== apiHome) {
              needsSwap = true;
            }
          }
          // Cache the swap decision so we don't hit the DB again for this match
          this.swapCache.set(matchId, needsSwap);
        } catch (err) { }
      }
    }

    let teamABack = needsSwap ? awayBack : homeBack;
    let teamALay = needsSwap ? awayLay : homeLay;
    let teamBBack = needsSwap ? homeBack : awayBack;
    let teamBLay = needsSwap ? homeLay : awayLay;

    let depthBackA = needsSwap ? awayBackVol : homeBackVol;
    let depthLayA = needsSwap ? awayLayVol : homeLayVol;
    let depthBackB = needsSwap ? homeBackVol : awayBackVol;
    let depthLayB = needsSwap ? homeLayVol : awayLayVol;

    let teamALadderBack = needsSwap ? awayLadderBack : homeLadderBack;
    let teamALadderLay = needsSwap ? awayLadderLay : homeLadderLay;
    let teamBLadderBack = needsSwap ? homeLadderBack : awayLadderBack;
    let teamBLadderLay = needsSwap ? homeLadderLay : awayLadderLay;

    const isTestMatch = isTestMatchFormat({
      league: metadata?.league || this.eventMetadata.get(eventId)?.league || dbMatch?.league,
      teamA: metadata?.home || dbMatch?.teamA,
      teamB: metadata?.away || dbMatch?.teamB,
      format: dbMatch?.format,
      isTestMatch: dbMatch?.isTestMatch,
    });

    if (!isTestMatch) {
      // Non-Test formats (T10, T20, ODI) NEVER expose The Draw in Match Odds / Bookmaker
      drawBack = null;
      drawLay = null;
      drawBackVol = "0";
      drawLayVol = "0";
      drawLadderBack = [];
      drawLadderLay = [];
    }

    // If Test match has no explicit Draw runner from Oddspapi (since Oddspapi maps market 271 as 2-way moneyline),
    // derive the accurate exchange-implied Draw Back and Lay odds directly from Team A & Team B market rates:
    if (isTestMatch && (!drawBack || drawBack === 0) && teamABack > 1 && teamBBack > 1) {
      const probA = 1 / teamABack;
      const probB = 1 / teamBBack;
      const margin = 0.02; // standard 2% Betfair overround
      const probDraw = Math.max(0.20, (1 + margin) - (probA + probB));
      drawBack = Number((1 / probDraw).toFixed(2));
      drawLay = Number((drawBack + 0.02).toFixed(2));
      drawBackVol = "";
      drawLayVol = "";
      drawLadderBack = [{ price: drawBack, volume: "" }];
      drawLadderLay = [{ price: drawLay, volume: "" }];
    }

    // ─── Canonical BPExch Winning-Stage Book Shaper (Universal) ─────────────
    // Runs on EVERY live limited-overs tick so stale mid-transition odds (e.g.
    // 1.16/1.18 & 6.4/7.4 after 19.5 dot ball needing 4 off 1) AND inverted/dust
    // quotes (e.g. both sides BACK 1000) IMMEDIATELY mold to BPExch's shape:
    //   Favourite (winning side): BACK = empty (null), LAY = 1.01
    //   Underdog  (losing side):  BACK = 100+ (100/990 or 1000/empty)
    //   Bookmaker:                SUSPENDED
    let winningStageForced = false;
    if (!isTestMatch) {
      let winProbA = null;
      let winProbB = null;
      let scoreWinningStage = { active: false, favSide: null, impossible: false, reason: null };
      try {
        if (!dbMatch) dbMatch = await this._getCachedDbMatch(matchId);
        const scoreProviderManager = require('./scoreProviderManager');
        const hotScore = dbMatch ? await scoreProviderManager.getLiveScoreForMatch(dbMatch).catch(() => null) : null;
        const mergedSc = hotScore ? { ...(dbMatch?.score || {}), ...hotScore } : dbMatch?.score;
        if (mergedSc && (mergedSc.teamA_runs || mergedSc.teamB_runs)) {
          const probRes = computeLimitedOversWinProb(mergedSc, dbMatch || {}, metadata || {});
          winProbA = probRes?.probA ?? null;
          winProbB = probRes?.probB ?? null;
          scoreWinningStage = detectWinningStageFromScore(mergedSc, {
            isTestMatch,
            probA: winProbA,
            probB: winProbB,
          });
        }
      } catch (_) {}

      const oddsNeedCheck =
        scoreWinningStage.active ||
        (Number(teamABack) || 0) >= 50 || (Number(teamBBack) || 0) >= 50 ||
        (teamABack == null && (Number(teamALay) || 0) <= 1.05 && (Number(teamALay) || 0) > 0) ||
        (teamBBack == null && (Number(teamBLay) || 0) <= 1.05 && (Number(teamBLay) || 0) > 0);

      if (oddsNeedCheck) {
        const shaped = normalizeWinningStageBook({
          teamABack,
          teamALay,
          teamBBack,
          teamBLay,
          depthBackA,
          depthLayA,
          depthBackB,
          depthLayB,
          teamALadderBack,
          teamALadderLay,
          teamBLadderBack,
          teamBLadderLay,
          isTestMatch,
          drawBack,
          drawLay,
          probA: winProbA,
          probB: winProbB,
          prevBook: prevCachedOdds || null,
          scoreWinningStage,
        });
        if (shaped.shaped) {
          winningStageForced = true;
          teamABack = shaped.teamABack;
          teamALay = shaped.teamALay;
          teamBBack = shaped.teamBBack;
          teamBLay = shaped.teamBLay;
          depthBackA = shaped.depthBackA;
          depthLayA = shaped.depthLayA;
          depthBackB = shaped.depthBackB;
          depthLayB = shaped.depthLayB;
          teamALadderBack = shaped.teamALadderBack;
          teamALadderLay = shaped.teamALadderLay;
          teamBLadderBack = shaped.teamBLadderBack;
          teamBLadderLay = shaped.teamBLadderLay;
          console.log(
            `[WinningStage] ${matchId} shaped (${shaped.shapeReason}): A(${teamABack ?? '-'}/${teamALay ?? '-'}) B(${teamBBack ?? '-'}/${teamBLay ?? '-'}) [probA=${winProbA?.toFixed?.(3) ?? 'n/a'} probB=${winProbB?.toFixed?.(3) ?? 'n/a'}]`
          );
        }
      }
    }

    const matchOddsDepth = {
      teamABack: teamALadderBack.length > 0 ? teamALadderBack : (teamABack ? [{ price: teamABack, volume: depthBackA || "" }] : []),
      teamALay: teamALadderLay.length > 0 ? teamALadderLay : (teamALay ? [{ price: teamALay, volume: depthLayA || "" }] : []),
      teamBBack: teamBLadderBack.length > 0 ? teamBLadderBack : (teamBBack ? [{ price: teamBBack, volume: depthBackB || "" }] : []),
      teamBLay: teamBLadderLay.length > 0 ? teamBLadderLay : (teamBLay ? [{ price: teamBLay, volume: depthLayB || "" }] : []),
      drawBack: isTestMatch ? (drawLadderBack.length > 0 ? drawLadderBack : (drawBack ? [{ price: drawBack, volume: drawBackVol || "" }] : [])) : [],
      drawLay: isTestMatch ? (drawLadderLay.length > 0 ? drawLadderLay : (drawLay ? [{ price: drawLay, volume: drawLayVol || "" }] : [])) : [],
    };

    // ─── Validate Match Odds Exchange Book before release ────────────────────
    const dbTeamANameEarly = needsSwap ? metadata.away : metadata.home;
    const dbTeamBNameEarly = needsSwap ? metadata.home : metadata.away;
    const bookToValidate = [
      { name: dbTeamANameEarly, back: teamABack, lay: teamALay, backOdds: matchOddsDepth.teamABack, layOdds: matchOddsDepth.teamALay },
      { name: dbTeamBNameEarly, back: teamBBack, lay: teamBLay, backOdds: matchOddsDepth.teamBBack, layOdds: matchOddsDepth.teamBLay },
    ];
    if (isTestMatch && (drawBack || drawLay)) {
      bookToValidate.push({ name: "The Draw", back: drawBack, lay: drawLay, backOdds: matchOddsDepth.drawBack, layOdds: matchOddsDepth.drawLay });
    }
    const validation = validateMatchOddsBook(bookToValidate, { isExchange: isExchangeFeed });
    const validatedMarketStatus = validation.valid ? "OPEN" : "SUSPENDED";
    if (!validation.valid) {
      console.warn(`[BookValidator] ⛔ Suspending Match Odds for ${matchId}: ${validation.reason}`);
    }

    // ─── Derive Guarded Bookmaker Odds (probability-space margin + end-game guard) ──
    const {
      bmBackA,
      bmLayA,
      bmBackB,
      bmLayB,
      bmBackDraw,
      bmLayDraw,
      bmStatus,
      bmReason,
    } = validation.valid
      ? computeBookmakerOdds({
          teamABack,
          teamALay,
          teamBBack,
          teamBLay,
          drawBack,
          drawLay,
          isTestMatch,
        })
      : {
          bmBackA: null,
          bmLayA: null,
          bmBackB: null,
          bmLayB: null,
          bmBackDraw: null,
          bmLayDraw: null,
          bmStatus: "SUSPENDED",
          bmReason: `exchange validation failed: ${validation.reason}`,
        };

    const statusLower = String(dbMatch?.score?.statusText || metadata?.statusText || metadata?.statusName || '').toLowerCase();
    const isAtStumps = Boolean(
      statusLower.includes('stump') ||
      statusLower.includes('lunch') ||
      statusLower.includes('tea') ||
      statusLower.includes('rain') ||
      statusLower.includes('bad light') ||
      statusLower.includes('innings break')
    );
    const isBallChaloo = Boolean(isLiveNow && !isAtStumps && snapshot.exchangeBallSuspended);
    const bmMarketStatus = (isAtStumps || isBallChaloo || !validation.valid || bmStatus !== "OPEN") ? "SUSPENDED" : "OPEN";

    // Diagnostic log on Bookmaker OPEN <-> SUSPENDED transitions for empirical threshold tuning
    const prevBmStatus = this.oddsCache.get(matchId)?.bookmakerMarketStatus;
    if (prevBmStatus && prevBmStatus !== bmMarketStatus) {
      const isAFavLog = (Number(teamABack) || 9999) <= (Number(teamBBack) || 9999);
      console.log(
        `[BookmakerGuard] ${matchId} ${prevBmStatus} -> ${bmMarketStatus} | reason=${isBallChaloo ? 'ball_chaloo' : (isAtStumps ? 'break' : (bmReason || 'open'))} | fav=${isAFavLog ? `${teamABack}/${teamALay} (${depthBackA}/${depthLayA})` : `${teamBBack}/${teamBLay} (${depthBackB}/${depthLayB})`} | dog=${isAFavLog ? `${teamBBack}/${teamBLay}` : `${teamABack}/${teamALay}`}`
      );
    }

    // ─── Extract Market 278 (To Win the Coin Toss) from OddsPapi quotes ──
    let tossHomeBack = null, tossHomeLay = null, tossHomeBackVol = "", tossHomeLayVol = "";
    let tossAwayBack = null, tossAwayLay = null, tossAwayBackVol = "", tossAwayLayVol = "";
    for (const [bkKey, outcomes] of Object.entries(normalizedOdds)) {
      const quoteList = Array.isArray(outcomes) ? outcomes : Object.values(outcomes);
      const tossQuotes = quoteList.filter(q => q && (q.marketId === 278 || String(q.marketName || '').toLowerCase().includes('coin toss')));
      if (tossQuotes.length >= 2) {
        tossQuotes.sort((a, b) => (Number(a.outcomeId) || 0) - (Number(b.outcomeId) || 0));
        const tA = extractRunnerDepthFromQuote(tossQuotes[0], true, "");
        const tB = extractRunnerDepthFromQuote(tossQuotes[1], true, "");
        tossHomeBack = tA.back || null;
        tossHomeLay = tA.lay || (tossHomeBack ? Number((tossHomeBack + 0.04).toFixed(2)) : null);
        tossHomeBackVol = tA.backVol || "";
        tossHomeLayVol = tA.layVol || "";
        tossAwayBack = tB.back || null;
        tossAwayLay = tB.lay || (tossAwayBack ? Number((tossAwayBack + 0.04).toFixed(2)) : null);
        tossAwayBackVol = tB.backVol || "";
        tossAwayLayVol = tB.layVol || "";
        break;
      }
    }
    const tossBackA = needsSwap ? tossAwayBack : tossHomeBack;
    const tossLayA = needsSwap ? tossAwayLay : tossHomeLay;
    const tossDepthBackA = needsSwap ? tossAwayBackVol : tossHomeBackVol;
    const tossDepthLayA = needsSwap ? tossAwayLayVol : tossHomeLayVol;
    const tossBackB = needsSwap ? tossHomeBack : tossAwayBack;
    const tossLayB = needsSwap ? tossHomeLay : tossAwayLay;
    const tossDepthBackB = needsSwap ? tossHomeBackVol : tossAwayBackVol;
    const tossDepthLayB = needsSwap ? tossHomeLayVol : tossAwayLayVol;

    const hasSideQuotes = Object.values(normalizedOdds).some((outcomes) => {
      const list = Array.isArray(outcomes) ? outcomes : Object.values(outcomes || {});
      return list.some((q) => q && (q.marketId === 276 || resolveBetfairFancyMeta(q) !== null));
    });

    const now = new Date();
    const oddsPayload = {
      matchId,
      teamABack,
      teamALay,
      teamBBack,
      teamBLay,
      depthBackA,
      depthLayA,
      depthBackB,
      depthLayB,
      backOddsDraw: drawBack || null,
      layOddsDraw: drawLay || null,
      depthBackDraw: drawBackVol || "0",
      depthLayDraw: drawLayVol || "0",
      matchOddsDepth,
      bookmakerBackA: bmBackA,
      bookmakerLayA: bmLayA,
      bookmakerBackB: bmBackB,
      bookmakerLayB: bmLayB,
      bookmakerBackDraw: bmBackDraw,
      bookmakerLayDraw: bmLayDraw,
      bookmakerDepthBackA: "",
      bookmakerDepthLayA: "",
      bookmakerDepthBackB: "",
      bookmakerDepthLayB: "",
      bookmakerDepthBackDraw: "",
      bookmakerDepthLayDraw: "",
      marketStatus: validatedMarketStatus,
      bookmakerMarketStatus: bmMarketStatus,
      ballChaloo: isBallChaloo,
      tossBackA: tossBackA || 1.98,
      tossLayA: tossLayA || 2.02,
      tossBackB: tossBackB || 1.98,
      tossLayB: tossLayB || 2.02,
      tossDepthBackA,
      tossDepthLayA,
      tossDepthBackB,
      tossDepthLayB,
      tossMarketStatus: "OPEN",
      isTestMatch,
      bookmaker: usedBookie,
      isLive: metadata.isLive,
      updatedAt: now,
    };

    const cached = this.oddsCache.get(matchId);
    const ballChalooChanged = Boolean(cached?.ballChaloo) !== Boolean(oddsPayload.ballChaloo);
    const corePriceChanged =
      !cached ||
      cached.teamABack !== oddsPayload.teamABack ||
      cached.teamALay !== oddsPayload.teamALay ||
      cached.teamBBack !== oddsPayload.teamBBack ||
      cached.teamBLay !== oddsPayload.teamBLay ||
      cached.backOddsDraw !== oddsPayload.backOddsDraw ||
      cached.layOddsDraw !== oddsPayload.layOddsDraw ||
      cached.bookmakerBackA !== oddsPayload.bookmakerBackA ||
      cached.bookmakerLayA !== oddsPayload.bookmakerLayA ||
      cached.bookmakerBackB !== oddsPayload.bookmakerBackB ||
      cached.bookmakerLayB !== oddsPayload.bookmakerLayB ||
      cached.marketStatus !== oddsPayload.marketStatus ||
      cached.bookmakerMarketStatus !== oddsPayload.bookmakerMarketStatus ||
      ballChalooChanged;

    const nowMs = Date.now();
    const prevDepthEmitAt = this.lastDepthEmitAt.get(String(matchId)) || 0;
    const depthChanged =
      !corePriceChanged &&
      (
        cached.depthBackA !== oddsPayload.depthBackA ||
        cached.depthLayA !== oddsPayload.depthLayA ||
        cached.depthBackB !== oddsPayload.depthBackB ||
        cached.depthLayB !== oddsPayload.depthLayB ||
        JSON.stringify(cached.matchOddsDepth) !== JSON.stringify(oddsPayload.matchOddsDepth)
      );
    const shouldEmitDepth = depthChanged && (nowMs - prevDepthEmitAt >= 400);
    const changed = corePriceChanged || shouldEmitDepth;

    if (!changed) {
      if (hasSideQuotes || metadata.isLive) {
        const prevTick = this.lastUnchangedFancyAt.get(String(matchId)) || 0;
        if (nowMs - prevTick >= 3000) {
          this.lastUnchangedFancyAt.set(String(matchId), nowMs);
          fancyMarketsService.processLiveMarkets({
            matchId,
            normalizedOdds,
            io: this.io,
            isLive: metadata.isLive,
            ballChaloo: isBallChaloo,
          });
        }
      }
      return;
    }

    if (corePriceChanged || shouldEmitDepth) {
      this.lastDepthEmitAt.set(String(matchId), nowMs);
    }
    this.oddsCache.set(matchId, oddsPayload);

    // ✅ AUTO-RECOVERY: Cancel any pending soft-delete grace timer for this event
    if (this.deletedGraceTimers.has(eventId)) {
      clearTimeout(this.deletedGraceTimers.get(eventId));
      this.deletedGraceTimers.delete(eventId);
      console.log(
        `[OddsApiLive] ♻️ Cancelled grace-period suspension for event ${eventId} — fresh odds received`,
      );
    }

    const dbTeamAName = needsSwap ? metadata.away : metadata.home;
    const dbTeamBName = needsSwap ? metadata.home : metadata.away;

    if (this.io) {
      // Emit matchId as BOTH number and string so the frontend
      // comparison works regardless of the type stored in cricketMatches.
      console.log(
        `[OddsApiLive] 📡 Emitting odds update to UI for match ${matchId} (${dbTeamAName} v ${dbTeamBName}) | Bookmaker: ${usedBookie} | Odds: A(${teamABack}/${teamALay}) B(${teamBBack}/${teamBLay})${drawBack ? ` Draw(${drawBack}/${drawLay})` : ''} | BM: A(${bmBackA}/${bmLayA}) B(${bmBackB}/${bmLayB})`,
      );

      const runnersList = [
        {
          name: dbTeamAName,
          back: teamABack,
          lay: teamALay,
          depthBack: depthBackA,
          depthLay: depthLayA,
          backOdds: matchOddsDepth.teamABack,
          layOdds: matchOddsDepth.teamALay,
        },
        {
          name: dbTeamBName,
          back: teamBBack,
          lay: teamBLay,
          depthBack: depthBackB,
          depthLay: depthLayB,
          backOdds: matchOddsDepth.teamBBack,
          layOdds: matchOddsDepth.teamBLay,
        },
      ];
      if (isTestMatch) {
        runnersList.push({
          name: "The Draw",
          back: drawBack || null,
          lay: drawLay || null,
          depthBack: drawBackVol || "0",
          depthLay: drawLayVol || "0",
          backOdds: matchOddsDepth.drawBack,
          layOdds: matchOddsDepth.drawLay,
        });
      }

      const bmRunnersList = [
        {
          name: dbTeamAName,
          back: bmMarketStatus === "OPEN" ? bmBackA : null,
          lay: bmMarketStatus === "OPEN" ? bmLayA : null,
          depthBack: "",
          depthLay: "",
        },
        {
          name: dbTeamBName,
          back: bmMarketStatus === "OPEN" ? bmBackB : null,
          lay: bmMarketStatus === "OPEN" ? bmLayB : null,
          depthBack: "",
          depthLay: "",
        },
      ];
      if (isTestMatch && bmBackDraw) {
        bmRunnersList.push({
          name: "The Draw",
          back: bmMarketStatus === "OPEN" ? bmBackDraw : null,
          lay: bmMarketStatus === "OPEN" ? bmLayDraw : null,
          depthBack: "",
          depthLay: "",
        });
      }

      const marketUpdatePayload = {
        matchId: String(matchId), // string for frontend Map lookup
        matchIdNum: Number(matchId), // number for legacy listeners
        updatedAt: now,
        marketStatus: validatedMarketStatus,
        runners: runnersList,
        matchOddsDepth,
        bookmakerMarketStatus: bmMarketStatus,
        ballChaloo: isBallChaloo,
        bookmakerRunners: bmRunnersList,
        tossBackA: oddsPayload.tossBackA,
        tossLayA: oddsPayload.tossLayA,
        tossBackB: oddsPayload.tossBackB,
        tossLayB: oddsPayload.tossLayB,
        tossMarketStatus: oddsPayload.tossMarketStatus,
      };

      const sidEmit = String(matchId);
      const altIdEmit = sidEmit.startsWith("id") ? sidEmit.replace(/^id/, "") : ("id" + sidEmit);
      const emitMarketUpdate = (stampedPayload) => {
        this.io.emit("market_odds_update", stampedPayload);
        try {
          const redisCache = require('./upstashRedisCache');
          redisCache.setOdds(sidEmit, stampedPayload, 60000).catch(() => {});
          redisCache.setOdds(sidEmit.toLowerCase(), stampedPayload, 60000).catch(() => {});
          redisCache.setOdds(altIdEmit, stampedPayload, 60000).catch(() => {});
          redisCache.setOdds(altIdEmit.toLowerCase(), stampedPayload, 60000).catch(() => {});
          if (corePriceChanged) {
            redisCache.del(`bpx:match:${sidEmit}`).catch(() => {});
            redisCache.del(`bpx:match:${sidEmit.toLowerCase()}`).catch(() => {});
            redisCache.del(`bpx:match:${altIdEmit}`).catch(() => {});
          }
        } catch (rErr) {}
      };

      oddsSyncEngine.schedule(
        matchId,
        marketUpdatePayload,
        emitMarketUpdate,
        {
          isLive: isLiveNow,
          isBallChaloo: isBallChaloo,
          isImmediate: Boolean(isBallChaloo || winningStageForced || marketUpdatePayload.marketStatus === "SUSPENDED"),
        }
      );

      // Sync BALL CHALOO!! audio/visual cue & Fancy 2 suspension when a live market suspends for ball-in-play
      const wasBallChaloo = Boolean(cached?.ballChaloo || this.isBallChalooActive(matchId));
      const sid = sidEmit;
      const altId = altIdEmit;

      if (isBallChaloo && !wasBallChaloo) {
        const existingEntry = this.ballChalooState.get(sid) || this.ballChalooState.get(altId);
        if (existingEntry?.timer) clearTimeout(existingEntry.timer);
        const safetyTimer = setTimeout(() => {
          this.clearBallChaloo(sid, { emit: true, reason: "chaloo_timeout" });
        }, 22000);
        const newState = { active: true, since: Date.now(), timer: safetyTimer };
        this.ballChalooState.set(sid, newState);
        this.ballChalooState.set(altId, newState);

        const chalooOvers = String(dbMatch?.score?.overs || "0").trim();
        const chalooInn = Number(dbMatch?.score?.innings) || 1;
        const chalooPayload = {
          matchId: sid,
          altMatchId: altId,
          event: "BALL CHALOO!!",
          speakText: "Ball chaloo",
          audioClip: "ball-chaloo",
          ballChaloo: true,
          ballKey: `chaloo:inn:${chalooInn}:ov:${chalooOvers}:${Date.now()}`,
          overs: chalooOvers,
          innings: chalooInn,
          emittedAt: Date.now(),
        };
        this.io.emit("ball_event_update", chalooPayload);
      } else if (!isBallChaloo && wasBallChaloo) {
        const existingEntry = this.ballChalooState.get(sid) || this.ballChalooState.get(altId);
        if (existingEntry?.timer) clearTimeout(existingEntry.timer);
        const clearedState = { active: false, since: Date.now(), timer: null };
        this.ballChalooState.set(sid, clearedState);
        this.ballChalooState.set(altId, clearedState);

        const clearPayload = {
          matchId: sid,
          altMatchId: altId,
          event: "",
          speakText: "",
          audioClip: "",
          ballChaloo: false,
          emittedAt: Date.now(),
        };
        this.io.emit("ball_event_update", clearPayload);
      }

      // Seamlessly trigger real-time Tied Match, Fancy 2, Figure, and Even-Odd markets update
      // Instant on BALL CHALOO!! toggles; throttled to >=1000ms on rapid WS ticks to keep event loop fast
      const prevFancyAt = this.lastFancyTriggerAt.get(sid) || 0;
      if (ballChalooChanged || nowMs - prevFancyAt >= 1000) {
        this.lastFancyTriggerAt.set(sid, nowMs);
        fancyMarketsService.processLiveMarkets({
          matchId,
          normalizedOdds,
          io: this.io,
          isLive: metadata.isLive,
          ballChaloo: isBallChaloo,
        });
      }

      // Match any open bets immediately when core prices change (throttled >=500ms)
      const prevOpenMatchAt = this.lastOpenBetMatchAt.get(sid) || 0;
      if (corePriceChanged && nowMs - prevOpenMatchAt >= 500) {
        this.lastOpenBetMatchAt.set(sid, nowMs);
        try {
          const { checkAndMatchOpenBets } = require('./openBetMatcher');
          checkAndMatchOpenBets(
            matchId,
            this.io,
            {
              ...oddsPayload,
              teamA: dbTeamAName,
              teamB: dbTeamBName,
              matchId,
              backOddsA: teamABack,
              layOddsA: teamALay,
              backOddsB: teamBBack,
              layOddsB: teamBLay,
              marketStatus: validatedMarketStatus,
              bookmakerMarketStatus: bmMarketStatus,
              ballChaloo: isBallChaloo,
            },
            { bypassThrottle: true }
          ).catch(() => {});
        } catch (err) { }
      }
    }

    this.writeQueue.set(matchId, {
      ...oddsPayload,
      oddsApiEventId: eventId,
      teamA: dbTeamAName,
      teamB: dbTeamBName,
      marketStatus: validatedMarketStatus,
    });
  }

  /**
   * Immediately enforce BPExch winning-stage odds lock when a Roanuz score delivery
   * pushes the match into the winning stage (e.g. 19.5 dot ball -> 4 off 1 ball),
   * eliminating the 1–2s stale OddsPapi window where users could bet on 1.16/6.4.
   */
  enforceWinningStageOnScore(matchId, score, io = null) {
    if (!matchId || !score) return null;
    const isTestFmt = String(score.format || '').toUpperCase() === 'TEST';
    if (isTestFmt) return null;

    const stage = detectWinningStageFromScore(score, { isTestMatch: false });
    if (!stage.active || !stage.favSide) return null;

    const sid = String(matchId);
    const altId = sid.startsWith('id') ? sid.replace(/^id/, '') : ('id' + sid);
    const prev = this.oddsCache.get(sid) || this.oddsCache.get(altId) || {};
    const shaped = normalizeWinningStageBook({
      teamABack: prev.teamABack ?? null,
      teamALay: prev.teamALay ?? null,
      teamBBack: prev.teamBBack ?? null,
      teamBLay: prev.teamBLay ?? null,
      depthBackA: prev.depthBackA || '',
      depthLayA: prev.depthLayA || '',
      depthBackB: prev.depthBackB || '',
      depthLayB: prev.depthLayB || '',
      teamALadderBack: prev.matchOddsDepth?.teamABack || [],
      teamALadderLay: prev.matchOddsDepth?.teamALay || [],
      teamBLadderBack: prev.matchOddsDepth?.teamBBack || [],
      teamBLadderLay: prev.matchOddsDepth?.teamBLay || [],
      isTestMatch: false,
      prevBook: prev,
      scoreWinningStage: stage,
    });
    if (!shaped.shaped) return null;

    const now = new Date();
    const matchOddsDepth = {
      teamABack: shaped.teamALadderBack,
      teamALay: shaped.teamALadderLay,
      teamBBack: shaped.teamBLadderBack,
      teamBLay: shaped.teamBLadderLay,
      drawBack: [],
      drawLay: [],
    };
    const nextCached = {
      ...prev,
      teamABack: shaped.teamABack,
      teamALay: shaped.teamALay,
      teamBBack: shaped.teamBBack,
      teamBLay: shaped.teamBLay,
      depthBackA: shaped.depthBackA,
      depthLayA: shaped.depthLayA,
      depthBackB: shaped.depthBackB,
      depthLayB: shaped.depthLayB,
      matchOddsDepth,
      marketStatus: 'OPEN',
      bookmakerBackA: null,
      bookmakerLayA: null,
      bookmakerBackB: null,
      bookmakerLayB: null,
      bookmakerMarketStatus: 'SUSPENDED',
      updatedAt: now,
    };
    this.oddsCache.set(sid, nextCached);
    this.oddsCache.set(altId, nextCached);

    const payload = {
      matchId: sid,
      matchIdNum: Number(sid),
      updatedAt: now,
      marketStatus: 'OPEN',
      runners: [
        {
          name: prev.teamA || score.teamA || 'Team A',
          back: shaped.teamABack,
          lay: shaped.teamALay,
          depthBack: shaped.depthBackA,
          depthLay: shaped.depthLayA,
          backOdds: shaped.teamALadderBack,
          layOdds: shaped.teamALadderLay,
        },
        {
          name: prev.teamB || score.teamB || 'Team B',
          back: shaped.teamBBack,
          lay: shaped.teamBLay,
          depthBack: shaped.depthBackB,
          depthLay: shaped.depthLayB,
          backOdds: shaped.teamBLadderBack,
          layOdds: shaped.teamBLadderLay,
        },
      ],
      matchOddsDepth,
      bookmakerMarketStatus: 'SUSPENDED',
      ballChaloo: Boolean(prev.ballChaloo),
      bookmakerRunners: [
        { name: prev.teamA || score.teamA || 'Team A', back: null, lay: null, depthBack: '', depthLay: '' },
        { name: prev.teamB || score.teamB || 'Team B', back: null, lay: null, depthBack: '', depthLay: '' },
      ],
      winningStageLocked: true,
      winningStageReason: stage.reason,
    };

    const targetIo = io || this.io;
    if (targetIo) {
      oddsSyncEngine.schedule(
        sid,
        payload,
        (stamped) => {
          targetIo.emit('market_odds_update', stamped);
          targetIo.emit('market_odds_update', { ...stamped, matchId: altId });
        },
        { isLive: true, isImmediate: true }
      );
    }

    this.writeQueue.set(sid, {
      ...nextCached,
      teamA: prev.teamA,
      teamB: prev.teamB,
      matchId: sid,
    });
    console.log(
      `[WinningStage] ⚡ Score-triggered 0ms lock for ${sid} (${stage.reason}): A(${shaped.teamABack ?? '-'}/${shaped.teamALay ?? '-'}) B(${shaped.teamBBack ?? '-'}/${shaped.teamBLay ?? '-'}) BM=SUSPENDED`
    );
    return payload;
  }

  async handleDeleted(msg) {
    const eventId = msg.fixtureId || msg.id;
    if (!eventId) return;
    const matchId = this.eventToMatchId.get(eventId);
    if (!matchId) return;

    // ✅ SOFT-DELETE: Use a 2-minute grace period instead of immediate suspension.
    // OddsPapi may send 'deleted' during market recalculation or temporary pauses.
    // If fresh odds arrive within the grace period, the timer is cancelled in processOddsForEvent().
    if (this.deletedGraceTimers.has(eventId)) {
      // Already waiting — don't stack timers
      return;
    }

    console.log(
      `[OddsApiLive] ⏳ Event ${eventId} (match ${matchId}) received 'deleted' — starting 5-min grace period`,
    );

    const timer = setTimeout(
      async () => {
        this.deletedGraceTimers.delete(eventId);
        try {
          const match = await Match.findOne({ matchId });
          if (match && (match.status === 'live' || match.inplay || Boolean(match.score?.overs))) {
            console.log(
              `[OddsApiLive] ⚡ Event ${eventId} (match ${matchId}) is LIVE — keeping market OPEN despite deleted event`,
            );
            return;
          }
        } catch (e) {}
        console.log(
          `[OddsApiLive] ⛔ Grace period expired for event ${eventId} (match ${matchId}) — suspending market`,
        );
        if (this.io) {
          this.io.emit("market_odds_update", {
            matchId: String(matchId),
            marketStatus: "SUSPENDED",
          });
        }
        await this.updateMarketStatus(matchId, "SUSPENDED");
        // Don't remove the event mapping — allow re-linking if the event comes back
      },
      5 * 60 * 1000,
    ); // 5 minutes — cricket markets may pause during innings breaks / rain delays

    this.deletedGraceTimers.set(eventId, timer);
  }

  async handleScoreUpdate(msg) {
    try {
      const payload = msg.payload || msg;
      const eventId = payload.fixtureId || payload.id;
      if (!eventId) return;

      let matchId = this.eventToMatchId.get(eventId);
      if (!matchId) {
        const match = await Match.findOne({
          $or: [{ matchId: eventId }, { oddsApiEventId: eventId }]
        });
        if (match) {
          matchId = match.matchId;
          this.eventToMatchId.set(eventId, matchId);
        }
      }
      if (!matchId) return;

      const { extractLiveScorePayload } = require('./scoreService');
      const matchInDb = await Match.findOne({ matchId });
      if (!matchInDb) return;

      // ✅ GUARD: Never write live scores to a future match (startTime > now + 24h)
      // This prevents leaking scores from a live match (e.g., SA v BAN Test) onto
      // a future match between the same teams (e.g., SA v BAN ODI starting Dec 1).
      if (matchInDb.status === 'upcoming' && matchInDb.startTime) {
        const msUntilStart = new Date(matchInDb.startTime).getTime() - Date.now();
        if (msUntilStart > 24 * 60 * 60 * 1000) {
          console.warn(`[OddsApiLive] ⚠️ Skipping score update for future match ${matchId} (${matchInDb.teamA} v ${matchInDb.teamB}, starts in ${Math.round(msUntilStart / 3600000)}h)`);
          return;
        }
      }

      const liveData = {
        fixtureId: eventId,
        participants: {
          participant1Name: matchInDb.teamA,
          participant2Name: matchInDb.teamB
        },
        tournament: {
          tournamentName: matchInDb.league
        },
        scores: payload.scores || {}
      };

      // If this match is tracked by Roanuz real-time score engine, do not let
      // delayed / synthetic oddspapi run updates overwrite real wickets, overs, and batsmen
      if (matchInDb.roanuzMatchKey) {
        return; // Roanuz is the exclusive authoritative score provider for this fixture
      }
      const scoreProviderManager = require('./scoreProviderManager');
      if (scoreProviderManager.hasCachedScore(matchInDb)) {
        return;
      }

      const parsedScore = extractLiveScorePayload(liveData, matchInDb);
      const teamA_score = parsedScore.teamA_runs;
      const teamB_score = parsedScore.teamB_runs;

      const p1Total = parseInt(teamA_score.split('/')[0], 10) || 0;
      const p2Total = parseInt(teamB_score.split('/')[0], 10) || 0;

      await Match.updateOne(
        { matchId },
        {
          $set: {
            score: {
              teamA_runs: teamA_score,
              teamB_runs: teamB_score,
              teamA_wickets: parsedScore.teamA_wickets,
              teamB_wickets: parsedScore.teamB_wickets,
              overs: parsedScore.overs,
              wickets: parsedScore.wickets,
              target: parsedScore.target,
              runRate: parsedScore.runRate,
              reqRunRate: parsedScore.reqRunRate,
              thisOver: parsedScore.thisOver,
              remRuns: parsedScore.remRuns,
              remBalls: parsedScore.remBalls,
              battingTeam: parsedScore.battingTeam,
              battingTeamName: parsedScore.battingTeamName,
              innings: parsedScore.innings,
              periods: parsedScore.periods,
              lastUpdated: new Date()
            },
            lastUpdated: new Date()
          }
        }
      );

      if (this.io) {
        const scorePayload = {
          matchId: matchId,
          score: parsedScore.battingTeam === 'teamB' ? p2Total : p1Total,
          overs: parsedScore.overs,
          wickets: parsedScore.wickets,
          teamA_wickets: parsedScore.teamA_wickets,
          teamB_wickets: parsedScore.teamB_wickets,
          status: matchInDb.status,
          teamA_runs: teamA_score,
          teamB_runs: teamB_score,
          target: parsedScore.target,
          runRate: parsedScore.runRate,
          reqRunRate: parsedScore.reqRunRate,
          thisOver: parsedScore.thisOver,
          remRuns: parsedScore.remRuns,
          remBalls: parsedScore.remBalls,
          battingTeam: parsedScore.battingTeam,
          battingTeamName: parsedScore.battingTeamName,
          innings: parsedScore.innings,
          periods: parsedScore.periods
        };

        this.io.emit('live_score_update', scorePayload);

        // Also emit with alternate 'id' prefix format so frontend matchId check never fails
        const altId = String(matchId).startsWith('id') ? String(matchId).replace(/^id/, '') : ('id' + String(matchId));
        this.io.emit('live_score_update', {
          ...scorePayload,
          matchId: altId
        });

        const fancyMarketsService = require('./fancyMarketsService');
        const cachedQuotes = this.eventQuotes?.get(eventId) || null;
        fancyMarketsService.handleLiveMatchOdds(matchId, this.io, cachedQuotes);
      }
    } catch (err) {
      console.error('[OddsApiLive] ❌ handleScoreUpdate error:', err.message);
    }
  }

  handleStatusUpdate(msg) {
    const eventId = msg.fixtureId || msg.id;
    if (!eventId) return;
    const matchId = this.eventToMatchId.get(eventId);
    if (!matchId) return;

    const metadata = this.eventMetadata.get(eventId);
    if (metadata) {
      metadata.isLive = msg.status === "live";
      if (msg.statusId != null) metadata.statusId = msg.statusId;
      if (msg.reissuedFixtureId) metadata.reissuedFixtureId = msg.reissuedFixtureId;
    }

    if (msg.reissuedFixtureId) {
      console.log(`[OddsApiLive] 🔁 Status update: Event ${eventId} reissued to ${msg.reissuedFixtureId}. Mapping to match ${matchId}`);
      this.eventToMatchId.set(msg.reissuedFixtureId, matchId);
      if (this.deletedGraceTimers && this.deletedGraceTimers.has(eventId)) {
        clearTimeout(this.deletedGraceTimers.get(eventId));
        this.deletedGraceTimers.delete(eventId);
      }
      Match.findOneAndUpdate(
        { matchId },
        { oddsApiEventId: msg.reissuedFixtureId, reissuedFixtureId: msg.reissuedFixtureId, lastUpdated: new Date() }
      ).catch(() => { });
      MarketOdds.findOneAndUpdate(
        { matchId },
        { oddsApiEventId: msg.reissuedFixtureId, updatedAt: new Date() }
      ).catch(() => { });
    }

    // Real-time Match Completion detection & automated settlement
    const isFinished = Number(msg.statusId) === 2 ||
      String(msg.status || '').toLowerCase() === "finished" ||
      String(msg.status || '').toLowerCase() === "ended" ||
      String(msg.statusName || '').toLowerCase() === "finished";
    if (isFinished) {
      console.log(`[OddsApiLive] 🏆 Live event ${eventId} (match ${matchId}) status updated to Finished. Triggering settlement pipeline...`);
      const { processMatchResults } = require("./resultSettlementService");
      processMatchResults(this.io).catch(e => console.error("[OddsApiLive] Settlement trigger error:", e.message));
    }
  }

  async updateMarketStatus(matchId, status) {
    try {
      await MarketOdds.findOneAndUpdate(
        { matchId },
        { marketStatus: status, updatedAt: new Date() },
      );
      await Match.findOneAndUpdate(
        { matchId },
        { marketStatus: status, bookmakerMarketStatus: status, lastUpdated: new Date() },
      );
    } catch (err) { }
  }

  async flushWriteQueue() {
    if (this.writeQueue.size === 0) return;
    if (Match.db?.readyState !== 1) return;
    const updates = Array.from(this.writeQueue.values());
    this.writeQueue.clear();

    const marketOddsOps = updates.map((update) => ({
      updateOne: {
        filter: { matchId: update.matchId },
        update: {
          $set: {
            matchId: update.matchId,
            oddsApiEventId: update.oddsApiEventId || "",
            teamA: { back: update.teamABack, lay: update.teamALay },
            teamB: { back: update.teamBBack, lay: update.teamBLay },
            bookmaker: update.bookmaker,
            marketStatus: update.marketStatus,
            updatedAt: update.updatedAt,
          },
        },
        upsert: true,
      },
    }));

    const oddsMarketOps = updates.map((update) => ({
      updateOne: {
        filter: { dbMatchId: update.matchId },
        update: {
          $set: {
            dbMatchId: update.matchId,
            oddsApiEventId: update.oddsApiEventId || "",
            teamA: update.teamA,
            teamB: update.teamB,
            teamABack: update.teamABack,
            teamALay: update.teamALay,
            teamBBack: update.teamBBack,
            teamBLay: update.teamBLay,
            bookmaker: update.bookmaker,
            marketStatus: update.marketStatus,
            isLive: update.isLive,
            updatedAt: update.updatedAt,
          },
        },
        upsert: true,
      },
    }));

    const matchOps = updates.map((update) => ({
      updateOne: {
        filter: { matchId: update.matchId },
        update: {
          $set: {
            backOddsA: update.teamABack,
            layOddsA: update.teamALay,
            backOddsB: update.teamBBack,
            layOddsB: update.teamBLay,
            depthBackA: update.depthBackA,
            depthLayA: update.depthLayA,
            depthBackB: update.depthBackB,
            depthLayB: update.depthLayB,
            backOddsDraw: update.backOddsDraw,
            layOddsDraw: update.layOddsDraw,
            depthBackDraw: update.depthBackDraw,
            depthLayDraw: update.depthLayDraw,
            matchOddsDepth: update.matchOddsDepth || null,
            bookmakerBackA: update.bookmakerBackA,
            bookmakerLayA: update.bookmakerLayA,
            bookmakerBackB: update.bookmakerBackB,
            bookmakerLayB: update.bookmakerLayB,
            bookmakerBackDraw: update.bookmakerBackDraw,
            bookmakerLayDraw: update.bookmakerLayDraw,
            bookmakerDepthBackA: update.bookmakerDepthBackA,
            bookmakerDepthLayA: update.bookmakerDepthLayA,
            bookmakerDepthBackB: update.bookmakerDepthBackB,
            bookmakerDepthLayB: update.bookmakerDepthLayB,
            bookmakerDepthBackDraw: update.bookmakerDepthBackDraw || "",
            bookmakerDepthLayDraw: update.bookmakerDepthLayDraw || "",
            bookmakerMarketStatus: update.bookmakerMarketStatus || "OPEN",
            ballChaloo: Boolean(update.ballChaloo),
            ballChalooAt: update.ballChaloo ? update.updatedAt : null,
            tossBackA: update.tossBackA || 1.98,
            tossLayA: update.tossLayA || 2.02,
            tossBackB: update.tossBackB || 1.98,
            tossLayB: update.tossLayB || 2.02,
            tossDepthBackA: update.tossDepthBackA || "",
            tossDepthLayA: update.tossDepthLayA || "",
            tossDepthBackB: update.tossDepthBackB || "",
            tossDepthLayB: update.tossDepthLayB || "",
            tossMarketStatus: update.tossMarketStatus || "OPEN",
            isTestMatch: Boolean(update.isTestMatch),
            bookmaker: update.bookmaker || undefined,
            marketStatus: update.marketStatus || "OPEN",
            lastUpdated: update.updatedAt,
          },
        },
      },
    }));

    try {
      if (marketOddsOps.length > 0) await MarketOdds.bulkWrite(marketOddsOps);
      if (oddsMarketOps.length > 0) await OddsMarket.bulkWrite(oddsMarketOps);
      if (matchOps.length > 0) await Match.bulkWrite(matchOps);
      const redisCache = require('./upstashRedisCache');
      for (const update of updates) {
        const sid = String(update.matchId || '');
        if (!sid) continue;
        const altId = sid.startsWith('id') ? sid.replace(/^id/, '') : ('id' + sid);
        redisCache.del(`bpx:match:${sid}`).catch(() => {});
        redisCache.del(`bpx:match:${sid.toLowerCase()}`).catch(() => {});
        redisCache.del(`bpx:match:${altId}`).catch(() => {});
      }
    } catch (err) {
      console.error("[OddsApiLive] Bulk write error:", err.message);
    }
  }

  async checkStaleOdds() {
    try {
      const staleTime = new Date(Date.now() - STALE_TIMEOUT_MS);
      const staleMarkets = await MarketOdds.find({
        updatedAt: { $lt: staleTime },
        marketStatus: "OPEN",
      });

      for (const market of staleMarkets) {
        const match = await Match.findOne({ matchId: market.matchId });
        if (match && match.status === "live") {
          // Before suspending, attempt one REST recovery poll
          const eventId = this.findEventIdForMatchId(market.matchId);
          if (eventId) {
            try {
              console.log(
                `[OddsApiLive] 🔄 Stale odds detected for match ${market.matchId} — attempting REST recovery before suspending...`,
              );
              const oddsData = await oddsApiRest.getFixtureOdds(eventId, BOOKMAKERS);
              if (oddsData) {
                const dataArray = Array.isArray(oddsData) ? oddsData : [oddsData];
                for (const odd of dataArray) {
                  await this.processOddsForEvent(odd, { isFullSnapshot: true });
                }
                // If processOddsForEvent succeeded, the market will be marked OPEN again
                // Check if it was actually updated
                const refreshedMarket = await MarketOdds.findOne({ matchId: market.matchId });
                if (refreshedMarket && refreshedMarket.updatedAt > staleTime) {
                  console.log(
                    `[OddsApiLive] ✅ REST recovery succeeded for match ${market.matchId} — market stays OPEN`,
                  );
                  continue; // Skip suspension
                }
              }
            } catch (err) {
              console.warn(`[OddsApiLive] ⚠️ REST recovery failed for match ${market.matchId}:`, err.message);
            }
          }

          // If match is active in Roanuz, is in-play, or has a fresh live score, do NOT suspend! Refresh live market to OPEN
          try {
            const scoreProviderManager = require('./scoreProviderManager');
            const isRoanuzActive = match.status === 'live' ||
              match.inplay === true ||
              Boolean(match.score?.overs && match.score.overs !== '0' && match.score.overs !== '0.0') ||
              scoreProviderManager.hasCachedScore(match) ||
              (match.score?.lastUpdated && (Date.now() - new Date(match.score.lastUpdated).getTime() < 60 * 60 * 1000));

            if (isRoanuzActive) {
              console.log(
                `[OddsApiLive] ⚡ Match ${market.matchId} (${match.teamA} v ${match.teamB}) is active via Roanuz — keeping market OPEN.`,
              );
              await MarketOdds.updateOne({ matchId: market.matchId }, { $set: { marketStatus: "OPEN", updatedAt: new Date() } });
              await Match.updateOne({ matchId: market.matchId }, { $set: { marketStatus: "OPEN", bookmakerMarketStatus: "OPEN", lastUpdated: new Date() } });
              if (this.io) {
                this.io.emit("market_odds_update", {
                  matchId: String(market.matchId),
                  marketStatus: "OPEN",
                  bookmakerMarketStatus: "OPEN",
                });
              }
              continue;
            }
          } catch (roanuzErr) { }

          console.log(
            `[OddsApiLive] ⛔ Suspending stale market for match ${market.matchId} (${match.teamA} v ${match.teamB}) — no update for ${Math.round(STALE_TIMEOUT_MS / 60000)} minutes`,
          );
          await this.updateMarketStatus(market.matchId, "SUSPENDED");
          if (this.io) {
            this.io.emit("market_odds_update", {
              matchId: String(market.matchId),
              marketStatus: "SUSPENDED",
            });
          }
        }
      }
    } catch (err) {
      console.error("[OddsApiLive] ❌ checkStaleOdds error:", err.message);
    }
  }

  /**
   * Reverse-lookup: find the odds API event ID for a given DB matchId
   */
  findEventIdForMatchId(matchId) {
    const target = String(matchId);
    for (const [eventId, mSet] of this.eventToMatchIds.entries()) {
      if (mSet.has(target)) return eventId;
    }
    for (const [eventId, mId] of this.eventToMatchId.entries()) {
      if (String(mId) === target) return eventId;
    }
    return null;
  }

  /**
   * Return latest cached normalized Oddspapi quotes for a match if available.
   */
  getCachedEventQuotesForMatch(matchId, roanuzMatchKey = null, explicitEventId = null) {
    const candidates = [explicitEventId, matchId, roanuzMatchKey].filter(Boolean);
    for (const c of candidates) {
      const direct = this.eventQuotes?.get(String(c));
      if (direct && Object.keys(direct).length > 0) return direct;
      const mappedEventId = this.findEventIdForMatchId(c);
      if (mappedEventId) {
        const mapped = this.eventQuotes?.get(mappedEventId);
        if (mapped && Object.keys(mapped).length > 0) return mapped;
      }
    }
    return null;
  }

  async pollLinkedFixtures() {
    try {
      if (this.apiKeyInvalid) return;
      const liveMatches = await Match.find({ status: "live" }).select("matchId oddsApiEventId").lean();
      if (liveMatches.length === 0) return;

      // Ensure every live match with oddsApiEventId or matching unlinked live doc is linked immediately
      const unlinkedLive = [];
      for (const m of liveMatches) {
        if (!this.isMatchIdLinked(m.matchId)) {
          if (m.oddsApiEventId && this.eventMetadata.has(m.oddsApiEventId)) {
            this.addEventMatchLink(m.oddsApiEventId, m.matchId, {
              primary: String(m.matchId) === String(m.oddsApiEventId),
            });
          } else {
            unlinkedLive.push(m);
          }
        }
      }

      if (unlinkedLive.length > 0) {
        if (!this.lastBootstrapAttempt) this.lastBootstrapAttempt = 0;
        const msSinceLastBootstrap = Date.now() - this.lastBootstrapAttempt;
        if (msSinceLastBootstrap > 2 * 60 * 1000) {
          this.lastBootstrapAttempt = Date.now();
          console.log(
            `[OddsApiLive] 🔄 Found ${unlinkedLive.length} unlinked live match(es). Re-bootstrapping...`,
          );
          this.bootstrapUpcomingFixtures().catch(() => { });
        }
      }

      const liveMatchIdSet = new Set(liveMatches.map((m) => String(m.matchId)));
      const eventIdsToPoll = new Set();

      for (const [eventId, mSet] of this.eventToMatchIds.entries()) {
        for (const mId of mSet) {
          if (liveMatchIdSet.has(String(mId))) {
            eventIdsToPoll.add(eventId);
            break;
          }
        }
      }
      for (const [eventId, mId] of this.eventToMatchId.entries()) {
        if (liveMatchIdSet.has(String(mId))) {
          eventIdsToPoll.add(eventId);
        }
      }

      for (const eventId of eventIdsToPoll) {
        const linkedIds = this.getLinkedMatchIds(eventId);
        try {
          console.log(
            `[OddsApiLive] 🔄 Polling REST live odds for event ${eventId} (matches: ${linkedIds.join(', ')})...`,
          );
          const oddsData = await oddsApiRest.getFixtureOdds(
            eventId,
            BOOKMAKERS,
          );
          if (oddsData) {
            console.log(
              `[OddsApiLive] ✅ REST live odds successfully fetched for event ${eventId}`,
            );
            const dataArray = Array.isArray(oddsData) ? oddsData : [oddsData];
            for (const odd of dataArray) {
              await this._enqueueEventTask(eventId, () => this.processOddsForEvent(odd, { isFullSnapshot: true }));
            }
          }
        } catch (err) {
          if (err?.response?.status === 401 || /invalid_api_key|invalid apiKey/i.test(String(err?.response?.data?.message || err?.message || ''))) {
            this.apiKeyInvalid = true;
            this.apiKeyError = err?.response?.data?.message || err.message;
          }
          console.error(
            `[OddsApiLive] ❌ REST live poll failed for event ${eventId}:`,
            err.message,
          );
        }
      }
    } catch (err) { }
  }

  async pollUpcomingFixtures() {
    try {
      const upcomingMatches = await Match.find({ status: "upcoming" });
      if (upcomingMatches.length === 0) return;

      const upcomingMatchIds = new Set(upcomingMatches.map((m) => String(m.matchId)));
      const eventIdsToPoll = new Set();
      for (const [eventId, mSet] of this.eventToMatchIds.entries()) {
        for (const mId of mSet) {
          if (upcomingMatchIds.has(String(mId))) {
            eventIdsToPoll.add(eventId);
            break;
          }
        }
      }
      for (const [eventId, mId] of this.eventToMatchId.entries()) {
        if (upcomingMatchIds.has(String(mId))) {
          eventIdsToPoll.add(eventId);
        }
      }

      for (const eventId of eventIdsToPoll) {
        const linkedIds = this.getLinkedMatchIds(eventId);
        try {
          console.log(
            `[OddsApiLive] 🔄 Polling REST upcoming odds for event ${eventId} (matches: ${linkedIds.join(', ')})...`,
          );
          const oddsData = await oddsApiRest.getFixtureOdds(
            eventId,
            BOOKMAKERS,
          );
          if (oddsData) {
            console.log(
              `[OddsApiLive] ✅ REST upcoming odds successfully fetched for event ${eventId}`,
            );
            const dataArray = Array.isArray(oddsData) ? oddsData : [oddsData];
            for (const odd of dataArray) {
              await this.processOddsForEvent(odd, { isFullSnapshot: true });
            }
          }
        } catch (err) {
          console.error(
            `[OddsApiLive] ❌ REST upcoming poll failed for event ${eventId}:`,
            err.message,
          );
        }
      }

      const unlinkedUpcoming = upcomingMatches.filter(
        (m) => !this.isMatchIdLinked(m.matchId),
      );
      if (unlinkedUpcoming.length > 0) {
        await this.bootstrapUpcomingFixtures();
      }

      // ─── Series Odds Propagation ───
      // For upcoming matches with NO odds (backOddsA is null), find a sibling match
      // in the same series (same teams + same league) that DOES have odds, and copy them.
      // This mirrors bpexch.live behavior where all matches in a series show pre-match odds
      // even though Betfair only opens markets for the nearest match.
      try {
        const noOddsMatches = await Match.find({
          status: "upcoming",
          $or: [{ backOddsA: null }, { backOddsA: { $exists: false } }],
        }).lean();

        if (noOddsMatches.length > 0) {
          const hasOddsMatches = await Match.find({
            status: "upcoming",
            backOddsA: { $ne: null, $exists: true },
          }).lean();

          let propagated = 0;
          for (const noOdds of noOddsMatches) {
            // Find a sibling: same teams (in either order) and similar league
            const sibling = hasOddsMatches.find((has) => {
              const sameTeams =
                (this.normalize(has.teamA) === this.normalize(noOdds.teamA) &&
                  this.normalize(has.teamB) === this.normalize(noOdds.teamB)) ||
                (this.normalize(has.teamA) === this.normalize(noOdds.teamB) &&
                  this.normalize(has.teamB) === this.normalize(noOdds.teamA));
              return sameTeams;
            });

            if (sibling) {
              const needsSwap =
                this.normalize(sibling.teamA) !== this.normalize(noOdds.teamA);

              const teamABack = needsSwap ? sibling.backOddsB : sibling.backOddsA;
              const teamALay = needsSwap ? sibling.layOddsB : sibling.layOddsA;
              const teamBBack = needsSwap ? sibling.backOddsA : sibling.backOddsB;
              const teamBLay = needsSwap ? sibling.layOddsA : sibling.layOddsB;
              const bmBackA = needsSwap ? sibling.bookmakerBackB : sibling.bookmakerBackA;
              const bmLayA = needsSwap ? sibling.bookmakerLayB : sibling.bookmakerLayA;
              const bmBackB = needsSwap ? sibling.bookmakerBackA : sibling.bookmakerBackB;
              const bmLayB = needsSwap ? sibling.bookmakerLayA : sibling.bookmakerLayB;

              const depthBackA = needsSwap ? (sibling.depthBackB || "") : (sibling.depthBackA || "");
              const depthLayA = needsSwap ? (sibling.depthLayB || "") : (sibling.depthLayA || "");
              const depthBackB = needsSwap ? (sibling.depthBackA || "") : (sibling.depthBackB || "");
              const depthLayB = needsSwap ? (sibling.depthLayA || "") : (sibling.depthLayB || "");
              const sibMarketStatus = sibling.marketStatus || "OPEN";
              const sibBmStatus = sibling.bookmakerMarketStatus || "OPEN";

              await Match.updateOne(
                { matchId: noOdds.matchId },
                {
                  $set: {
                    backOddsA: teamABack,
                    layOddsA: teamALay,
                    backOddsB: teamBBack,
                    layOddsB: teamBLay,
                    depthBackA,
                    depthLayA,
                    depthBackB,
                    depthLayB,
                    bookmakerBackA: bmBackA,
                    bookmakerLayA: bmLayA,
                    bookmakerBackB: bmBackB,
                    bookmakerLayB: bmLayB,
                    bookmakerDepthBackA: "",
                    bookmakerDepthLayA: "",
                    bookmakerDepthBackB: "",
                    bookmakerDepthLayB: "",
                    bookmakerMarketStatus: sibBmStatus,
                    marketStatus: sibMarketStatus,
                    lastUpdated: new Date(),
                  },
                },
              );

              // Also update MarketOdds
              await MarketOdds.findOneAndUpdate(
                { matchId: noOdds.matchId },
                {
                  teamABack,
                  teamALay,
                  teamBBack,
                  teamBLay,
                  marketStatus: sibMarketStatus,
                  bookmakerMarketStatus: sibBmStatus,
                  updatedAt: new Date(),
                },
                { upsert: true },
              );

              // Emit to UI
              if (this.io) {
                this.io.emit("market_odds_update", {
                  matchId: String(noOdds.matchId),
                  updatedAt: new Date(),
                  marketStatus: sibMarketStatus,
                  runners: [
                    { name: noOdds.teamA, back: teamABack, lay: teamALay, depthBack: depthBackA, depthLay: depthLayA },
                    { name: noOdds.teamB, back: teamBBack, lay: teamBLay, depthBack: depthBackB, depthLay: depthLayB },
                  ],
                  bookmakerMarketStatus: sibBmStatus,
                  bookmakerRunners: [
                    { name: noOdds.teamA, back: bmBackA, lay: bmLayA, depthBack: "", depthLay: "" },
                    { name: noOdds.teamB, back: bmBackB, lay: bmLayB, depthBack: "", depthLay: "" },
                  ],
                });
              }

              propagated++;
            }
          }

          if (propagated > 0) {
            console.log(
              `[OddsApiLive] 🔗 Series odds propagation: ${propagated} upcoming match(es) inherited odds from siblings`,
            );
          }
        }
      } catch (err) {
        console.warn("[OddsApiLive] Series propagation error:", err.message);
      }
    } catch (err) { }
  }

  async fetchOddsSnapshot() {
    console.log("[OddsApiLive] 📸 Fetching odds snapshot via REST...");
    try {
      const fixtures = await oddsApiRest.getFixturesToday();
      if (fixtures && Array.isArray(fixtures)) {
        for (const fixture of fixtures) {
          if (!shouldIncludeFixture(fixture)) continue;
          if (fixture.fixtureId || fixture.id) {
            this.storeFixtureMetadata(fixture);
            try {
              const oddsData = await oddsApiRest.getFixtureOdds(
                fixture.fixtureId || fixture.id,
                BOOKMAKERS,
              );
              if (oddsData) {
                const dataArray = Array.isArray(oddsData)
                  ? oddsData
                  : [oddsData];
                for (const odd of dataArray) {
                  await this.processOddsForEvent(odd, { isFullSnapshot: true });
                }
              }
            } catch (err) { }
          }
        }
      }
    } catch (err) {
      console.error("[OddsApiLive] ❌ REST snapshot failed:", err.message);
    }
  }

  /**
   * On-demand odds fetch for a specific fixture/match
   * Triggered when a user opens an upcoming match without odds.
   */
  async fetchAndApplyFixtureOdds(fixtureIdOrMatchId) {
    if (!fixtureIdOrMatchId) return false;
    const cleanId = String(fixtureIdOrMatchId).replace(/^id/, '');
    const withPrefix = 'id' + cleanId;

    try {
      let targetEventId = null;
      const targetsToMatch = new Set([cleanId.toLowerCase(), withPrefix.toLowerCase(), String(fixtureIdOrMatchId).toLowerCase()]);
      for (const [eventId, mSet] of this.eventToMatchIds.entries()) {
        for (const mId of mSet) {
          if (targetsToMatch.has(String(mId).trim().toLowerCase())) {
            targetEventId = eventId;
            break;
          }
        }
        if (targetEventId) break;
      }
      if (!targetEventId) {
        for (const [eventId, mId] of this.eventToMatchId.entries()) {
          if (targetsToMatch.has(String(mId).trim().toLowerCase())) {
            targetEventId = eventId;
            break;
          }
        }
      }

      const idRegex = new RegExp('^' + String(fixtureIdOrMatchId).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&') + '$', 'i');
      const matchDoc = await Match.findOne({
        $or: [
          { matchId: idRegex },
          { matchId: cleanId },
          { matchId: withPrefix },
          { roanuzMatchKey: idRegex },
          { oddsApiEventId: idRegex }
        ]
      }).select('oddsApiEventId matchId teamA teamB startTime').lean();

      if (!targetEventId && matchDoc?.oddsApiEventId) {
        targetEventId = matchDoc.oddsApiEventId;
      }

      // If targetEventId is not a valid OddsPapi ID (e.g. Roanuz a-rz key), dynamically find it by team names
      if (!targetEventId || targetEventId.startsWith('a-rz') || targetEventId.startsWith('sr:')) {
        if (matchDoc?.teamA && matchDoc?.teamB) {
          const liveFixtures = (await oddsApiRest.getFixturesLive().catch(() => [])) || [];
          const todayFixtures = (await oddsApiRest.getFixturesToday().catch(() => [])) || [];
          let allCandidates = [...liveFixtures, ...todayFixtures];

          // Also search by match start date (covers recently started / yesterday matches)
          if (matchDoc.startTime) {
            try {
              const matchDate = new Date(matchDoc.startTime).toISOString().split('T')[0];
              const dateFixtures = (await oddsApiRest.getFixturesForDate(matchDate).catch(() => [])) || [];
              allCandidates = [...allCandidates, ...dateFixtures];
            } catch (e) {}
          }

          const normA = this.normalize(matchDoc.teamA);
          const normB = this.normalize(matchDoc.teamB);

          for (const f of allCandidates) {
            const fHome = this.normalize(f.home_team || f.participants?.participant1Name);
            const fAway = this.normalize(f.away_team || f.participants?.participant2Name);
            const homeMatch = fHome === normA || (fHome.length >= 3 && normA.length >= 3 && (fHome.includes(normA) || normA.includes(fHome)));
            const awayMatch = fAway === normB || (fAway.length >= 3 && normB.length >= 3 && (fAway.includes(normB) || normB.includes(fAway)));
            const homeMatchSwap = fHome === normB || (fHome.length >= 3 && normB.length >= 3 && (fHome.includes(normB) || normB.includes(fHome)));
            const awayMatchSwap = fAway === normA || (fAway.length >= 3 && normA.length >= 3 && (fAway.includes(normA) || normA.includes(fAway)));
            if ((homeMatch && awayMatch) || (homeMatchSwap && awayMatchSwap)) {
              const fId = f.fixtureId || f.id;
              this.storeFixtureMetadata(f);
              this.addEventMatchLink(fId, matchDoc.matchId, {
                primary: String(matchDoc.matchId) === String(fId),
              });
              targetEventId = fId;
              Match.updateOne({ _id: matchDoc._id }, { $set: { oddsApiEventId: fId } }).catch(() => {});
              console.log(`[OddsApiLive] 🔗 Dynamically linked ${matchDoc.teamA} v ${matchDoc.teamB} (${matchDoc.matchId}) to OddsPapi event ${fId}`);
              break;
            }
          }
        }
      }

      if (!targetEventId) {
        targetEventId = cleanId;
      }

      console.log(`[OddsApiLive] ⚡ On-demand odds fetch requested for ${fixtureIdOrMatchId} (event ${targetEventId})...`);
      const oddsData = await oddsApiRest.getFixtureOdds(targetEventId, BOOKMAKERS);
      if (oddsData) {
        this.addEventMatchLink(targetEventId, matchDoc?.matchId || fixtureIdOrMatchId);
        const dataArray = Array.isArray(oddsData) ? oddsData : [oddsData];
        for (const odd of dataArray) {
          await this.processOddsForEvent(odd, { isFullSnapshot: true });
        }
        await this.flushWriteQueue();
        console.log(`[OddsApiLive] ✅ On-demand odds successfully applied for ${fixtureIdOrMatchId}`);
        return true;
      }
      return false;
    } catch (err) {
      console.warn(`[OddsApiLive] On-demand odds fetch warning for ${fixtureIdOrMatchId}:`, err.message);
      return false;
    }
  }

  _markFreshExchangeQuote(matchId) {
    if (!matchId) return;
    const now = Date.now();
    const raw = String(matchId).trim();
    const clean = raw.replace(/^id/i, '');
    this.lastExchangeQuoteAt.set(raw, now);
    this.lastExchangeQuoteAt.set(clean, now);
    this.lastExchangeQuoteAt.set(`id${clean}`, now);
  }

  hasFreshExchangeQuotes(matchId, maxAgeMs = 45000) {
    if (!matchId || !this.lastExchangeQuoteAt) return false;
    const raw = String(matchId).trim();
    const clean = raw.replace(/^id/i, '');
    const now = Date.now();
    for (const k of [raw, clean, `id${clean}`]) {
      const ts = this.lastExchangeQuoteAt.get(k) || 0;
      if (ts > 0 && (now - ts) < maxAgeMs) return true;
    }
    return false;
  }

  /**
   * Synchronizes score-derived live odds (including 3-level Betfair-style depth & Bookmaker)
   * when an active live match (e.g. a Roanuz a-rz-* doc or a Test match abandoned by Oddspapi)
   * has missing exchange odds.
   */
  async syncSyntheticOddsForMatch(matchOrId, io = null, { force = false } = {}) {
    try {
      if (io && !this.io) this.io = io;
      const matchId = typeof matchOrId === 'string' ? matchOrId : matchOrId?.matchId;
      if (!matchId) return null;

      const now = Date.now();
      const lastSync = this.syntheticSyncTimes.get(matchId) || 0;
      if (!force && now - lastSync < 1500) {
        return this.oddsCache.get(matchId) || null;
      }
      this.syntheticSyncTimes.set(matchId, now);

      const dbMatch = (typeof matchOrId === 'object' && matchOrId?.teamA && matchOrId?.teamB)
        ? matchOrId
        : (Match.db?.readyState === 1 ? await Match.findOne({ matchId }).lean() : null);
      if (!dbMatch || dbMatch.status === 'completed') return null;

      // Never overwrite active real exchange odds with synthetic-implied odds unless forced
      if (!force && this.hasFreshExchangeQuotes(dbMatch.matchId, 180000)) {
        const existingCached = this.oddsCache.get(dbMatch.matchId);
        if (existingCached && existingCached.bookmaker && existingCached.bookmaker !== 'synthetic-implied') {
          return existingCached;
        }
      }

      const eventId = dbMatch.oddsApiEventId || this.findEventIdForMatchId(dbMatch.matchId) || dbMatch.matchId;
      this.eventMetadata.set(eventId, {
        eventId,
        home: dbMatch.teamA,
        away: dbMatch.teamB,
        league: dbMatch.league,
        commenceTime: dbMatch.startTime ? new Date(dbMatch.startTime).toISOString() : undefined,
        isLive: dbMatch.status === 'live',
      });
      this.addEventMatchLink(eventId, dbMatch.matchId, { primary: true });

      await this.processOddsForEvent({ fixtureId: eventId, odds: {}, _dbMatch: dbMatch });
      if (Match.db?.readyState === 1) {
        await this.flushWriteQueue();
      }
      return this.oddsCache.get(dbMatch.matchId) || null;
    } catch (err) {
      console.warn('[OddsApiLive] syncSyntheticOddsForMatch warning:', err.message);
      return null;
    }
  }

  destroy() {
    if (this.openBetsMatcherInterval) clearInterval(this.openBetsMatcherInterval);
    if (this.writeInterval) clearInterval(this.writeInterval);
    if (this.staleCheckInterval) clearInterval(this.staleCheckInterval);
    if (this.restPollInterval) clearInterval(this.restPollInterval);
    if (this.upcomingPollInterval) clearInterval(this.upcomingPollInterval);
    if (this.wsHeartbeatInterval) clearInterval(this.wsHeartbeatInterval);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    // Clear all soft-delete grace timers
    for (const timer of this.deletedGraceTimers.values()) {
      clearTimeout(timer);
    }
    this.deletedGraceTimers.clear();
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
    }
  }
}

module.exports = new OddsApiLiveService();
