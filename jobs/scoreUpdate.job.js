const cron = require('node-cron');
const { updateLiveScores } = require('../services/scoreService');

/**
 * Score Update Job — OddsPapi Fallback
 *
 * Runs every 10 seconds for matches not covered by Roanuz Cricket API v5.
 * The Roanuz primary engine runs continuously via WebSocket + adaptive REST safety net (liveScoreJob.js).
 */
const initScoreJob = (io) => {
    cron.schedule('*/10 * * * * *', () => {
        updateLiveScores(io);
    });
};

module.exports = { initScoreJob };
