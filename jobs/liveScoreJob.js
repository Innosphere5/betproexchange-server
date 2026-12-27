const scoreProviderManager = require('../services/scoreProviderManager');

/**
 * Live Score Real-Time Engine Job
 *
 * Exclusive real-time live score engine powered by Roanuz Cricket API v5
 * (WebSocket push + Webhook push + adaptive REST safety net).
 * Emits real-time live_score_update events via Socket.IO with zero delay.
 */
const initLiveScoreJob = (io) => {
    scoreProviderManager.start(io);
    console.log('✅ Real-time LiveScore Orchestrator initialized (Roanuz Only)');
};

module.exports = { initLiveScoreJob };
