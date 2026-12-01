const scoreProviderManager = require('../services/scoreProviderManager');

/**
 * Live Score Real-Time Engine Job
 *
 * Sub-2s adaptive polling with Roanuz Cricket API v5 as primary and
 * Sportmonks Cricket API v2.0 as seamless automatic failover.
 * Emits real-time live_score_update events via Socket.IO with zero delay.
 */
const initLiveScoreJob = (io) => {
    scoreProviderManager.start(io);
    console.log('✅ Real-time LiveScore Orchestrator initialized (Roanuz Primary + Sportmonks Failover)');
};

module.exports = { initLiveScoreJob };
