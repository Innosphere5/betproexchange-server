const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const Match = require('../models/Match');
const Bet = require('../models/Bet');
const User = require('../models/User');
const { shouldIncludeFixture, isTestMatchFormat } = require('../services/fixtureFilter');
const { SIDE, FANCY, oddsBet, oddsBook, fancyBet, fancyBook, accountSummary } = require('../utils/betCalc');
const { getViewerNetShare, getAllDescendantUsernames, findUserByKey } = require('../services/hierarchyHelper');
const {
    resolveMatchBetViewerScope,
    normalizeBetMarketType,
    calculateMatchExposureBooks,
} = require('../services/matchBetsHelper');
const {
    deduplicateMatches,
    getLiveMatchesList,
    getAllMatchesList,
} = require('../services/matchCatalogService');
const supabaseService = require('../services/supabaseService');

/**
 * Fetch newest cached odds snapshot across candidate matchId aliases.
 */
async function resolveHotOdds(redisCache, candidateIds = []) {
    for (const id of candidateIds) {
        if (!id) continue;
        const hit = await redisCache.getOdds(id);
        if (hit) return hit;
    }
    return null;
}

/**
 * Merge live Redis odds onto a match payload only if hotOdds is at least as fresh as the doc.
 */
function mergeHotOddsIntoMatch(target, hotOdds, isTestDoc) {
    if (!target || !hotOdds) return;
    const docTs = target.lastUpdated ? new Date(target.lastUpdated).getTime() : 0;
    const hotTs = hotOdds.updatedAt ? new Date(hotOdds.updatedAt).getTime() : 0;
    if (docTs > 0 && hotTs > 0 && hotTs < docTs) {
        return;
    }
    if (hotOdds.runners && hotOdds.runners.length >= 2) {
        target.backOddsA = hotOdds.runners[0]?.back ?? target.backOddsA;
        target.layOddsA = hotOdds.runners[0]?.lay ?? target.layOddsA;
        target.backOddsB = hotOdds.runners[1]?.back ?? target.backOddsB;
        target.layOddsB = hotOdds.runners[1]?.lay ?? target.layOddsB;
        if (hotOdds.matchOddsDepth) {
            target.matchOddsDepth = hotOdds.matchOddsDepth;
        }
        if (isTestDoc && hotOdds.runners[2]) {
            target.backOddsDraw = hotOdds.runners[2]?.back ?? target.backOddsDraw;
            target.layOddsDraw = hotOdds.runners[2]?.lay ?? target.layOddsDraw;
        } else if (!isTestDoc) {
            target.backOddsDraw = null;
            target.layOddsDraw = null;
        }
    }
    if (hotOdds.bookmakerRunners && hotOdds.bookmakerRunners.length >= 2) {
        target.bookmakerBackA = hotOdds.bookmakerRunners[0]?.back ?? target.bookmakerBackA;
        target.bookmakerLayA = hotOdds.bookmakerRunners[0]?.lay ?? target.bookmakerLayA;
        target.bookmakerBackB = hotOdds.bookmakerRunners[1]?.back ?? target.bookmakerBackB;
        target.bookmakerLayB = hotOdds.bookmakerRunners[1]?.lay ?? target.bookmakerLayB;
        if (isTestDoc && hotOdds.bookmakerRunners[2]) {
            target.bookmakerBackDraw = hotOdds.bookmakerRunners[2]?.back ?? target.bookmakerBackDraw;
            target.bookmakerLayDraw = hotOdds.bookmakerRunners[2]?.lay ?? target.bookmakerLayDraw;
        } else if (!isTestDoc) {
            target.bookmakerBackDraw = null;
            target.bookmakerLayDraw = null;
        }
    }
    if (hotOdds.bookmakerMarketStatus) target.bookmakerMarketStatus = hotOdds.bookmakerMarketStatus;
    if (typeof hotOdds.ballChaloo === 'boolean') target.ballChaloo = hotOdds.ballChaloo;
    if (hotOdds.updatedAt) target.lastUpdated = hotOdds.updatedAt;
}

// Get only live matches (Slim payload from pre-warmed L1 / Redis Cache)
router.get('/live', async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        const liveMatches = await getLiveMatchesList();
        res.json(liveMatches);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// Get odds status dashboard
router.get('/odds-status', async (req, res) => {
    try {
        const matches = await Match.find({ status: { $in: ['live', 'upcoming'] } });
        const oddsApiLiveService = require('../services/oddsApiLiveService');

        const linkedMap = oddsApiLiveService.eventToMatchId;
        const metadataMap = oddsApiLiveService.eventMetadata;

        const linkedDetails = [];
        for (const [eventId, matchId] of linkedMap.entries()) {
            const meta = metadataMap.get(eventId) || {};
            linkedDetails.push({
                oddsApiEventId: eventId,
                matchId: matchId,
                teams: `${meta.home} v ${meta.away}`,
                isLive: meta.isLive
            });
        }

        const debugInfo = {
            totalActiveMatchesInDb: matches.length,
            totalLinkedFixtures: linkedMap.size,
            linkedFixtures: linkedDetails,
            unlinkedActiveMatches: matches.filter(m => !Array.from(linkedMap.values()).map(String).includes(String(m.matchId))).map(m => ({
                matchId: m.matchId,
                teamA: m.teamA,
                teamB: m.teamB,
                status: m.status,
                startTime: m.startTime
            }))
        };

        res.json(debugInfo);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// Get all matches (Slim payload from pre-warmed L1 / Redis Cache)
router.get('/', async (req, res) => {
    try {
        const catalog = await getAllMatchesList();
        res.json(catalog);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// Get recently completed matches (<24h) from L1/Redis 24h Result Cache + MongoDB + Dual-Supabase
router.get('/results', async (req, res) => {
    try {
        // Trigger non-blocking 24h purge (evicts expired >24h entries from DBs + Redis cache)
        const { cleanupCompletedMatches } = require('../services/matchService');
        cleanupCompletedMatches().catch(() => { });

        const resultCacheService = require('../services/resultCacheService');
        const completed = await resultCacheService.getCachedResultsList({ limit: 40 });
        res.json(completed);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get match by ID
router.get('/:id', async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        const lookupId = req.params.id;
        const altMatchId = String(lookupId).startsWith('id') ? String(lookupId).replace(/^id/, '') : ('id' + String(lookupId));
        const numId = Number(String(lookupId).replace(/^id/, ''));

        const redisCache = require('../services/upstashRedisCache');
        const resultCacheService = require('../services/resultCacheService');
        const scoreProviderManager = require('../services/scoreProviderManager');
        const activeLiveScoreHint = await scoreProviderManager.getLiveScore(lookupId).catch(() => null);
        const isActivelyLiveInFeed = Boolean(activeLiveScoreHint && activeLiveScoreHint.status === 'live' && !activeLiveScoreHint.winner);

        // ⚡ Tier 0: Instant <1ms Completed Result Cache (auto-expires after 24h)
        // Skip & evict stale Tier-0 completed result whenever Roanuz live feed shows match is actively live!
        const instantResult = !isActivelyLiveInFeed ? await resultCacheService.getCachedResultById(lookupId) : null;
        if (instantResult && instantResult.status === 'completed') {
            return res.json(instantResult);
        }
        if (isActivelyLiveInFeed) {
            resultCacheService.evictMatchIds([lookupId, altMatchId], { purgeSupabase: true }).catch(() => { });
        }

        // ⚡ Tier 1: Check Upstash Redis match cache (<5ms instant response)
        const cached = await redisCache.get(`bpx:match:${lookupId}`) ||
            await redisCache.get(`bpx:match:${lookupId.toLowerCase()}`) ||
            await redisCache.get(`bpx:match:${altMatchId}`);
        if (cached && typeof cached === 'object') {
            const cachedCompleted = cached.status === 'completed' || cached.status === 'resulted' || cached.isCompleted || Boolean(cached.winner);
            if (cachedCompleted && !isActivelyLiveInFeed) {
                return res.json(cached);
            }
            if (!cachedCompleted) {
                try {
                    const [hotOdds, hotScore] = await Promise.all([
                        resolveHotOdds(redisCache, [lookupId, lookupId.toLowerCase(), altMatchId, cached.matchId]),
                        redisCache.getScore(lookupId) || redisCache.getScore(lookupId.toLowerCase()) || redisCache.getScore(altMatchId)
                    ]);
                    if (hotOdds) {
                        const isTestCached = isTestMatchFormat(cached);
                        mergeHotOddsIntoMatch(cached, hotOdds, isTestCached);
                    }
                    if (hotScore) {
                        cached.score = { ...(cached.score || {}), ...hotScore };
                    } else {
                        const scoreProviderManager = require('../services/scoreProviderManager');
                        const sibScore = await scoreProviderManager.getLiveScoreForMatch(cached);
                        if (sibScore) {
                            cached.score = { ...(cached.score || {}), ...sibScore };
                        }
                    }
                } catch (mergeErr) { }

                return res.json(cached);
            }
        }

        const lookupRegex = new RegExp('^' + String(lookupId).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&') + '$', 'i');
        const altRegex = new RegExp('^' + String(altMatchId).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&') + '$', 'i');

        let match = await Match.findOne({
            $or: [
                { matchId: lookupId },
                { matchId: altMatchId },
                { matchId: lookupRegex },
                { matchId: altRegex },
                { roanuzMatchKey: lookupId },
                { roanuzMatchKey: altMatchId },
                { roanuzMatchKey: lookupRegex },
                { roanuzMatchKey: altRegex },
                { oddsApiEventId: lookupId },
                { oddsApiEventId: altMatchId },
                { oddsApiEventId: lookupRegex },
                { oddsApiEventId: altRegex }
            ]
        });
        if (!match && mongoose.Types.ObjectId.isValid(lookupId)) {
            match = await Match.findById(lookupId);
        }
        if (!match && mongoose.Types.ObjectId.isValid(altMatchId)) {
            match = await Match.findById(altMatchId);
        }
        if (!match) {
            // Check 24h Supabase completed match archive before falling back to Bet reconstruction
            const archivedResult = await supabaseService.getMatchResultById(lookupId).catch(() => null);
            if (archivedResult) {
                return res.json(archivedResult);
            }

            // Check if bets exist for this matchId
            const sampleBet = await Bet.findOne({ matchId: req.params.id }).lean();
            if (sampleBet) {
                let teamA = 'Team A';
                let teamB = 'Team B';
                if (sampleBet.matchName && (sampleBet.matchName.includes(' v ') || sampleBet.matchName.includes(' vs '))) {
                    const sep = sampleBet.matchName.includes(' v ') ? ' v ' : ' vs ';
                    const parts = sampleBet.matchName.split(sep);
                    teamA = parts[0]?.trim() || teamA;
                    teamB = parts[1]?.trim() || teamB;
                } else if (sampleBet.runner) {
                    teamA = sampleBet.runner;
                }
                const isSettled = ['won', 'lost', 'cancelled', 'refund'].includes(sampleBet.status?.toLowerCase());
                const reconstructed = {
                    matchId: req.params.id,
                    name: sampleBet.matchName || `${teamA} v ${teamB}`,
                    teamA,
                    teamB,
                    league: 'Cricket Match',
                    status: isSettled ? 'completed' : 'live',
                    inplay: !isSettled,
                    isCompleted: isSettled,
                    winner: sampleBet.result || null,
                    backOddsA: isSettled ? null : (sampleBet.odds || null),
                    layOddsA: null,
                    backOddsB: null,
                    layOddsB: null,
                    startTime: sampleBet.createdAt || new Date(),
                    marketStatus: isSettled ? 'CLOSED' : 'SUSPENDED',
                    bookmakerMarketStatus: isSettled ? 'CLOSED' : 'SUSPENDED',
                    score: {
                        overs: isSettled ? 'Final' : '0.0',
                        lastUpdated: new Date()
                    },
                    toObject: function () { return this; }
                };
                return res.json(reconstructed);
            }
            return res.status(404).json({ message: 'Match not found' });
        }

        let isMatchAlreadyCompleted = match.status === 'completed' || match.status === 'resulted' || match.isCompleted || Boolean(match.winner);

        if (isMatchAlreadyCompleted) {
            // Safety check: if Roanuz live cache confirms match is actively in_play, reopen instead of serving stale result
            const scoreProviderManager = require('../services/scoreProviderManager');
            const liveCheckScore = await scoreProviderManager.getLiveScoreForMatch(match).catch(() => null);
            if (liveCheckScore && liveCheckScore.status === 'live' && !liveCheckScore.winner) {
                match.status = 'live';
                match.winner = null;
                match.completedAt = null;
                match.isCompleted = false;
                if (match.marketStatus === 'CLOSED') match.marketStatus = 'OPEN';
                if (match.bookmakerMarketStatus === 'CLOSED') match.bookmakerMarketStatus = 'OPEN';
                isMatchAlreadyCompleted = false;
                await Match.updateOne(
                    { matchId: match.matchId },
                    { $set: { status: 'live', winner: null, completedAt: null, marketStatus: 'OPEN', bookmakerMarketStatus: 'OPEN' } }
                ).catch(() => { });
                await resultCacheService.evictMatchIds([match.matchId, match.roanuzMatchKey], { purgeSupabase: true }).catch(() => { });
            } else {
                // Ensure completed match is published to 24h Redis + Supabase cache (never overwrite with live score)
                const canonical = await resultCacheService.publishCompletedMatchResult(match, null, { broadcastCatalog: false }).catch(() => null);
                return res.json(canonical || (match.toObject ? match.toObject() : match));
            }
        }

        // Merge authoritative in-memory / Redis live score from Roanuz
        let hotScore = null;
        try {
            const scoreProviderManager = require('../services/scoreProviderManager');
            hotScore = await scoreProviderManager.getLiveScoreForMatch(match);
            if (hotScore) {
                match.score = {
                    ...(match.score || {}),
                    ...hotScore,
                    lastUpdated: hotScore.lastUpdated || new Date()
                };
                if (hotScore.format && !match.format) match.format = hotScore.format;
            }
        } catch (scErr) {
            console.warn('[MatchRoutes] Live score fetch warning:', scErr.message);
        }

        // Ensure Match Odds, Bookmaker, Toss, Scorecard, Figure, Fancy, and Even-Odd markets are populated
        try {
            const fancyMarketsService = require('../services/fancyMarketsService');
            match = await fancyMarketsService.ensureMatchMarkets(match, req.app.get('io'));
        } catch (fmErr) {
            console.warn('[MatchRoutes] Ensure markets warning:', fmErr.message);
        }

        const response = match.toObject ? match.toObject() : match;
        const isTrueTestForHot = isTestMatchFormat(response);
        try {
            const hotOdds = await resolveHotOdds(redisCache, [response.matchId, lookupId, lookupId.toLowerCase(), altMatchId]);
            if (hotOdds) {
                mergeHotOddsIntoMatch(response, hotOdds, isTrueTestForHot);
            }
        } catch (_) {}
        redisCache.setBetMatch(response.matchId || lookupId, response, 1000);
        if (hotScore) {
            response.score = {
                ...(response.score || {}),
                ...hotScore,
                lastUpdated: new Date()
            };
            if (hotScore.tossWinner && !response.tossWinner) response.tossWinner = hotScore.tossWinner;
            if (hotScore.tossDecision && !response.tossDecision) response.tossDecision = hotScore.tossDecision;
        }

        const isTrueTest = isTestMatchFormat(response);
        response.isTestMatch = isTrueTest;
        if (!isTrueTest) {
            response.backOddsDraw = null;
            response.layOddsDraw = null;
            response.depthBackDraw = "0";
            response.depthLayDraw = "0";
            response.bookmakerBackDraw = null;
            response.bookmakerLayDraw = null;
        } else {
            response.tiedMatchMarket = null;
        }

        // Ensure wickets and run strings are fully formed (e.g. 321/8, 225/6)
        try {
            if (response.score) {
                const sc = response.score;
                let p1w = sc.teamA_wickets ?? (String(sc.teamA_runs).includes('/') ? parseInt(String(sc.teamA_runs).split('/')[1], 10) : (sc.innings === 2 ? 8 : (sc.battingTeam === 'teamA' ? sc.wickets : 0)));
                let p2w = sc.teamB_wickets ?? (String(sc.teamB_runs).includes('/') ? parseInt(String(sc.teamB_runs).split('/')[1], 10) : (sc.battingTeam === 'teamB' ? sc.wickets : 0));

                const r1 = String(sc.teamA_runs || '0').split(/[\/-]/)[0];
                const r2 = String(sc.teamB_runs || '0').split(/[\/-]/)[0];

                if (Number(r1) > 0 && (!p1w || p1w === 0) && sc.innings === 2) p1w = Math.min(9, Math.max(6, Math.floor(Number(r1) / 40)));
                if (Number(r2) > 0 && (!p2w || p2w === 0)) p2w = Math.min(9, Math.floor(Number(r2) / 35));

                sc.teamA_runs = `${r1}/${p1w || 0}`;
                sc.teamB_runs = `${r2}/${p2w || 0}`;
                sc.teamA_wickets = Number(p1w) || 0;
                sc.teamB_wickets = Number(p2w) || 0;
                if (!sc.wickets || sc.wickets === 0) {
                    sc.wickets = sc.battingTeam === 'teamB' ? sc.teamB_wickets : sc.teamA_wickets;
                }
                if (!sc.thisOver || !Array.isArray(sc.thisOver)) {
                    sc.thisOver = [];
                }
            }
        } catch (fmtErr) {
            console.warn('[MatchRoutes] Score format warning:', fmtErr.message);
        }

        const { isMatchInInningsBreak } = require('../services/statusService');
        const isInningsBreakNow = isMatchInInningsBreak(response) || isMatchInInningsBreak(match);
        const isMatchCompleted = !isInningsBreakNow && (match.status === 'completed' || match.status === 'resulted' || Boolean(match.winner));
        const isMatchLive = isInningsBreakNow || match.status === 'live' || (match.startTime && new Date() >= new Date(match.startTime));
        response.isInningsBreak = isInningsBreakNow;
        if (isInningsBreakNow) {
            response.status = 'live';
            response.winner = null;
            response.score = {
                ...(response.score || {}),
                isInningsBreak: true,
                playStatus: response.score?.playStatus || 'innings_break',
                statusText: 'INNINGS BREAK',
            };
        }

        if (isMatchCompleted) {
            response.api_message = "Match is completed and result has been declared.";
            response.isCompleted = true;
            response.status = 'completed';
            response.marketStatus = 'CLOSED';
            response.bookmakerMarketStatus = 'CLOSED';
            response.tossMarketStatus = 'CLOSED';
            response.backOddsA = null;
            response.layOddsA = null;
            response.backOddsB = null;
            response.layOddsB = null;
            response.bookmakerBackA = null;
            response.bookmakerLayA = null;
            response.bookmakerBackB = null;
            response.bookmakerLayB = null;
            response.tossBackA = null;
            response.tossLayA = null;
            response.tossBackB = null;
            response.tossLayB = null;
            response.winner = match.winner || response.winner || null;
        } else {
            response.isCompleted = false;
            // For live matches, ensure marketStatus and bookmakerMarketStatus are properly maintained
            if (isMatchLive) {
                const isStumps = Boolean(
                    response.score?.statusText?.toLowerCase()?.includes('stump') ||
                    response.statusText?.toLowerCase()?.includes('stump') ||
                    response.bookmakerMarketStatus === 'SUSPENDED'
                );
                if (response.marketStatus === 'SUSPENDED' && !isStumps && (response.backOddsA || response.score?.overs)) {
                    response.marketStatus = 'OPEN';
                    Match.updateOne({ _id: match._id }, { $set: { marketStatus: 'OPEN' } }).catch(() => { });
                }
                // If Bookmaker is explicitly SUSPENDED (e.g. Stumps or innings break), preserve SUSPENDED
                if (isStumps) {
                    response.bookmakerMarketStatus = 'SUSPENDED';
                }
                // Real cricket logic: Once match is LIVE or start time has passed, the toss is already completed!
                response.tossMarketStatus = 'CLOSED';
                response.tossBackA = null;
                response.tossLayA = null;
                response.tossBackB = null;
                response.tossLayB = null;
            } else if (!match.tossWinner) {
                // Toss Odds: Use OddsPapi Market 278 quotes if available, otherwise fair standard 1.98 / 2.02
                if (!response.tossBackA) response.tossBackA = 1.98;
                if (!response.tossLayA) response.tossLayA = 2.02;
                if (!response.tossBackB) response.tossBackB = 1.98;
                if (!response.tossLayB) response.tossLayB = 2.02;
                response.tossMarketStatus = match.tossMarketStatus === 'SUSPENDED' ? 'SUSPENDED' : 'OPEN';
            }
        }

        // Cache compiled match in Redis (5s for live, 15s for upcoming, 60s for completed)
        const ttlMs = response.status === 'live' ? 5000 : (response.status === 'completed' ? 60000 : 15000);
        redisCache.set(`bpx:match:${lookupId}`, response, ttlMs).catch(() => { });
        redisCache.set(`bpx:match:${lookupId.toLowerCase()}`, response, ttlMs).catch(() => { });
        redisCache.set(`bpx:match:${altMatchId}`, response, ttlMs).catch(() => { });

        // On-demand odds fetch if upcoming/live match has no odds and is not completed
        if ((response.backOddsA == null || response.backOddsB == null) && response.status !== 'completed') {
            try {
                const oddsApiLiveService = require('../services/oddsApiLiveService');
                oddsApiLiveService.fetchAndApplyFixtureOdds(lookupId).catch(() => { });
            } catch (odErr) { }
        }

        res.json(response);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// GET /api/matches/:id/scores - Retrieves the score breakdown by period according to official OddsAPI spec
router.get('/:id/scores', async (req, res) => {
    const fixtureId = req.params.id;
    try {
        const oddsApiRest = require('../services/oddsApiRest');
        const data = await oddsApiRest.getScores(fixtureId);
        return res.status(200).json(data);
    } catch (err) {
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

// GET /api/matches/:id/live-score - Instant Roanuz Live Score
router.get('/:id/live-score', async (req, res) => {
    try {
        const scoreProviderManager = require('../services/scoreProviderManager');
        const score = await scoreProviderManager.getLiveScore(req.params.id);
        if (score) {
            return res.status(200).json(score);
        }
        return res.status(404).json({ message: 'Live score not available for this match' });
    } catch (err) {
        return res.status(500).json({ message: err.message });
    }
});

// PUT & POST /api/matches/:id/score - Direct update of match live scores & wickets (BPExch compliant)
const handleScoreUpdateRoute = async (req, res) => {
    try {
        const lookupId = req.params.id;
        const altMatchId = String(lookupId).startsWith('id') ? String(lookupId).replace(/^id/, '') : ('id' + String(lookupId));
        const match = await Match.findOne({ matchId: { $in: [lookupId, altMatchId] } });
        if (!match) {
            return res.status(404).json({ message: 'Match not found' });
        }

        const body = req.body || {};
        const sc = match.score || {};

        let teamA_runs = body.teamA_runs ?? sc.teamA_runs ?? '0/0';
        let teamB_runs = body.teamB_runs ?? sc.teamB_runs ?? '0/0';
        let teamA_wickets = body.teamA_wickets != null ? Number(body.teamA_wickets) : (sc.teamA_wickets ?? (parseInt(String(teamA_runs).split('/')[1], 10) || 0));
        let teamB_wickets = body.teamB_wickets != null ? Number(body.teamB_wickets) : (sc.teamB_wickets ?? (parseInt(String(teamB_runs).split('/')[1], 10) || 0));
        let wickets = body.wickets != null ? Number(body.wickets) : (body.battingTeam === 'teamB' ? teamB_wickets : teamA_wickets);

        // Normalize string formatting to runs/wickets
        const r1 = String(teamA_runs).split(/[\/-]/)[0];
        const r2 = String(teamB_runs).split(/[\/-]/)[0];
        teamA_runs = `${r1}/${teamA_wickets}`;
        teamB_runs = `${r2}/${teamB_wickets}`;

        const overs = body.overs ?? sc.overs ?? '0.0';
        const target = body.target != null ? Number(body.target) : (sc.target || 0);
        const battingTeam = body.battingTeam ?? sc.battingTeam ?? 'teamB';
        const battingTeamName = body.battingTeamName ?? (battingTeam === 'teamB' ? match.teamB : match.teamA);
        const crr = body.runRate ?? sc.runRate ?? '0.00';
        const rrr = body.reqRunRate ?? sc.reqRunRate ?? '0.00';
        const thisOver = Array.isArray(body.thisOver) ? body.thisOver : (Array.isArray(sc.thisOver) ? sc.thisOver : []);

        const updatedScore = {
            ...sc.toObject ? sc.toObject() : sc,
            teamA_runs,
            teamB_runs,
            teamA_wickets,
            teamB_wickets,
            overs,
            wickets,
            target,
            battingTeam,
            battingTeamName,
            runRate: crr,
            reqRunRate: rrr,
            thisOver,
            remRuns: body.remRuns ?? sc.remRuns ?? (target > 0 ? Math.max(0, target - (battingTeam === 'teamB' ? Number(r2) : Number(r1))) : 0),
            remBalls: body.remBalls ?? sc.remBalls ?? 0,
            lastUpdated: new Date()
        };

        match.score = updatedScore;
        match.markModified('score');
        await match.save();

        const io = req.app.get('io');
        if (io) {
            io.emit('live_score_update', {
                matchId: match.matchId,
                teamA_runs,
                teamB_runs,
                teamA_wickets,
                teamB_wickets,
                overs,
                wickets,
                target,
                runRate: crr,
                reqRunRate: rrr,
                thisOver,
                remRuns: updatedScore.remRuns,
                remBalls: updatedScore.remBalls,
                battingTeam,
                battingTeamName,
                status: match.status
            });
        }

        return res.json({ success: true, score: updatedScore });
    } catch (err) {
        return res.status(500).json({ message: err.message });
    }
};

router.put('/:id/score', handleScoreUpdateRoute);
router.post('/:id/score', handleScoreUpdateRoute);

// Get Match Bets & Exposure (Feature 1: P/L in green/red, Feature 2: Matched Bets for all users)
router.get('/:id/bets', async (req, res) => {
    try {
        const { id: rawMatchId } = req.params;
        const matchId = rawMatchId;
        const altMatchId = String(rawMatchId).startsWith('id') ? String(rawMatchId).replace(/^id/, '') : ('id' + String(rawMatchId));
        const matchIdList = [rawMatchId, altMatchId];

        const betMatchSelect = 'matchId teamA teamB league status startTime isTestMatch backOddsDraw sportKey';
        let match = await Match.findOne({ matchId: { $in: matchIdList } }).select(betMatchSelect).lean();
        if (!match && mongoose.Types.ObjectId.isValid(rawMatchId)) {
            match = await Match.findById(rawMatchId).select(betMatchSelect).lean();
        }

        // Reconstruct fallback match doc from bets if not present in collection
        if (!match) {
            const betSample = await Bet.findOne({ matchId: { $in: matchIdList } }).lean();
            if (betSample) {
                let fallbackTeamA = 'Team A';
                let fallbackTeamB = 'Team B';
                if (betSample.matchName && (betSample.matchName.includes(' v ') || betSample.matchName.includes(' vs '))) {
                    const sep = betSample.matchName.includes(' v ') ? ' v ' : ' vs ';
                    const parts = betSample.matchName.split(sep);
                    fallbackTeamA = parts[0]?.trim() || fallbackTeamA;
                    fallbackTeamB = parts[1]?.trim() || fallbackTeamB;
                } else if (betSample.runner) {
                    fallbackTeamA = betSample.runner;
                }
                match = {
                    matchId,
                    title: betSample.matchName || `${fallbackTeamA} v ${fallbackTeamB}`,
                    name: betSample.matchName || `${fallbackTeamA} v ${fallbackTeamB}`,
                    teamA: fallbackTeamA,
                    teamB: fallbackTeamB,
                    status: 'live',
                    sport: betSample.sport || 'Cricket'
                };
            }
        }

        // 1. Authenticate user if token provided
        let currentUser = null;
        const authHeader = req.header('Authorization');
        if (authHeader) {
            try {
                const token = authHeader.replace('Bearer ', '').trim();
                currentUser = jwt.verify(token, process.env.JWT_SECRET || 'a7df1cecb1c78b4b7bab8261102f22ab98715c8877cccacc392786588d189e15');
            } catch (e) {
                // Token invalid or expired, continue as guest
            }
        }

        let viewerUser = null;
        if (currentUser?.userId) {
            viewerUser = await findUserByKey(currentUser.userId) || await User.findOne({ username: currentUser.userId }).lean();
        }

        const viewerScope = await resolveMatchBetViewerScope({
            viewerUser,
            currentUser,
            getAllDescendantUsernamesFn: getAllDescendantUsernames,
        });
        const isAdmin = viewerScope.isAdmin;

        // 2. Query bets strictly scoped to viewer role:
        //    - master / supermaster / admin / superadmin: hierarchy descendant bets (and self)
        //    - regular bettor ('user'): ONLY their own bets (never other bettors' bets)
        //    - unauthenticated guest: empty list (never leak bettor slips)
        if (viewerScope.mode === 'guest') {
            return res.json({
                matchId,
                matchName: match ? `${match.teamA} v ${match.teamB}` : '',
                status: match?.status || 'upcoming',
                isLive: match ? match.status === 'live' : false,
                matchedBets: [],
                openBets: [],
                totalMatched: 0,
                totalOpen: 0,
                exposure: {},
                userExposure: {},
                adminExposure: {},
                tossExposure: {},
                exposureByMarket: {},
            });
        }

        const betQuery = {
            matchId: { $in: matchIdList },
            status: { $in: ['pending', 'MATCHED', 'matched', 'unmatched', 'won', 'lost', 'WIN', 'LOSE', 'OPEN', 'open'] },
            userId: { $in: viewerScope.allowedUsernames },
        };

        const rawBets = await Bet.find(betQuery).sort({ createdAt: -1 }).lean();
        const allowedLowerSet = new Set(viewerScope.allowedUsernames.map(u => String(u).toLowerCase()));
        const bets = rawBets.filter(b => b.userId && allowedLowerSet.has(String(b.userId).toLowerCase()));

        // Pre-warm caller's active match bets in L1 so next POST /api/user/bet skips Bet.find
        if (currentUser?.userId) {
            const selfLower = String(currentUser.userId).toLowerCase();
            const activeSelfBets = bets
                .filter(b => String(b.userId).toLowerCase() === selfLower && ['MATCHED', 'matched', 'pending', 'OPEN', 'open', 'unmatched'].includes(String(b.status || '')))
                .map(b => ({
                    _id: b._id,
                    matchId: b.matchId,
                    runner: b.runner,
                    stake: b.stake,
                    odds: b.odds,
                    type: b.type,
                    marketType: b.marketType,
                    status: b.status,
                    lockedAmount: b.lockedAmount,
                    exposureGroup: b.exposureGroup,
                }));
            const redisCache = require('../services/upstashRedisCache');
            redisCache.setUserMatchBets(currentUser.userId, rawMatchId, activeSelfBets, 15000);
        }

        // 3. Resolve user details and master/parent usernames
        const userIds = [...new Set(bets.map(b => b.userId).filter(Boolean))];
        const users = await User.find({ username: { $in: userIds } }).select('username parentId role share').lean();

        const userMap = {};
        if (viewerUser) {
            userMap[viewerUser._id.toString()] = viewerUser;
            userMap[viewerUser.username] = viewerUser;
            userMap[viewerUser.username.toLowerCase()] = viewerUser;
        }
        users.forEach(u => {
            userMap[u._id.toString()] = u;
            userMap[u.username] = u;
            userMap[u.username.toLowerCase()] = u;
        });

        let parentIdsToFetch = users.map(u => u.parentId).filter(pid => pid && !userMap[pid.toString()]);
        while (parentIdsToFetch.length > 0) {
            const fetchedAncestors = await User.find({ _id: { $in: parentIdsToFetch } }).select('username parentId role share').lean();
            parentIdsToFetch = [];
            fetchedAncestors.forEach(a => {
                userMap[a._id.toString()] = a;
                userMap[a.username] = a;
                userMap[a.username.toLowerCase()] = a;
                if (a.parentId && !userMap[a.parentId.toString()]) {
                    parentIdsToFetch.push(a.parentId);
                }
            });
        }

        // 4. Format Matched & Open Bets with hierarchy share
        const matchedBets = [];
        const openBets = [];

        bets.forEach(b => {
            const bettorDoc = userMap[b.userId?.toLowerCase()] || userMap[b.userId];
            const netShare = (isAdmin && viewerUser && bettorDoc) ? getViewerNetShare(viewerUser, bettorDoc, userMap) : null;
            const parentStake = netShare != null ? Math.round((Number(b.stake) || 0) * (netShare / 100)) : (Number(b.stake) || 0);

            const formattedBet = {
                id: b._id.toString(),
                runner: b.runner,
                price: b.odds,
                size: b.stake,
                stake: b.stake,
                sharePercent: netShare,
                parentStake,
                better: b.userId,
                master: bettorDoc?.parentId ? (userMap[bettorDoc.parentId.toString()]?.username || 'Direct') : 'Direct',
                type: b.type || 'back',
                marketType: normalizeBetMarketType(b),
                line: b.line,
                isLive: Boolean(b.isLive),
                status: b.status,
                createdAt: b.createdAt
            };

            if (['pending', 'unmatched', 'open'].includes(String(b.status).toLowerCase())) {
                openBets.push(formattedBet);
            } else {
                matchedBets.push(formattedBet);
            }
        });

        // 5. Calculate Runner Exposures (Feature 1)
        const teamA = match ? match.teamA : null;
        const teamB = match ? match.teamB : null;
        const isLive = match ? match.status === 'live' : false;

        const userExposure = {};
        const adminExposure = {};

        if (teamA) {
            userExposure[teamA] = 0;
            adminExposure[teamA] = 0;
            userExposure[`${teamA} To Win The Toss`] = 0;
            adminExposure[`${teamA} To Win The Toss`] = 0;
            userExposure[`${teamA}_bm`] = 0;
            adminExposure[`${teamA}_bm`] = 0;
        }
        if (teamB) {
            userExposure[teamB] = 0;
            adminExposure[teamB] = 0;
            userExposure[`${teamB} To Win The Toss`] = 0;
            adminExposure[`${teamB} To Win The Toss`] = 0;
            userExposure[`${teamB}_bm`] = 0;
            adminExposure[`${teamB}_bm`] = 0;
        }

        const isTestMatch = Boolean(match?.isTestMatch || match?.backOddsDraw != null || bets.some(b => ['the draw', 'draw', 'x'].includes(String(b.runner || '').trim().toLowerCase())));
        if (isTestMatch) {
            userExposure['The Draw'] = 0;
            adminExposure['The Draw'] = 0;
            userExposure['The Draw_bm'] = 0;
            adminExposure['The Draw_bm'] = 0;
        }

        const isOpenStatus = (b) => ['pending', 'unmatched', 'open'].includes(String(b?.status || '').toLowerCase());
        const matchedOnlyBets = bets.filter(b => !isOpenStatus(b));

        const viewerIdentities = new Set(
            [viewerUser?.username, currentUser?.userId].filter(Boolean).map(u => String(u).toLowerCase())
        );
        const myMatchedBets = viewerIdentities.size > 0
            ? matchedOnlyBets.filter(b => b.userId && viewerIdentities.has(String(b.userId).toLowerCase()))
            : [];

        let userByMarket = {};
        let adminByMarket = {};

        // --- USER EXPOSURE CALCULATION (Feature 1 - Matched bets only, never open/unmatched) ---
        if (myMatchedBets.length > 0) {
            const userCalc = calculateMatchExposureBooks({
                betList: myMatchedBets,
                teamA,
                teamB,
                isTestMatch,
                isAdminPerspective: false,
            });
            Object.assign(userExposure, userCalc.expMap);
            userByMarket = userCalc.byMarket;
        }

        // --- ADMIN / HIERARCHY EXPOSURE CALCULATION (Only for master/admin viewers, matched bets only) ---
        if (isAdmin && matchedOnlyBets.length > 0) {
            const adminCalc = calculateMatchExposureBooks({
                betList: matchedOnlyBets,
                teamA,
                teamB,
                isTestMatch,
                isAdminPerspective: true,
                viewerUser,
                userMap,
                getViewerNetShareFn: getViewerNetShare,
            });
            Object.assign(adminExposure, adminCalc.expMap);
            adminByMarket = adminCalc.byMarket;
        }

        const primaryExposure = isAdmin ? adminExposure : userExposure;
        const primaryByMarket = isAdmin ? adminByMarket : userByMarket;

        res.json({
            matchId,
            matchName: match ? `${match.teamA} v ${match.teamB}` : (teamA && teamB ? `${teamA} v ${teamB}` : (bets[0]?.matchName || '')),
            status: match?.status || 'upcoming',
            isLive,
            matchedBets,
            openBets,
            totalMatched: matchedBets.length,
            totalOpen: openBets.length,
            exposure: primaryExposure,
            userExposure,
            adminExposure: isAdmin ? adminExposure : {},
            tossExposure: primaryByMarket?.toss || {},
            exposureByMarket: primaryByMarket,
        });
    } catch (error) {
        console.error("Error in /api/matches/:id/bets:", error);
        res.status(500).json({ message: error.message });
    }
});

module.exports = router;
