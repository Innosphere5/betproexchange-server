const mongoose = require('mongoose');

const aviatorRoundSchema = new mongoose.Schema({
  roundId: { type: String, required: true, unique: true },
  status: {
    type: String,
    enum: ['BETTING', 'FLYING', 'CRASHED'],
    required: true,
    index: true,
  },
  crashPoint: { type: Number, required: true },
  seedHash: { type: String, required: true },
  serverSeed: { type: String, required: true },
  totalBets: { type: Number, default: 0 },
  totalStaked: { type: Number, default: 0 },
  totalPayout: { type: Number, default: 0 },
  flightStartedAt: { type: Date, default: null },
  crashedAt: { type: Date, default: null },
  startTime: { type: Date, default: Date.now, expires: 86400 }, // Auto-purge after 24h matching CasinoRound
});

module.exports = mongoose.model('AviatorRound', aviatorRoundSchema);
