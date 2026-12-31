const mongoose = require('mongoose');

const betSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  matchId: { type: String, required: true, index: true },
  matchName: { type: String, required: true },
  runner: { type: String, required: true },
  stake: { type: Number, required: true },
  odds: { type: Number, required: true },
  type: { type: String, enum: ['back', 'lay'], default: 'back' },
  marketType: { type: String, enum: ['match_odds', 'toss', 'bookmaker', 'fancy', 'figure', 'even_odd', 'tied_match'], default: 'match_odds' },
  isLive: { type: Boolean, default: false },
  lockedAmount: { type: Number, default: null },
  exposureGroup: { type: String, default: null },
  orderMode: { type: String, enum: ['MARKET', 'OPEN'], default: 'MARKET' },
  createdAt: { type: Date, default: Date.now },
  status: { 
    type: String, 
    enum: [
      'pending', 'won', 'lost', 'cancelled', 'settling', 'MATCHED', 'matched',
      'OPEN', 'open', 'unmatched', 'WIN', 'LOSE', 'CANCELLED', 'VOID', 'void'
    ], 
    default: 'MATCHED' 
  },
  result: { type: String, default: null },
  effectiveOdds: { type: Number, default: null },
  closingOdds: { type: Number, default: null },
  payout: { type: Number, default: 0 },
  settledAt: { type: Date, default: null }
}, { timestamps: true });

betSchema.index({ userId: 1, status: 1 });
betSchema.index({ matchId: 1, status: 1 });
betSchema.index({ userId: 1, matchId: 1, status: 1 });
betSchema.index({ matchId: 1, userId: 1, status: 1 });

module.exports = mongoose.model('Bet', betSchema);
