const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const aviatorManager = require('../services/aviatorManager');

// Current Aviator live state (redacts crashPoint & serverSeed until CRASHED)
router.get('/state', (req, res) => {
  try {
    const state = aviatorManager.getCurrentState(Date.now());
    res.json(state);
  } catch (err) {
    console.error('[API AVIATOR] Get state failed:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Explicit Ready-to-Start trigger
router.post('/ready', auth, async (req, res) => {
  try {
    const state = await aviatorManager.playerReady({ userId: req.user.userId });
    res.json({ success: true, state });
  } catch (err) {
    console.error('[API AVIATOR] Ready failed:', err.message);
    res.status(500).json({ error: err.message || 'Failed to start Aviator' });
  }
});

// Explicit Leave-Table trigger
router.post('/leave', auth, (req, res) => {
  try {
    const state = aviatorManager.playerLeave({ userId: req.user.userId });
    res.json({ success: true, state });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to leave Aviator' });
  }
});

// Place bet in active BETTING round (slot 0 or slot 1)
router.post('/bet', auth, async (req, res) => {
  try {
    const { slotIndex = 0, amount, autoCashout = false, autoMult = null } = req.body || {};
    const result = await aviatorManager.placeBet(req.user.userId, {
      slotIndex,
      amount,
      autoCashout,
      autoMult,
    });
    res.json(result);
  } catch (err) {
    console.error('[API AVIATOR] Bet failed:', err.message);
    res.status(400).json({ error: err.message || 'Bet placement failed' });
  }
});

// Cancel active bet during BETTING phase (atomic refund)
router.post('/cancel', auth, async (req, res) => {
  try {
    const { slotIndex = 0 } = req.body || {};
    const result = await aviatorManager.cancelBet(req.user.userId, { slotIndex });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Cancel failed' });
  }
});

// Authoritative manual cashout during active FLYING phase
router.post('/cashout', auth, async (req, res) => {
  try {
    const { slotIndex = 0 } = req.body || {};
    const result = await aviatorManager.cashoutBet(req.user.userId, { slotIndex });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Cashout failed' });
  }
});

// Queue next-round bet during FLYING or CRASHED
router.post('/queue', auth, (req, res) => {
  try {
    const { slotIndex = 0, amount, autoCashout = false, autoMult = null } = req.body || {};
    const result = aviatorManager.queueNextRoundBet(req.user.userId, {
      slotIndex,
      amount,
      autoCashout,
      autoMult,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Queue failed' });
  }
});

// Cancel queued next-round bet
router.post('/cancel-queue', auth, (req, res) => {
  try {
    const { slotIndex = 0 } = req.body || {};
    const result = aviatorManager.cancelQueuedBet(req.user.userId, { slotIndex });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Cancel queue failed' });
  }
});

// Hydrate user's active bets, queued bets, and recent round history on reload
router.get('/active-bets', auth, async (req, res) => {
  try {
    const snapshot = await aviatorManager.getUserSnapshot(req.user.userId);
    res.json(snapshot);
  } catch (err) {
    console.error('[API AVIATOR] Active bets failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// Recent provably fair flight crash history
router.get('/history', (req, res) => {
  try {
    const detailed = aviatorManager.getHistory();
    res.json({
      results: detailed.map((h) => h.crashPoint),
      rounds: detailed,
    });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Public provably-fair round verification endpoint
router.get('/verify', (req, res) => {
  try {
    const { roundId, serverSeed } = req.query;
    if (!roundId || !serverSeed) {
      return res.status(400).json({ error: 'roundId and serverSeed are required' });
    }
    const verified = aviatorManager.verifyCrashPoint(String(roundId), String(serverSeed));
    res.json(verified);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Verification failed' });
  }
});

module.exports = router;
