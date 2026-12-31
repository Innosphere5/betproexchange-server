const express = require('express');
console.log("==========================================");
console.log("!!! ANTIGRAVITY BACKEND CODE LOADED !!!");
console.log("==========================================");
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
require('dotenv').config();

const compression = require('compression');
const User = require('./models/User');
const Match = require('./models/Match');
const Bet = require('./models/Bet');
const CasinoBet = require('./models/CasinoBet');
const { validateBetLimit } = require('./services/limitService');
const { checkAndMatchOpenBets, expireAndRefundOpenBets, cancelUserOpenBet } = require('./services/openBetMatcher');
const {
  initRoundManager,
  playerReady: casinoPlayerReady,
  playerLeave: casinoPlayerLeave,
  handleSocketDisconnect: casinoSocketDisconnect,
} = require('./services/roundManager');
const {
  initTeenPattiManager,
  playerReady: teenPattiPlayerReady,
  playerLeave: teenPattiPlayerLeave,
  handleSocketDisconnect: teenPattiSocketDisconnect,
} = require('./services/teenPattiManager');
const {
  initAviatorManager,
  playerReady: aviatorPlayerReady,
  playerLeave: aviatorPlayerLeave,
  handleSocketDisconnect: aviatorSocketDisconnect,
} = require('./services/aviatorManager');

const app = express();
const server = http.createServer(app);

// Allowed production frontend origins
const ALLOWED_ORIGINS = [
  'https://www.betproexchange.site',
  'https://betproexchange.site',
  'https://www.betproexchange.online',
  'https://betproexchange.online'
];

const isOriginAllowed = (origin) => {
  // Allow requests with no origin (e.g. mobile apps, curl, server-to-server requests)
  if (!origin) return true;
  
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  
  // Also check optional FRONTEND_URL environment variable if configured
  if (process.env.FRONTEND_URL && origin === process.env.FRONTEND_URL.replace(/\/+$/, '')) {
    return true;
  }

  // Allow Render and Vercel preview/production domains
  if (origin.endsWith('.onrender.com') || origin.endsWith('.vercel.app')) {
    return true;
  }

  // Always allow localhost / 127.0.0.1 / private LAN IPs (10.x, 192.168.x, 172.x) for local testing and dev
  if (
    /^https?:\/\/localhost(:\d+)?$/.test(origin) ||
    /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin) ||
    /^https?:\/\/(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})(:\d+)?$/.test(origin)
  ) {
    return true;
  }

  return false;
};

const corsOptions = {
  origin: (origin, callback) => {
    if (isOriginAllowed(origin)) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'Accept',
    'Origin'
  ],
  exposedHeaders: ['Content-Range', 'X-Content-Range'],
  maxAge: 86400,
  optionsSuccessStatus: 204
};

const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    methods: ["GET", "POST"],
    credentials: true
  },
  // WebSocket-first for lowest latency; long-polling strictly as fallback
  transports: ['websocket', 'polling'],
  // ─── Keep-alive / heartbeat tuning ───────────────────────────────────────
  pingInterval: 10000,
  pingTimeout: 20000,
  upgradeTimeout: 10000,
  maxHttpBufferSize: 1e6
});

const PORT = process.env.PORT || 5000;
app.set('io', io);

// ⚡ Dynamic Room Subscriptions (Scalable WebSocket Channel Partitioning)
io.on('connection', (socket) => {
  socket.on('join_match', (matchId) => {
    if (matchId) {
      socket.join(`match:${matchId}`);
      const altId = String(matchId).startsWith('id') ? String(matchId).replace(/^id/, '') : ('id' + String(matchId));
      socket.join(`match:${altId}`);
    }
  });

  socket.on('leave_match', (matchId) => {
    if (matchId) {
      socket.leave(`match:${matchId}`);
      const altId = String(matchId).startsWith('id') ? String(matchId).replace(/^id/, '') : ('id' + String(matchId));
      socket.leave(`match:${altId}`);
    }
  });

  socket.on('join_user', (userId) => {
    if (userId) {
      const normalized = String(userId).trim();
      socket.join(`user:${normalized}`);
      socket.join(`user:${normalized.toLowerCase()}`);
    }
  });

  // 🎰 Live Casino Room & Ready-to-Start lifecycle
  socket.on('join_casino', () => {
    socket.join('casino');
  });

  socket.on('casino_ready', (payload) => {
    casinoPlayerReady({
      socket,
      userId: payload?.userId || null,
    }).catch((err) => console.warn('[CASINO] Ready error:', err.message));
  });

  socket.on('leave_casino', (payload) => {
    casinoPlayerLeave({
      socket,
      userId: payload?.userId || null,
    });
  });

  // 🃏 Exchange Teen Patti Room & Ready-to-Start lifecycle
  socket.on('join_teenpatti', () => {
    socket.join('teenpatti');
  });

  socket.on('teenpatti_ready', (payload) => {
    teenPattiPlayerReady({
      socket,
      userId: payload?.userId || null,
    }).catch((err) => console.warn('[TEENPATTI] Ready error:', err.message));
  });

  socket.on('leave_teenpatti', (payload) => {
    teenPattiPlayerLeave({
      socket,
      userId: payload?.userId || null,
    });
  });

  // ✈️ Aviator Crash Game Room & Ready-to-Start lifecycle
  socket.on('join_aviator', () => {
    socket.join('aviator');
  });

  socket.on('aviator_ready', (payload) => {
    aviatorPlayerReady({
      socket,
      userId: payload?.userId || null,
    }).catch((err) => console.warn('[AVIATOR] Ready error:', err.message));
  });

  socket.on('leave_aviator', (payload) => {
    aviatorPlayerLeave({
      socket,
      userId: payload?.userId || null,
    });
  });

  socket.on('disconnect', () => {
    casinoSocketDisconnect(socket);
    teenPattiSocketDisconnect(socket);
    aviatorSocketDisconnect(socket);
  });
});

const { sanitizeMongoUri } = require('./utils/mongoUri');

// MongoDB Connection Options & Handler
mongoose.set('bufferCommands', true);

let dbConnectionPromise = null;
const connectDB = () => {
  if (mongoose.connection.readyState === 1) return Promise.resolve();
  if (dbConnectionPromise) return dbConnectionPromise;
  if (!process.env.MONGO_URI) {
    console.warn('⚠️ MONGO_URI not defined');
    return Promise.resolve();
  }

  dbConnectionPromise = mongoose.connect(sanitizeMongoUri(process.env.MONGO_URI), {
    autoIndex: false,
    maxPoolSize: 30,
    minPoolSize: process.env.VERCEL ? 1 : 2,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
    heartbeatFrequencyMS: 10000,
    tls: true,
    tlsAllowInvalidCertificates: true,
  })
    .then(async () => {
      console.log('✅ MongoDB connected successfully');
      Match.syncIndexes().catch(err => console.warn('[MongoDB] Index sync warning:', err.message));
      Bet.syncIndexes().catch(() => {});
      User.syncIndexes().catch(() => {});
      require('./models/Transaction').syncIndexes().catch(() => {});
      require('./models/CasinoRound').syncIndexes().catch(() => {});
      require('./models/TeenPattiHand').syncIndexes().catch(() => {});
      require('./models/AviatorRound').syncIndexes().catch(() => {});
      require('./models/AviatorBet').syncIndexes().catch(() => {});

      // Pre-warm all user credentials into Auth Cache DB in background for <1ms instant login
      const authCacheService = require('./services/authCacheService');
      authCacheService.warmAllUsersAuthCache().catch(() => {});

      // Only run polling loops and background jobs when not in a serverless environment (e.g. Vercel)
      if (!process.env.VERCEL) {
        // Initial fetch
        const { fetchUpcomingMatches } = require('./services/matchService');
        fetchUpcomingMatches(io);

        // Start Cron Jobs (after DB connection)
        const { initMatchFetchJob } = require('./jobs/matchFetch.job');
        initMatchFetchJob(io);
        const { initStatusJob } = require('./jobs/statusUpdate.job');
        initStatusJob(io);
        const { initLiveScoreJob } = require('./jobs/liveScoreJob');
        initLiveScoreJob(io);
        const { initScoreJob } = require('./jobs/scoreUpdate.job');
        initScoreJob(io);
        const { initSettlementJob } = require('./jobs/settlementJob');
        initSettlementJob(io);

        // Initialize odds-api.io v3 Real-Time Odds (WebSocket + REST recovery)
        const oddsApiLiveService = require('./services/oddsApiLiveService');
        oddsApiLiveService.init(io);

        // Initialize Fancy, Figure, Even-Odd, and Tied Match markets real-time engine
        const fancyMarketsService = require('./services/fancyMarketsService');
        fancyMarketsService.init(io);

        // Initialize Suspension Engine (evaluated on stateSeq changes + 1-second timer)
        const suspensionEngine = require('./services/suspension/suspensionEngine.js');
        suspensionEngine.init(io);

        // Initialize Toss Odds Engine (synthetic toss market)
        const { initTossOddsEngine } = require('./services/tossOddsEngine');
        initTossOddsEngine(io);

        // Pre-warm and maintain slim live/active match catalog in L1 + Redis cache
        const { startCatalogWarmer } = require('./services/matchCatalogService');
        startCatalogWarmer();
      }
    })
    .catch(err => {
      console.error('❌ MongoDB Connection/Init Error:', err.message);
      dbConnectionPromise = null;
      // Re-attempt connection after 5 seconds only when not in test suite
      if (process.env.NODE_ENV !== 'test' && !process.env.npm_lifecycle_event?.includes('test')) {
        setTimeout(connectDB, 5000);
      }
    });

  return dbConnectionPromise;
};

// Start DB connection immediately in background if URI is present and not testing
const isTestingEnv = Boolean(process.env.npm_lifecycle_event?.includes('test') || process.env.NODE_ENV === 'test');
if (!isTestingEnv && process.env.MONGO_URI && mongoose.connection.readyState === 0) {
  connectDB().catch(err => console.error('Initial DB connection attempt:', err.message));
}

// 1. CORS Configuration (MUST be registered before routes, body parser, and middleware)
app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));
app.use((req, res, next) => {
  const reqOrigin = req.headers?.origin;
  if (reqOrigin && isOriginAllowed(reqOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Requested-With,Accept,Origin');
    return res.status(204).end();
  }
  next();
});

// ⚡ Direct Socket.IO Engine Middleware: Handles /socket.io polling requests directly in Express
// Essential for serverless platforms like Vercel where requests flow into the Express app directly
app.use((req, res, next) => {
  if (req.path.startsWith('/socket.io')) {
    if (!req.connection) req.connection = req.socket || {};
    if (!req.socket) req.socket = req.connection;
    return io.engine.handleRequest(req, res);
  }
  next();
});

// On-demand Render Starter ($7 plan) safe game engines: start in 0-CPU IDLE until Ready-to-Start
initRoundManager(io);
initTeenPattiManager(io);
initAviatorManager(io);

const matchRoutes = require('./routes/matchRoutes');
const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const adminRoutes = require('./routes/adminRoutes');
const casinoRoutes = require('./routes/casinoRoutes');
const teenPattiRoutes = require('./routes/teenPattiRoutes');
const aviatorRoutes = require('./routes/aviatorRoutes');
const auth = require('./middleware/auth');
const { getEffectiveWalletBalance, isSuperAdminRole } = require('./utils/superAdminWallet');

app.use(compression());

// Instant Roanuz v5 Webhook Push receiver (handles raw gzipped binary or plain JSON)
// Verification probe handlers for Roanuz Console health checks
app.get('/api/webhooks/roanuz', (req, res) => {
  res.status(200).json({ ok: true, service: 'roanuz-webhook' });
});
app.head('/api/webhooks/roanuz', (req, res) => {
  res.status(200).end();
});

app.post('/api/webhooks/roanuz', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
  const configuredSecret = String(process.env.ROANUZ_WEBHOOK_SECRET || '').trim();
  if (configuredSecret) {
    const crypto = require('crypto');
    const provided = String(
      req.headers['x-roanuz-secret'] ||
      req.headers['x-webhook-secret'] ||
      req.headers['rs-webhook-secret'] ||
      req.query?.secret ||
      ''
    ).trim();
    const a = Buffer.from(configuredSecret);
    const b = Buffer.from(provided);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ ok: false, error: 'Invalid webhook secret' });
    }
  }

  // Acknowledge immediately (0ms) so Roanuz never times out or slows push delivery
  res.status(200).json({ ok: true });
  setImmediate(async () => {
    const { roanuzScoreService } = require('./services/roanuzScoreService');
    roanuzScoreService.recordWebhookEvent({ received: true });
    try {
      const { decodeRoanuzPayload, unwrapRoanuzMatchData } = require('./services/roanuzWebsocketService');
      const decoded = decodeRoanuzPayload(req.body);
      const matchData = unwrapRoanuzMatchData(decoded);
      if (!matchData || !matchData.key) {
        roanuzScoreService.recordWebhookEvent({ ignored: true });
        return;
      }
      roanuzScoreService.recordWebhookEvent({ matchKey: matchData.key });
      // Guard against cold-start webhook arriving before MongoDB finishes connecting
      if (mongoose.connection.readyState !== 1 && process.env.MONGO_URI) {
        try {
          await connectDB();
        } catch (_) {}
      }
      await roanuzScoreService.processMatchSnapshot(matchData, null, 'webhook');
    } catch (err) {
      roanuzScoreService.recordWebhookEvent({ error: err.message });
      console.warn('[RoanuzWebhook] Processing error:', err.message);
    }
  });
});

app.use(express.json({ limit: '1mb' }));

// Static human-voice cricket commentary MP3 clips (cached 24h for instant 0ms playback)
app.use(
  ['/api/audio/commentary', '/audio/commentary'],
  express.static(require('path').join(__dirname, 'public', 'audio', 'commentary'), {
    maxAge: '1d',
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    },
  })
);

// ⚡ Database Connection Middleware: Ensures DB connection is ready before ANY route handler executes
// Essential for serverless platforms like Vercel where execution starts without server.listen
app.use(async (req, res, next) => {
  // Never block OPTIONS preflight requests or non-DB public health endpoints
  if (req.method === 'OPTIONS' || req.path === '/' || req.path === '/health' || req.path === '/api/health') {
    return next();
  }

  const isTesting = Boolean(process.env.npm_lifecycle_event?.includes('test') || process.env.NODE_ENV === 'test');
  if (!isTesting && mongoose.connection.readyState !== 1 && process.env.MONGO_URI) {
    try {
      await connectDB();
    } catch (err) {
      console.error('❌ DB connection error in middleware:', err.message);
    }
  }
  next();
});

// ⚡ PERF: HTTP Cache-Control middleware
// Adds sensible caching headers so browsers and Vercel edge cache don't
// refetch the same data on every render / route change.
// Rules:
//   - Auth-sensitive routes → no-store (never cache)
//   - Static / rarely-changing routes → short public cache (5s)
app.use((req, res, next) => {
  const noStore = ['/api/auth', '/api/user', '/api/admin', '/api/casino', '/api/teenpatti', '/api/aviator', '/socket.io'];
  const isPrivate = noStore.some(prefix => req.path.startsWith(prefix));
  if (isPrivate) {
    // Private data & real-time game state — do not cache at any layer
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  } else if (req.method === 'GET') {
    // Public GET routes (match list, odds, scores) — short 5s cache at CDN edge
    res.setHeader('Cache-Control', 'public, max-age=5, stale-while-revalidate=10');
  }
  next();
});

app.use('/api/matches', matchRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/user', userRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/casino', casinoRoutes);
app.use('/api/teenpatti', teenPattiRoutes);
app.use('/api/aviator', aviatorRoutes);

// Official GET /v4/scores endpoint as specified by oddsapi.io
app.get(['/v4/scores', '/api/scores'], async (req, res) => {
  const fixtureId = req.query.fixtureId;
  if (!fixtureId) {
    return res.status(400).json({ error: { message: 'fixtureId is required', code: 'MISSING_PARAM' } });
  }
  try {
    const oddsApiRest = require('./services/oddsApiRest');
    const data = await oddsApiRest.getScores(fixtureId);
    return res.status(200).json(data);
  } catch (err) {
    const Match = require('./models/Match');
    const altMatchId = String(fixtureId).startsWith('id') ? String(fixtureId).replace(/^id/, '') : ('id' + String(fixtureId));
    const match = await Match.findOne({
      $or: [{ matchId: { $in: [fixtureId, altMatchId] } }, { oddsApiEventId: { $in: [fixtureId, altMatchId] } }]
    });
    if (match) {
      if (match.score?.periods && Object.keys(match.score.periods).length > 0) {
        return res.status(200).json({ fixtureId, scores: match.score.periods });
      }
      const p1 = parseInt(String(match.score?.teamA_runs || '0').split(/[\/-]/)[0], 10) || 0;
      const p2 = parseInt(String(match.score?.teamB_runs || '0').split(/[\/-]/)[0], 10) || 0;
      const nowIso = (match.score?.lastUpdated || new Date()).toISOString();
      return res.status(200).json({
        fixtureId,
        scores: {
          "0": { participant1Score: p1, participant2Score: p2, updatedAt: nowIso },
          "1": { participant1Score: p1, participant2Score: 0, updatedAt: nowIso },
          "2": { participant1Score: 0, participant2Score: p2, updatedAt: nowIso }
        }
      });
    }
    return res.status(404).json({ error: { message: 'Fixture scores not found', code: 'NOT_FOUND' } });
  }
});

// When running standalone (node server.js), start listening immediately
if (require.main === module) {
  if (!process.env.VERCEL && !server.listening) {
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`✅ Backend server running on port ${PORT} (All Interfaces)`);
    });
  }

  connectDB();
}

app.get('/', (req, res) => {
  res.send('server working');
});

// Production & Render Health Check Endpoint (must always respond <1s, never block on external Supabase timeouts)
app.get(['/health', '/api/health'], async (req, res) => {
  const state = mongoose.connection.readyState;
  const stateMap = { 0: 'disconnected', 1: 'connected', 2: 'connecting', 3: 'disconnecting' };
  const supabaseService = require('./services/supabaseService');
  const scoreProviderManager = require('./services/scoreProviderManager');
  let supabase = {
    configured: supabaseService.isConfigured(),
    activeNode: supabaseService.nodes?.[supabaseService.activeIndex]?.name || 'primary',
    failoverCount: supabaseService.failoverCount || 0,
  };
  if (req.query?.deep === '1') {
    supabase = await Promise.race([
      supabaseService.healthCheck().catch(e => ({ configured: supabaseService.isConfigured(), error: e.message })),
      new Promise(resolve => setTimeout(() => resolve({ ...supabase, timedOut: true }), 800)),
    ]);
  }
  res.json({
    status: 'ok',
    server: 'running',
    dbState: stateMap[state] || state,
    hasMongoUri: Boolean(process.env.MONGO_URI),
    scoreProvider: scoreProviderManager.getStatus(),
    supabase,
    time: new Date().toISOString()
  });
});

// Redis Cache + Roanuz Live Score + Dual Supabase Health Endpoint (admin/monitoring use)
app.get('/api/pool-status', async (req, res) => {
  try {
    const redisCache = require('./services/upstashRedisCache');
    const supabaseService = require('./services/supabaseService');
    const scoreProviderManager = require('./services/scoreProviderManager');
    const supabase = await supabaseService.healthCheck().catch(e => ({ configured: supabaseService.isConfigured(), error: e.message }));
    res.json({
      ok: true,
      scoreProvider: scoreProviderManager.getStatus(),
      cache: redisCache.getStats(),
      supabase,
      uptime: Math.floor(process.uptime()) + 's',
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Wallet Endpoint
app.get('/api/user/wallet', auth, async (req, res) => {
  try {
    const user = await User.findOne({ username: req.user.userId });
    res.json({
      balance: getEffectiveWalletBalance(user),
      credit: isSuperAdminRole(user) ? 0 : (user ? (user.credit || 0) : 0)
    });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Helper: Validate odds strictly against currently active shown market odds
function matchesTeamName(runnerStr, teamStr) {
  if (!runnerStr || !teamStr) return false;
  const r = runnerStr.trim().toLowerCase();
  const t = teamStr.trim().toLowerCase();
  return r === t || r.includes(t) || t.includes(r);
}

function getValidMarketOddsList(matchInDb, runner, betType, marketType) {
  const normRunner = String(runner || '').trim().toLowerCase();
  const type = (betType || 'back').toLowerCase();
  const mType = (marketType || 'match_odds').toLowerCase();

  // 1. Universal Toss Odds: strictly 1.98 for Back, 2.02 for Lay across all matches
  if (mType === 'toss') {
    return type === 'lay' ? [2.02] : [1.98];
  }

  const teamAName = String(matchInDb.teamA || '').trim();
  const teamBName = String(matchInDb.teamB || '').trim();
  const isTossRunnerName = normRunner.includes('to win the toss');
  const isTeamA = !isTossRunnerName && matchesTeamName(normRunner, teamAName);
  const isTeamB = !isTossRunnerName && matchesTeamName(normRunner, teamBName);
  const isDraw = normRunner === 'the draw' || normRunner === 'draw' || normRunner === 'x';

  // 2. Bookmaker Market
  if (mType === 'bookmaker') {
    const { computeBookmakerOdds } = require('./services/oddsApiLiveService');
    const derivedBm = (!matchInDb.bookmakerBackA || !matchInDb.bookmakerBackB)
      ? computeBookmakerOdds({
          teamABack: matchInDb.backOddsA,
          teamALay: matchInDb.layOddsA,
          teamBBack: matchInDb.backOddsB,
          teamBLay: matchInDb.layOddsB,
          drawBack: matchInDb.backOddsDraw,
          drawLay: matchInDb.layOddsDraw,
          isTestMatch: Boolean(matchInDb.isTestMatch),
        })
      : {};

    if (isTeamA) {
      if (type === 'back') {
        const list = [];
        if (matchInDb.bookmakerBackA) list.push(Number(matchInDb.bookmakerBackA));
        else if (derivedBm.bmBackA) list.push(Number(derivedBm.bmBackA));
        else if (matchInDb.backOddsA) list.push(Number(matchInDb.backOddsA));
        return list;
      } else {
        const list = [];
        if (matchInDb.bookmakerLayA) list.push(Number(matchInDb.bookmakerLayA));
        else if (derivedBm.bmLayA) list.push(Number(derivedBm.bmLayA));
        else if (matchInDb.layOddsA) list.push(Number(matchInDb.layOddsA));
        return list;
      }
    } else if (isTeamB) {
      if (type === 'back') {
        const list = [];
        if (matchInDb.bookmakerBackB) list.push(Number(matchInDb.bookmakerBackB));
        else if (derivedBm.bmBackB) list.push(Number(derivedBm.bmBackB));
        else if (matchInDb.backOddsB) list.push(Number(matchInDb.backOddsB));
        return list;
      } else {
        const list = [];
        if (matchInDb.bookmakerLayB) list.push(Number(matchInDb.bookmakerLayB));
        else if (derivedBm.bmLayB) list.push(Number(derivedBm.bmLayB));
        else if (matchInDb.layOddsB) list.push(Number(matchInDb.layOddsB));
        return list;
      }
    } else if (isDraw) {
      if (type === 'back') {
        const list = [];
        if (matchInDb.bookmakerBackDraw) list.push(Number(matchInDb.bookmakerBackDraw));
        else if (derivedBm.bmBackDraw) list.push(Number(derivedBm.bmBackDraw));
        else if (matchInDb.backOddsDraw) list.push(Number(matchInDb.backOddsDraw));
        return list;
      } else {
        const list = [];
        if (matchInDb.bookmakerLayDraw) list.push(Number(matchInDb.bookmakerLayDraw));
        else if (derivedBm.bmLayDraw) list.push(Number(derivedBm.bmLayDraw));
        else if (matchInDb.layOddsDraw) list.push(Number(matchInDb.layOddsDraw));
        return list;
      }
    }
    return [];
  }

  // 3. Figure Market (Universal rate 8.85)
  if (mType === 'figure') {
    return [8.85];
  }

  // 4. Betfair Fancy Market (line market: backOdds/layOdds contain active run lines)
  if (mType === 'betfair_fancy') {
    if (Array.isArray(matchInDb.betfairFancyMarkets)) {
      const item = matchInDb.betfairFancyMarkets.find(
        f => normRunner.includes(String(f.name).toLowerCase()) || String(f.name).toLowerCase().includes(normRunner)
      );
      if (item) {
        const list = type === 'lay' ? (item.layOdds || []) : (item.backOdds || []);
        const prices = list.map(o => Number(o.price)).filter(p => !isNaN(p) && p > 0);
        if (prices.length > 0) return prices;
        if (item.line != null && !isNaN(Number(item.line))) return [Number(item.line)];
      }
    }
    return [];
  }

  // 4b. Fancy Market
  if (mType === 'fancy') {
    if (Array.isArray(matchInDb.fancyMarkets)) {
      const item = matchInDb.fancyMarkets.find(f => normRunner.includes(String(f.name).toLowerCase()) || String(f.name).toLowerCase().includes(normRunner));
      if (item) {
        const p = type === 'lay' ? (item.layPrice || 1.95) : (item.backPrice || 1.95);
        return p ? [Number(p)] : [1.95];
      }
    }
    return [1.95];
  }

  // 5. Even / Odd Market
  if (mType === 'even_odd') {
    if (Array.isArray(matchInDb.evenOddMarkets)) {
      const item = matchInDb.evenOddMarkets.find(eo => normRunner.includes(String(eo.name).toLowerCase()) || String(eo.name).toLowerCase().includes(normRunner));
      if (item) {
        const p = type === 'lay' ? eo.layPrice : eo.backPrice;
        return p ? [Number(p)] : [];
      }
    }
    return [];
  }

  // 6. Tied Match Market
  if (mType === 'tied_match') {
    if (matchInDb.tiedMatchMarket?.runners) {
      const isYes = normRunner.includes('yes');
      const isNo = normRunner.includes('no');
      const runnerItem = matchInDb.tiedMatchMarket.runners.find(r => {
        const rName = String(r.name).toLowerCase();
        return (isYes && rName === 'yes') || (isNo && rName === 'no');
      });
      if (runnerItem) {
        const oddsList = type === 'back' ? (runnerItem.backOdds || []) : (runnerItem.layOdds || []);
        return oddsList.map(o => Number(o.price)).filter(p => !isNaN(p) && p > 0);
      }
    }
    return [];
  }

  // 7. Match Odds (standard + multi-level ladder depth)
  const collectLadder = (topVal, depthList) => {
    const prices = [];
    if (topVal != null && Number(topVal) > 0) prices.push(Number(topVal));
    if (Array.isArray(depthList)) {
      for (const d of depthList) {
        const p = Number(d?.price);
        if (Number.isFinite(p) && p > 0 && !prices.some(x => Math.abs(x - p) < 0.001)) {
          prices.push(p);
        }
      }
    }
    return prices;
  };

  if (isTeamA) {
    return type === 'back'
      ? collectLadder(matchInDb.backOddsA, matchInDb.matchOddsDepth?.teamABack)
      : collectLadder(matchInDb.layOddsA, matchInDb.matchOddsDepth?.teamALay);
  } else if (isTeamB) {
    return type === 'back'
      ? collectLadder(matchInDb.backOddsB, matchInDb.matchOddsDepth?.teamBBack)
      : collectLadder(matchInDb.layOddsB, matchInDb.matchOddsDepth?.teamBLay);
  } else if (isDraw) {
    return type === 'back'
      ? collectLadder(matchInDb.backOddsDraw, matchInDb.matchOddsDepth?.drawBack)
      : collectLadder(matchInDb.layOddsDraw, matchInDb.matchOddsDepth?.drawLay);
  }

  return [];
}

/** Helper to check whether a market is currently suspended (SUSPENSION_ENGINE_CONTEXT.md) */
function isMarketSuspended(matchInDb, runner, marketType) {
  if (!matchInDb) return true;
  const mType = (marketType || 'match_odds').toLowerCase();
  const normRunner = String(runner || '').toLowerCase();

  // Figure Market is universally OPEN at 8.85 and never suspended while match is active
  if (mType === 'figure') {
    return false;
  }

  if (mType === 'betfair_fancy') {
    const list = Array.isArray(matchInDb.betfairFancyMarkets) ? matchInDb.betfairFancyMarkets : [];
    const item = list.find(
      f => normRunner.includes(String(f.name).toLowerCase()) || String(f.name).toLowerCase().includes(normRunner)
    );
    if (!item || item.status === 'SUSPENDED') return true;
  }

  if (mType === 'fancy' && Array.isArray(matchInDb.fancyMarkets)) {
    const item = matchInDb.fancyMarkets.find(f => normRunner.includes(String(f.name).toLowerCase()) || String(f.name).toLowerCase().includes(normRunner));
    if (item && item.status === 'SUSPENDED') return true;
  }

  if (mType === 'even_odd' && Array.isArray(matchInDb.evenOddMarkets)) {
    const item = matchInDb.evenOddMarkets.find(eo => normRunner.includes(String(eo.name).toLowerCase()) || String(eo.name).toLowerCase().includes(normRunner));
    if (item && item.status === 'SUSPENDED') return true;
  }

  if (mType === 'tied_match' && matchInDb.tiedMatchMarket) {
    if (matchInDb.tiedMatchMarket.status === 'SUSPENDED') return true;
  }

  return false;
}

// Push status changes to clients by SSE (Section 5)
app.get('/api/matches/:matchId/suspension-stream', (req, res) => {
  const suspensionEngine = require('./services/suspension/suspensionEngine.js');
  suspensionEngine.handleSSEStream(req, res);
});

// Bet Placement Endpoint
app.post('/api/user/bet', auth, async (req, res) => {
  try {
    const { matchId, runner, stake, odds, isLive, type, marketType, orderMode, isOpenBetOrder } = req.body;
    const resolvedMarketType = String(marketType || 'match_odds').trim().toLowerCase() || 'match_odds';
    if (!matchId) return res.status(400).json({ error: 'Missing matchId' });
    if (!stake || isNaN(stake) || stake <= 0) return res.status(400).json({ error: 'Invalid stake' });
    if ((resolvedMarketType === 'match_odds' || resolvedMarketType === 'bookmaker') && String(runner || '').toLowerCase().includes('to win the toss')) {
      return res.status(400).json({ error: 'Invalid toss runner for this market' });
    }

    // Section 0 Gate: Paper mode by default; real money needs REAL_MONEY_ENABLED=true + LEGAL_SIGNOFF_REF
    const isPaperMode = process.env.PAPER_MODE !== 'false';
    const realMoneyAllowed = process.env.REAL_MONEY_ENABLED === 'true' && Boolean(process.env.LEGAL_SIGNOFF_REF);
    if (!isPaperMode && !realMoneyAllowed) {
      return res.status(403).json({ error: 'Real money wagering disabled without legal signoff ref' });
    }

    const numOdds = parseFloat(odds);
    const isLineMarket = resolvedMarketType === 'betfair_fancy';
    if (isNaN(numOdds) || (isLineMarket ? numOdds <= 0 : numOdds <= 1)) {
      return res.status(400).json({ error: 'Bet not placed to this market' });
    }
    if (!isLineMarket && numOdds >= 100) {
      return res.status(400).json({ error: 'Bet cannot be placed when odds are 100 or above', cancelled: true });
    }

    // Validate match, limits, and active match bets in parallel using lean projected queries (<40ms)
    const altMatchId = String(matchId).startsWith('id') ? String(matchId).replace(/^id/, '') : ('id' + String(matchId));
    const cleanMatchId = String(matchId).replace(/^id/, '');
    const baseMatchSelect = [
      'matchId teamA teamB league status startTime sportKey isTestMatch',
      'marketStatus bookmakerMarketStatus tossMarketStatus tossWinner',
      'backOddsA layOddsA backOddsB layOddsB backOddsDraw layOddsDraw matchOddsDepth',
      'bookmakerBackA bookmakerLayA bookmakerBackB bookmakerLayB bookmakerBackDraw bookmakerLayDraw',
      'tossBackA tossLayA tossBackB tossLayB'
    ].join(' ');
    const marketSpecificField = resolvedMarketType === 'betfair_fancy'
      ? ' betfairFancyMarkets'
      : resolvedMarketType === 'fancy'
        ? ' fancyMarkets'
        : resolvedMarketType === 'even_odd'
          ? ' evenOddMarkets'
          : resolvedMarketType === 'tied_match'
            ? ' tiedMatchMarket'
            : '';

    const redisCache = require('./services/upstashRedisCache');
    const { resolveUserEffectiveLimits } = require('./services/limitService');
    const cachedBetMatch = redisCache.getBetMatch(cleanMatchId);
    const cachedUserMatchBets = redisCache.getUserMatchBets(req.user.userId, cleanMatchId);
    const [activeMatchDocInitial, preResolvedLimits, existingActiveBets] = await Promise.all([
      cachedBetMatch !== null
        ? Promise.resolve(cachedBetMatch)
        : Match.findOne({ matchId: { $in: [matchId, altMatchId] } }).select(baseMatchSelect + marketSpecificField).lean(),
      resolveUserEffectiveLimits(req.user.userId),
      cachedUserMatchBets !== null
        ? Promise.resolve(cachedUserMatchBets)
        : Bet.find({
            userId: req.user.userId,
            matchId: { $in: [matchId, cleanMatchId, altMatchId] },
            status: { $in: ['MATCHED', 'matched', 'pending', 'OPEN', 'open', 'unmatched'] },
          }).select('matchId runner stake odds type marketType status lockedAmount exposureGroup').lean(),
    ]);

    if (cachedBetMatch === null && activeMatchDocInitial) {
      redisCache.setBetMatch(cleanMatchId, activeMatchDocInitial, 1000);
    }

    let activeMatchDoc = activeMatchDocInitial;
    if (!activeMatchDoc) {
      return res.status(404).json({ error: 'Match not found or is no longer available' });
    }
    if (activeMatchDoc.status === 'completed' || activeMatchDoc.status === 'cancelled') {
      return res.status(400).json({ error: 'This match has already concluded' });
    }
    if (resolvedMarketType === 'bookmaker' && activeMatchDoc.bookmakerMarketStatus === 'CLOSED') {
      return res.status(400).json({ error: 'Bookmaker market is closed for this match' });
    }
    if (activeMatchDoc.marketStatus === 'CLOSED') {
      return res.status(400).json({ error: 'Market is closed for this match' });
    }

    // Enforce suspension check
    if (isMarketSuspended(activeMatchDoc, runner, resolvedMarketType)) {
      return res.status(400).json({ error: 'Market is currently suspended' });
    }

    // Enforce toss market validation: strictly closed for live or completed matches
    if (resolvedMarketType === 'toss') {
      const isStartedOrLive = activeMatchDoc.status === 'live' || activeMatchDoc.status === 'completed' || activeMatchDoc.status === 'resulted' || (activeMatchDoc.startTime && new Date() >= new Date(activeMatchDoc.startTime));
      if (isStartedOrLive || activeMatchDoc.tossMarketStatus === 'CLOSED' || activeMatchDoc.tossWinner) {
        return res.status(400).json({ error: 'Toss betting is closed for this match (toss already completed)' });
      }
    }

    // Acceptance delay D per PRICING_ENGINE_CONTEXT.md / SUSPENSION_ENGINE_CONTEXT.md Section 5
    const acceptanceDelayMs = parseInt(process.env.ACCEPTANCE_DELAY_MS || '0', 10);
    if (acceptanceDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, acceptanceDelayMs));
      const freshMatch = await Match.findOne({ matchId: { $in: [matchId, altMatchId] } }).select(baseMatchSelect + marketSpecificField).lean();
      if (!freshMatch || freshMatch.status === 'completed' || freshMatch.status === 'cancelled' || isMarketSuspended(freshMatch, runner, resolvedMarketType)) {
        return res.status(400).json({ error: 'Market was suspended during acceptance delay' });
      }
      activeMatchDoc = freshMatch;
    }

    // Always overlay fresh in-memory live exchange odds over MongoDB/Redis 1s cache so
    // bet placement & open-bet checks compare against the exact current live rate.
    try {
      const oddsApiLiveService = require('./services/oddsApiLiveService');
      const liveCached =
        oddsApiLiveService.oddsCache?.get(matchId) ||
        oddsApiLiveService.oddsCache?.get(cleanMatchId) ||
        oddsApiLiveService.oddsCache?.get(altMatchId) ||
        null;
      if (liveCached && (liveCached.teamABack !== undefined || liveCached.teamALay !== undefined)) {
        activeMatchDoc = {
          ...activeMatchDoc,
          backOddsA: liveCached.teamABack,
          layOddsA: liveCached.teamALay,
          backOddsB: liveCached.teamBBack,
          layOddsB: liveCached.teamBLay,
          backOddsDraw: liveCached.backOddsDraw ?? activeMatchDoc.backOddsDraw,
          layOddsDraw: liveCached.layOddsDraw ?? activeMatchDoc.layOddsDraw,
          matchOddsDepth: liveCached.matchOddsDepth || activeMatchDoc.matchOddsDepth,
          bookmakerBackA: liveCached.bookmakerBackA ?? activeMatchDoc.bookmakerBackA,
          bookmakerLayA: liveCached.bookmakerLayA ?? activeMatchDoc.bookmakerLayA,
          bookmakerBackB: liveCached.bookmakerBackB ?? activeMatchDoc.bookmakerBackB,
          bookmakerLayB: liveCached.bookmakerLayB ?? activeMatchDoc.bookmakerLayB,
          marketStatus: liveCached.marketStatus ?? activeMatchDoc.marketStatus,
          bookmakerMarketStatus: liveCached.bookmakerMarketStatus ?? activeMatchDoc.bookmakerMarketStatus,
          ballChaloo: liveCached.ballChaloo ?? activeMatchDoc.ballChaloo,
        };
      }
    } catch (_) {}

    // Evaluate directional odds & order mode against fresh market prices
    const { calculatePlacementDelta, evaluateOddsExecution } = require('./services/exposureEngine');
    const betType = (type || 'back').toLowerCase();
    const resolvedOrderMode = String(orderMode || (isOpenBetOrder ? 'OPEN' : 'MARKET')).toUpperCase() === 'OPEN' ? 'OPEN' : 'MARKET';
    const validOdds = getValidMarketOddsList(activeMatchDoc, runner, betType, resolvedMarketType);
    const execDecision = evaluateOddsExecution({
      betType,
      marketType: resolvedMarketType,
      requestedOdds: numOdds,
      validOdds,
      orderMode: resolvedOrderMode,
      allowAboveRateMatch: true,
    });

    if (execDecision.action === 'CANCEL') {
      if (io) {
        io.emit('bet_cancelled', {
          userId: req.user.userId,
          matchId,
          runner,
          odds: numOdds,
          reason: execDecision.reason,
        });
      }
      return res.status(400).json({ error: execDecision.reason, cancelled: true });
    }

    const initialStatus = execDecision.action === 'OPEN' ? 'OPEN' : 'MATCHED';
    const isOpenBet = initialStatus === 'OPEN';
    const finalOdds = Number(execDecision.executionOdds || numOdds);

    const officialMatchName = (activeMatchDoc.teamA && activeMatchDoc.teamB)
      ? `${activeMatchDoc.teamA} v ${activeMatchDoc.teamB}`
      : (req.body.matchName || 'Cricket Match');

    // Calculate potential profit accurately (Betfair Fancy lines use 1:1 even money instead of decimal multiplier)
    const potentialProfit = isLineMarket
      ? Math.round(stake)
      : (betType === 'back' ? Math.round(stake * (finalOdds - 1)) : Math.round(stake));

    // Resolve accurate category based on marketType and match sportKey
    let betCategory = resolvedMarketType || 'cricket';
    if (!resolvedMarketType || resolvedMarketType === 'match_odds') {
      const sport = (activeMatchDoc.sportKey || '').toLowerCase();
      if (sport.includes('soccer') || sport.includes('football')) betCategory = 'soccer';
      else if (sport.includes('tennis')) betCategory = 'tennis';
      else if (sport.includes('horse') || sport.includes('race')) betCategory = 'races';
      else if (sport.includes('greyhound')) betCategory = 'greyhound';
      else betCategory = 'cricket';
    }

    // Validate hierarchical max bet sizes and profit limits (preResolvedLimits prevents redundant hierarchy lookups)
    await validateBetLimit(req.user.userId, betCategory, stake, potentialProfit, preResolvedLimits);

    const candidateBetObj = {
      matchId,
      runner,
      stake: Math.round(Number(stake)),
      odds: finalOdds,
      type: betType,
      marketType: resolvedMarketType,
    };
    const exposureResult = calculatePlacementDelta({
      existingBets: existingActiveBets,
      candidateBet: candidateBetObj,
      isOpenBet,
      matchDoc: activeMatchDoc,
    });

    const userQuery = exposureResult.requiredBalance > 0
      ? { username: req.user.userId, walletBalance: { $gte: exposureResult.requiredBalance } }
      : { username: req.user.userId };

    const user = await User.findOneAndUpdate(
      userQuery,
      { $inc: { walletBalance: -exposureResult.walletDelta } },
      { returnDocument: 'after', projection: { walletBalance: 1, credit: 1, username: 1 } }
    ).lean();

    if (!user) {
      const balDoc = await User.findOne({ username: req.user.userId }).select('walletBalance').lean();
      const avail = balDoc ? Math.floor(Number(balDoc.walletBalance || 0)) : 0;
      const reqBal = Math.round(exposureResult.requiredBalance || 0);
      return res.status(400).json({
        error: `Insufficient balance for bet liability (Required: ${reqBal.toLocaleString()}, Available: ${avail.toLocaleString()})`
      });
    }

    const newBet = new Bet({
      userId: req.user.userId,
      matchId,
      matchName: officialMatchName,
      runner,
      stake: Math.round(Number(stake)),
      odds: finalOdds,
      effectiveOdds: initialStatus === 'MATCHED' ? finalOdds : null,
      isLive: Boolean(isLive),
      type: betType,
      marketType: resolvedMarketType,
      status: initialStatus,
      lockedAmount: exposureResult.walletDelta,
      exposureGroup: exposureResult.exposureGroup,
      orderMode: resolvedOrderMode,
    });
    await newBet.save();

    const { calculateMatchExposureBooks, normalizeBetMarketType } = require('./services/matchBetsHelper');
    const savedBetObj = newBet.toObject ? newBet.toObject() : newBet;
    const allUserMatchBets = [...existingActiveBets, savedBetObj];
    redisCache.setUserMatchBets(req.user.userId, cleanMatchId, allUserMatchBets, 15000);
    const isTestMatch = Boolean(activeMatchDoc.isTestMatch || activeMatchDoc.backOddsDraw != null);
    const matchedOnlyBets = allUserMatchBets.filter(
      (b) => !['open', 'unmatched', 'pending'].includes(String(b?.status || '').trim().toLowerCase())
    );
    const userExposureBook = calculateMatchExposureBooks({
      betList: matchedOnlyBets,
      teamA: activeMatchDoc.teamA,
      teamB: activeMatchDoc.teamB,
      isTestMatch,
      isAdminPerspective: false,
    });
    const formattedBet = {
      id: newBet._id.toString(),
      runner: newBet.runner,
      price: newBet.odds,
      size: newBet.stake,
      stake: newBet.stake,
      sharePercent: null,
      parentStake: newBet.stake,
      better: newBet.userId,
      master: preResolvedLimits?.parentUsername || 'Direct',
      type: newBet.type || 'back',
      marketType: normalizeBetMarketType(savedBetObj),
      isLive: Boolean(newBet.isLive),
      status: newBet.status,
      createdAt: newBet.createdAt,
    };

    if (io) {
      io.emit('bet_placed', {
        matchId,
        bet: newBet,
        formattedBet,
        isOpenBet,
        userId: req.user.userId,
      });
      io.emit('wallet_updated', { userId: req.user.userId, balance: user.walletBalance });
    }

    // ⚡ Atomic Upstash Redis Wallet & Downline Exposure Cache update on bet placement
    try {
      const redisCache = require('./services/upstashRedisCache');
      redisCache.setUserWallet(req.user.userId, {
        balance: user.walletBalance,
        credit: user.credit || 0
      }, 15000).catch(() => {});
      redisCache.invalidateAllDownlineCaches().catch(() => {});
    } catch (rErr) {}

    // Brand-new OPEN bets were just verified against live odds above and stay OPEN
    // until a subsequent live odds tick reaches their exact requested rate in oddsApiLiveService.

    const releasedAmount = exposureResult.walletDelta < 0 ? Math.abs(exposureResult.walletDelta) : 0;
    res.json({
      success: true,
      balance: user.walletBalance,
      bet: newBet,
      formattedBet,
      isOpenBet,
      walletDelta: exposureResult.walletDelta,
      releasedExposure: releasedAmount,
      exposure: userExposureBook.expMap,
      userExposure: userExposureBook.expMap,
      tossExposure: userExposureBook.byMarket?.toss || {},
      exposureByMarket: userExposureBook.byMarket,
      message: isOpenBet
        ? `Open bet placed @ ${finalOdds}. It will be matched when market odds reach this rate, or refunded if match concludes.`
        : (releasedAmount > 0
            ? `Bet hedged @ ${finalOdds}. Released ${releasedAmount} exposure back to wallet.`
            : `Bet placed successfully @ ${finalOdds}.`)
    });
  } catch (err) {
    console.error('[BET PLACEMENT ERROR]', err);
    res.status(500).json({ error: err.message || 'Bet placement failed' });
  }
});

// Cancel Open Bet Endpoint
app.post('/api/user/bets/:betId/cancel', auth, async (req, res) => {
  try {
    const result = await cancelUserOpenBet(req.params.betId, req.user.userId, io);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to cancel open bet' });
  }
});

// 404 Handler
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

// Global Error Handler
app.use((err, req, res, next) => {
  console.error('SERVER ERROR:', err);

  const reqOrigin = req.headers?.origin;
  if (reqOrigin && isOriginAllowed(reqOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }

  // Handle specific body-parser errors
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }

  res.status(err.status || 500).json({
    error: err.message || 'Internal Server Error',
    details: process.env.NODE_ENV === 'development' ? err.stack : undefined
  });
});

// Capture uncaught exceptions & unhandled rejections cleanly without crashing the deployment process
process.on('uncaughtException', (err) => {
  console.error('💥 UNCAUGHT EXCEPTION (kept server alive):', err?.stack || err?.message || err);
});

process.on('unhandledRejection', (err) => {
  console.error('💥 UNHANDLED REJECTION (kept server alive):', err?.stack || err?.message || err);
});

module.exports = app;
module.exports.app = app;
module.exports.server = server;


