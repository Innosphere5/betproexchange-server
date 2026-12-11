const mongoose = require('mongoose');

const aviatorBetSchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  roundId: { type: String, required: true, index: true },
  slotIndex: { type: Number, enum: [0, 1], required: true },
  amount: { type: Number, required: true },
  autoCashout: { type: Boolean, default: false },
  autoMult: { type: Number, default: null },
  status: {
    type: String,
    enum: ['ACTIVE', 'CASHED_OUT', 'LOST', 'CANCELLED'],
    default: 'ACTIVE',
  },
  cashoutMult: { type: Number, default: null },
  payout: { type: Number, default: 0 },
  netProfit: { type: Number, default: 0 },
  cashedOutAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});

aviatorBetSchema.index({ roundId: 1, status: 1 });
aviatorBetSchema.index({ userId: 1, createdAt: -1 });
aviatorBetSchema.index(
  { userId: 1, roundId: 1, slotIndex: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ['ACTIVE', 'CASHED_OUT', 'LOST'] } },
  }
);

module.exports = mongoose.model('AviatorBet', aviatorBetSchema);
