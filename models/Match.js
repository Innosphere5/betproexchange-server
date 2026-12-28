const mongoose = require('mongoose');

const matchSchema = new mongoose.Schema({
  matchId: { type: String, required: true, unique: true, index: true },
  roanuzMatchKey: { type: String, default: null, index: true },
  oddsApiEventId: { type: String, default: null, index: true },
  reissuedFixtureId: { type: String, default: null },
  tournamentId: { type: Number, index: true }, // oddspapi tournament ID
  teamA: { type: String, required: true },
  teamB: { type: String, required: true },
  league: { type: String, required: true },
  sportKey: { type: String, default: 'cricket_ipl' },
  status: { type: String, enum: ['upcoming', 'live', 'completed'], default: 'upcoming' },
  score: {
    teamA_runs: { type: String, default: "0/0" },
    teamB_runs: { type: String, default: "0/0" },
    teamA_wickets: { type: Number, default: 0 },
    teamB_wickets: { type: Number, default: 0 },
    overs: { type: String, default: "0.0" },
    wickets: { type: Number, default: 0 },
    target: { type: Number, default: 0 },
    runRate: { type: String, default: "0.00" },
    reqRunRate: { type: String, default: "0.00" },
    thisOver: { type: [String], default: [] },
    remRuns: { type: Number, default: 0 },
    remBalls: { type: Number, default: 0 },
    battingTeam: { type: String, default: 'teamA' },
    battingTeamName: { type: String, default: '' },
    innings: { type: Number, default: 1 },
    statusText: { type: String, default: '' },
    playStatus: { type: String, default: '' },
    isInningsBreak: { type: Boolean, default: false },
    batsmen: { type: mongoose.Schema.Types.Mixed, default: [] },
    bowler: { type: mongoose.Schema.Types.Mixed, default: null },
    prevOver: { type: [String], default: [] },
    inningsStats: { type: mongoose.Schema.Types.Mixed, default: null },
    lastBall: { type: String, default: '' },
    lastBallEvent: { type: String, default: '' },
    lastBallKey: { type: String, default: '' },
    lastBallSpeakText: { type: String, default: '' },
    periods: { type: mongoose.Schema.Types.Mixed, default: {} },
    lastUpdated: { type: Date, default: Date.now }
  },
  startTime: { type: Date, required: true },
  winner: { type: String, default: null }, // Team name that won
  backOddsA: { type: Number, default: null },
  layOddsA: { type: Number, default: null },
  backOddsB: { type: Number, default: null },
  layOddsB: { type: Number, default: null },
  backOddsDraw: { type: Number, default: null },
  layOddsDraw: { type: Number, default: null },
  depthBackA: { type: String, default: null },
  depthLayA: { type: String, default: null },
  depthBackB: { type: String, default: null },
  depthLayB: { type: String, default: null },
  depthBackDraw: { type: String, default: null },
  depthLayDraw: { type: String, default: null },
  isTestMatch: { type: Boolean, default: false },
  bookmaker: { type: String, default: null },
  marketStatus: { type: String, enum: ['OPEN', 'SUSPENDED', 'CLOSED'], default: null },
  isPriority: { type: Boolean, default: false },
  lastUpdated: { type: Date, default: Date.now },
  completedAt: { type: Date, default: null },

  // ─── Toss Market Fields ──────────────────────────────────────────────────────
  tossBackA: { type: Number, default: null },
  tossLayA: { type: Number, default: null },
  tossBackB: { type: Number, default: null },
  tossLayB: { type: Number, default: null },
  tossDepthBackA: { type: String, default: null },
  tossDepthLayA: { type: String, default: null },
  tossDepthBackB: { type: String, default: null },
  tossDepthLayB: { type: String, default: null },
  tossMarketStatus: { type: String, enum: ['OPEN', 'SUSPENDED', 'CLOSED'], default: null },
  tossWinner: { type: String, default: null }, // Team name that won the toss
  tossDecision: { type: String, default: null }, // 'bat' | 'bowl' | null
  tossSettled: { type: Boolean, default: false }, // Explicit toss settled flag
  tossSettledAt: { type: Date, default: null },

  // ─── Bookmaker Market Fields ──────────────────────────────────────────────
  bookmakerBackA: { type: Number, default: null },
  bookmakerLayA: { type: Number, default: null },
  bookmakerBackB: { type: Number, default: null },
  bookmakerLayB: { type: Number, default: null },
  bookmakerBackDraw: { type: Number, default: null },
  bookmakerLayDraw: { type: Number, default: null },
  bookmakerDepthBackA: { type: String, default: '100' },
  bookmakerDepthLayA: { type: String, default: '100' },
  bookmakerDepthBackB: { type: String, default: '100' },
  bookmakerDepthLayB: { type: String, default: '100' },
  bookmakerDepthBackDraw: { type: String, default: '100' },
  bookmakerDepthLayDraw: { type: String, default: '100' },
  bookmakerMarketStatus: { type: String, enum: ['OPEN', 'SUSPENDED', 'CLOSED'], default: 'OPEN' },
  ballChaloo: { type: Boolean, default: false },
  ballChalooAt: { type: Date, default: null },

  // ─── Fancy Markets Fields ─────────────────────────────────────────────────
  fancyMarkets: {
    type: [{
      name: { type: String, required: true },
      innings: { type: Number, default: null },
      overN: { type: Number, default: null },
      wicketN: { type: Number, default: null },
      isPlayerProp: { type: Boolean, default: false },
      backPrice: { type: Number, default: null },
      backVol: { type: String, default: "100" },
      layPrice: { type: Number, default: null },
      layVol: { type: String, default: "100" },
      status: { type: String, default: 'OPEN' },
      reasons: { type: [String], default: [] },
      topReason: { type: String, default: null },
      statusSince: { type: Date, default: Date.now },
      manualHold: { type: Boolean, default: false },
      maxBet: { type: Number, default: 2000000 }
    }],
    default: []
  },

  // ─── Figure Markets Fields (Last Digit 0-9 grid) ─────────────────────────
  figureMarkets: {
    type: [{
      name: { type: String, required: true },  // e.g. "SOUTH AFRICA LEGENDS 15 OVER TOTAL LAST FIGURE"
      innings: { type: Number, default: null },
      overN: { type: Number, default: null },
      maxBet: { type: Number, default: 100000 },
      status: { type: String, default: 'OPEN' },
      reasons: { type: [String], default: [] },
      topReason: { type: String, default: null },
      statusSince: { type: Date, default: Date.now },
      manualHold: { type: Boolean, default: false },
      digits: {
        type: [{
          digit: { type: Number, required: true },  // 0-9
          odds: { type: Number, default: 8.85 },
          status: { type: String, default: 'OPEN' }
        }],
        default: () => Array.from({ length: 10 }, (_, i) => ({ digit: i, odds: 8.85, status: 'OPEN' }))
      }
    }],
    default: []
  },

  // ─── Even/Odd Markets Fields ──────────────────────────────────────────────
  evenOddMarkets: {
    type: [{
      name: { type: String, required: true },  // e.g. "1st inn 15 Over Run Odd (Kalli)"
      innings: { type: Number, default: null },
      overN: { type: Number, default: null },
      backPrice: { type: Number, default: null },
      backVol: { type: String, default: "100" },
      layPrice: { type: Number, default: null },
      layVol: { type: String, default: "100" },
      status: { type: String, default: 'OPEN' },
      reasons: { type: [String], default: [] },
      topReason: { type: String, default: null },
      statusSince: { type: Date, default: Date.now },
      manualHold: { type: Boolean, default: false },
      maxBet: { type: Number, default: 2000000 }
    }],
    default: []
  },

  // ─── Match Odds 3-Level Depth & Betfair Fancy Markets ───────────────────────
  matchOddsDepth: {
    type: {
      teamABack: [{ price: Number, volume: String }],
      teamALay: [{ price: Number, volume: String }],
      teamBBack: [{ price: Number, volume: String }],
      teamBLay: [{ price: Number, volume: String }],
      drawBack: [{ price: Number, volume: String }],
      drawLay: [{ price: Number, volume: String }]
    },
    default: null
  },

  betfairFancyMarkets: {
    type: [{
      marketId: { type: String },
      name: { type: String, required: true },  // e.g. "1st Innings 10 Overs Line"
      innings: { type: Number, default: null },
      overN: { type: Number, default: null },
      line: { type: Number, default: null },
      backOdds: [{ price: Number, volume: String }],
      layOdds: [{ price: Number, volume: String }],
      status: { type: String, default: 'OPEN' },
      maxBet: { type: Number, default: 2000000 },
      sourceBookmaker: { type: String, default: 'betfair-ex' }
    }],
    default: []
  },

  // ─── Tied Match (Others) Market Fields ────────────────────────────────────
  tiedMatchMarket: {
    type: {
      name: { type: String, default: 'TIED MATCH' },
      maxBet: { type: Number, default: 500000 },
      status: { type: String, default: 'OPEN' },
      reasons: { type: [String], default: [] },
      topReason: { type: String, default: null },
      statusSince: { type: Date, default: Date.now },
      manualHold: { type: Boolean, default: false },
      runners: {
        type: [{
          name: { type: String, required: true },  // "Yes" or "No"
          backOdds: [{ price: Number, volume: String }],
          layOdds: [{ price: Number, volume: String }]
        }],
        default: []
      }
    },
    default: null
  }

});

// Native MongoDB TTL index: automatically purge completed matches 24 hours (86400s) after completedAt
matchSchema.index({ completedAt: 1 }, { expireAfterSeconds: 86400 });

module.exports = mongoose.model('Match', matchSchema);
