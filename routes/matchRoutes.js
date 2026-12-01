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
    deduplicateMatches,
    getLiveMatchesList,
    getAllMatchesList,
} = require('../services/matchCatalogService');
const supabaseService = require('../services/supabaseService');

// Get only live matches (Slim payload from pre-warmed L1 / Redis Cache)
router.get('/live', async (req, res) => {
    try {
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
                        redisCache.getOdds(lookupId) || redisCache.getOdds(lookupId.toLowerCase()) || redisCache.getOdds(altMatchId),
                        redisCache.getScore(lookupId) || redisCache.getScore(lookupId.toLowerCase()) || redisCache.getScore(altMatchId)
                    ]);
                    if (hotOdds) {
                        const isTestCached = isTestMatchFormat(cached);
                        if (hotOdds.runners && hotOdds.runners.length >= 2) {
                            cached.backOddsA = hotOdds.runners[0]?.back ?? cached.backOddsA;
                            cached.layOddsA = hotOdds.runners[0]?.lay ?? cached.layOddsA;
                            cached.backOddsB = hotOdds.runners[1]?.back ?? cached.backOddsB;
                            cached.layOddsB = hotOdds.runners[1]?.lay ?? cached.layOddsB;
                            if (hotOdds.matchOddsDepth) {
                                cached.matchOddsDepth = hotOdds.matchOddsDepth;
                            }
                            if (isTestCached && hotOdds.runners[2]) {
                                cached.backOddsDraw = hotOdds.runners[2]?.back ?? cached.backOddsDraw;
                                cached.layOddsDraw = hotOdds.runners[2]?.lay ?? cached.layOddsDraw;
                            } else if (!isTestCached) {
                                cached.backOddsDraw = null;
                                cached.layOddsDraw = null;
                            }
                        }
                        if (hotOdds.bookmakerRunners && hotOdds.bookmakerRunners.length >= 2) {
                            cached.bookmakerBackA = hotOdds.bookmakerRunners[0]?.back ?? cached.bookmakerBackA;
                            cached.bookmakerLayA = hotOdds.bookmakerRunners[0]?.lay ?? cached.bookmakerLayA;
                            cached.bookmakerBackB = hotOdds.bookmakerRunners[1]?.back ?? cached.bookmakerBackB;
                            cached.bookmakerLayB = hotOdds.bookmakerRunners[1]?.lay ?? cached.bookmakerLayB;
                            if (isTestCached && hotOdds.bookmakerRunners[2]) {
                                cached.bookmakerBackDraw = hotOdds.bookmakerRunners[2]?.back ?? cached.bookmakerBackDraw;
                                cached.bookmakerLayDraw = hotOdds.bookmakerRunners[2]?.lay ?? cached.bookmakerLayDraw;
                            } else if (!isTestCached) {
                                cached.bookmakerBackDraw = null;
                                cached.bookmakerLayDraw = null;
                            }
                        }
                        if (hotOdds.bookmakerMarketStatus) cached.bookmakerMarketStatus = hotOdds.bookmakerMarketStatus;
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
                ...(!isNaN(numId) ? [{ sportmonksFixtureId: numId }] : []),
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

        // Merge authoritative in-memory / Redis live score from Roanuz primary or Sportmonks failover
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

        const isMatchCompleted = match.status === 'completed' || match.status === 'resulted' || Boolean(match.winner);
        const isMatchLive = match.status === 'live' || (match.startTime && new Date() >= new Date(match.startTime));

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

// GET /api/matches/:id/live-score - Instant Roanuz Primary / Sportmonks Failover Live Score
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

        let match = await Match.findOne({ matchId: { $in: matchIdList } }).lean();
        if (!match && mongoose.Types.ObjectId.isValid(rawMatchId)) {
            match = await Match.findById(rawMatchId).lean();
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

        const isAdmin = Boolean(viewerUser && ['superadmin', 'admin', 'master', 'supermaster'].includes(viewerUser.role));

        // 2. Query bets for this match (both active and settled to reflect true positions)
        let betQuery = { matchId: { $in: matchIdList }, status: { $in: ['pending', 'MATCHED', 'matched', 'unmatched', 'won', 'lost', 'WIN', 'LOSE', 'OPEN', 'open'] } };
        let allowedUsernames = null;

        if (isAdmin && viewerUser) {
            allowedUsernames = await getAllDescendantUsernames(viewerUser);
            betQuery.userId = { $in: allowedUsernames };
        }

        const bets = await Bet.find(betQuery).sort({ createdAt: -1 }).lean();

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
                marketType: b.marketType || 'match_odds',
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

        const currentUsername = currentUser?.userId;
        const myBets = currentUsername ? bets.filter(b => b.userId === currentUsername) : [];

        // Helper function to calculate book using betCalc
        function calculateBookForBets(betList, isAdminPerspective = false) {
            const expMap = {};
            const marketExposures = [];

            const moBets = [];
            const bmBets = [];
            const tossBets = [];
            const tiedBets = [];
            const figBetsByMarket = {};
            const eoBetsByMarket = {};
            const fancyBetsByMarket = {};

            betList.forEach(b => {
                const mType = b.marketType || 'match_odds';
                if (mType === 'match_odds') moBets.push(b);
                else if (mType === 'bookmaker') bmBets.push(b);
                else if (mType === 'toss') tossBets.push(b);
                else if (mType === 'tied_match') tiedBets.push(b);
                else if (mType === 'figure') {
                    const figName = b.runner ? b.runner.split(' - ')[0] : 'Figure';
                    if (!figBetsByMarket[figName]) figBetsByMarket[figName] = [];
                    figBetsByMarket[figName].push(b);
                } else if (mType === 'even_odd') {
                    const eoName = b.runner ? b.runner.split(' - ')[0] : 'Even/Odd';
                    if (!eoBetsByMarket[eoName]) eoBetsByMarket[eoName] = [];
                    eoBetsByMarket[eoName].push(b);
                } else if (mType === 'fancy') {
                    const fName = b.runner;
                    if (!fancyBetsByMarket[fName]) fancyBetsByMarket[fName] = [];
                    fancyBetsByMarket[fName].push(b);
                }
            });

            function getEffectiveStake(b) {
                if (isAdminPerspective && viewerUser) {
                    const bettorDoc = userMap[b.userId?.toLowerCase()] || userMap[b.userId];
                    const netShare = getViewerNetShare(viewerUser, bettorDoc, userMap);
                    if (netShare <= 0) return 0;
                    return Math.round((Number(b.stake) || 0) * (netShare / 100));
                }
                return Math.round(Number(b.stake) || 0);
            }

            // 1. Match Odds
            if (moBets.length > 0 && teamA && teamB) {
                const outcomes = [teamA, teamB];
                if (isTestMatch || moBets.some(b => ['the draw', 'draw', 'x'].includes(String(b.runner || '').trim().toLowerCase()))) {
                    outcomes.push('The Draw');
                }
                const calcBets = [];
                moBets.forEach(b => {
                    const st = getEffectiveStake(b);
                    if (st <= 0) return;
                    try {
                        let side = (b.type || 'back').toUpperCase();
                        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
                        let runnerStr = (b.runner || '').trim().toLowerCase();
                        let matchedSel = outcomes.find(o => o.trim().toLowerCase() === runnerStr);
                        if (!matchedSel && ['the draw', 'draw', 'x'].includes(runnerStr)) matchedSel = 'The Draw';
                        if (!matchedSel) matchedSel = b.runner;
                        calcBets.push(oddsBet({
                            side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
                            selection: matchedSel,
                            stake: st,
                            odds: Number(b.odds) || 2
                        }));
                    } catch (e) { }
                });
                if (calcBets.length > 0) {
                    const book = oddsBook(calcBets, outcomes);
                    outcomes.forEach(out => {
                        expMap[out] = book.pl[out] || 0;
                    });
                    if (book.exposure > 0) marketExposures.push(book.exposure);
                }
            }

            // 2. Bookmaker
            if (bmBets.length > 0 && teamA && teamB) {
                const keyA = `${teamA}_bm`;
                const keyB = `${teamB}_bm`;
                const keyDraw = 'The Draw_bm';
                const outcomes = [keyA, keyB];
                if (isTestMatch || bmBets.some(b => ['the draw', 'draw', 'x'].includes(String(b.runner || '').replace(/\s+bm$/i, '').trim().toLowerCase()))) {
                    outcomes.push(keyDraw);
                }
                const calcBets = [];
                bmBets.forEach(b => {
                    const st = getEffectiveStake(b);
                    if (st <= 0) return;
                    try {
                        let side = (b.type || 'back').toUpperCase();
                        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
                        let sel = b.runner;
                        let normSel = sel?.trim().toLowerCase();
                        if (normSel === teamA?.trim().toLowerCase()) sel = keyA;
                        else if (normSel === teamB?.trim().toLowerCase()) sel = keyB;
                        else if (['the draw', 'draw', 'x', 'the draw_bm', 'draw_bm'].includes(normSel)) sel = keyDraw;
                        calcBets.push(oddsBet({
                            side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
                            selection: sel,
                            stake: st,
                            odds: Number(b.odds) || 2
                        }));
                    } catch (e) { }
                });
                if (calcBets.length > 0) {
                    const book = oddsBook(calcBets, outcomes);
                    outcomes.forEach(out => {
                        expMap[out] = book.pl[out] || 0;
                    });
                    if (book.exposure > 0) marketExposures.push(book.exposure);
                }
            }

            // 3. Toss
            if (tossBets.length > 0 && teamA && teamB) {
                const tossA = `${teamA} To Win The Toss`;
                const tossB = `${teamB} To Win The Toss`;
                const outcomes = [tossA, tossB];
                const calcBets = [];
                tossBets.forEach(b => {
                    const st = getEffectiveStake(b);
                    if (st <= 0) return;
                    try {
                        let side = (b.type || 'back').toUpperCase();
                        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
                        const normRunner = (b.runner || '').trim().toLowerCase();
                        let sel = outcomes.find(o => o.toLowerCase() === normRunner);
                        if (!sel) {
                            if (teamA && (normRunner === teamA.toLowerCase() || normRunner.includes(teamA.toLowerCase()))) sel = tossA;
                            else if (teamB && (normRunner === teamB.toLowerCase() || normRunner.includes(teamB.toLowerCase()))) sel = tossB;
                            else sel = b.runner;
                        }
                        calcBets.push(oddsBet({
                            side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
                            selection: sel,
                            stake: st,
                            odds: Number(b.odds) || 2
                        }));
                    } catch (e) { }
                });
                if (calcBets.length > 0) {
                    const book = oddsBook(calcBets, outcomes);
                    expMap[tossA] = book.pl[tossA] || 0;
                    expMap[tossB] = book.pl[tossB] || 0;
                    if (book.exposure > 0) marketExposures.push(book.exposure);
                }
            }

            // 4. Tied Match
            if (tiedBets.length > 0) {
                const outcomes = ['tied_yes', 'tied_no'];
                const calcBets = [];
                tiedBets.forEach(b => {
                    const st = getEffectiveStake(b);
                    if (st <= 0) return;
                    try {
                        let side = (b.type || 'back').toUpperCase();
                        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
                        const isYes = String(b.runner).toLowerCase().includes('yes');
                        calcBets.push(oddsBet({
                            side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
                            selection: isYes ? 'tied_yes' : 'tied_no',
                            stake: st,
                            odds: Number(b.odds) || 2
                        }));
                    } catch (e) { }
                });
                if (calcBets.length > 0) {
                    const book = oddsBook(calcBets, outcomes);
                    expMap['tied_yes'] = book.pl['tied_yes'] || 0;
                    expMap['tied_no'] = book.pl['tied_no'] || 0;
                    expMap['Yes'] = book.pl['tied_yes'] || 0;
                    expMap['No'] = book.pl['tied_no'] || 0;
                    if (book.exposure > 0) marketExposures.push(book.exposure);
                }
            }

            // 5. Figure Markets (0-9 Digits)
            Object.entries(figBetsByMarket).forEach(([figName, fBets]) => {
                const digits = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
                const calcBets = [];
                fBets.forEach(b => {
                    const st = getEffectiveStake(b);
                    if (st <= 0) return;
                    try {
                        let side = (b.type || 'back').toUpperCase();
                        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
                        const digitMatch = String(b.runner).match(/\d+/);
                        const sel = digitMatch ? digitMatch[0] : '0';
                        calcBets.push(oddsBet({
                            side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
                            selection: sel,
                            stake: st,
                            odds: Number(b.odds) || 8.85
                        }));
                    } catch (e) { }
                });
                if (calcBets.length > 0) {
                    const book = oddsBook(calcBets, digits);
                    digits.forEach(d => {
                        expMap[`${figName} - Digit ${d}`] = book.pl[d] || 0;
                        expMap[`${figName}_${d}`] = book.pl[d] || 0;
                        expMap[`digit_${d}`] = book.pl[d] || 0;
                    });
                    if (book.exposure > 0) marketExposures.push(book.exposure);
                }
            });

            // 6. Even / Odd Markets
            Object.entries(eoBetsByMarket).forEach(([eoName, eBets]) => {
                const outcomes = ['EVEN', 'ODD'];
                const calcBets = [];
                eBets.forEach(b => {
                    const st = getEffectiveStake(b);
                    if (st <= 0) return;
                    try {
                        let side = (b.type || 'back').toUpperCase();
                        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
                        const isEven = String(b.runner).toUpperCase().includes('EVEN');
                        calcBets.push(oddsBet({
                            side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
                            selection: isEven ? 'EVEN' : 'ODD',
                            stake: st,
                            odds: Number(b.odds) || 1.98
                        }));
                    } catch (e) { }
                });
                if (calcBets.length > 0) {
                    const book = oddsBook(calcBets, outcomes);
                    expMap[`${eoName}_even`] = book.pl['EVEN'] || 0;
                    expMap[`${eoName}_odd`] = book.pl['ODD'] || 0;
                    expMap[`${eoName}_yes`] = book.pl['ODD'] || 0;
                    expMap[`${eoName}_no`] = book.pl['EVEN'] || 0;
                    expMap[eoName] = book.pl['ODD'] || book.pl['EVEN'] || 0;
                    if (book.exposure > 0) marketExposures.push(book.exposure);
                }
            });

            // 7. Fancy / Session Markets (Dual Yes / No display)
            Object.entries(fancyBetsByMarket).forEach(([fName, fBets]) => {
                let netYes = 0;
                let netNo = 0;
                fBets.forEach(b => {
                    const st = getEffectiveStake(b);
                    if (st <= 0) return;
                    try {
                        let side = b.type === 'lay' ? FANCY.NO : FANCY.YES;
                        if (isAdminPerspective) side = (side === FANCY.YES ? FANCY.NO : FANCY.YES);
                        const line = Number.isInteger(Number(b.line)) ? parseInt(b.line) : 50;
                        const rate = Math.round(Number(b.odds) * 100) > 100 ? Math.round(Number(b.odds) * 100) : 100;
                        const fBet = fancyBet({
                            side,
                            line,
                            rate: Math.min(rate, 200),
                            stake: st
                        });
                        netYes += fancyBetPL(fBet, line);
                        netNo += fancyBetPL(fBet, line - 1);
                    } catch (e) { }
                });
                expMap[`${fName}_yes`] = netYes;
                expMap[`${fName}_no`] = netNo;
                expMap[fName] = netYes;
                const mExp = Math.max(0, -Math.min(netYes, netNo));
                if (mExp > 0) marketExposures.push(mExp);
            });

            const worstTotal = marketExposures.reduce((a, b) => a + b, 0);
            return { expMap, marketExposures, totalExposure: worstTotal };
        }

        // --- USER EXPOSURE CALCULATION (Feature 1) ---
        if (myBets.length > 0) {
            const userCalc = calculateBookForBets(myBets, false);
            Object.assign(userExposure, userCalc.expMap);
        }

        // --- ADMIN / BOOKMAKER EXPOSURE CALCULATION (Descendant Bets & Hierarchy Net Share) ---
        if (bets.length > 0) {
            const adminCalc = calculateBookForBets(bets, true);
            Object.assign(adminExposure, adminCalc.expMap);
        }

        const primaryExposure = isAdmin ? adminExposure : (myBets.length > 0 ? userExposure : adminExposure);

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
            adminExposure
        });
    } catch (error) {
        console.error("Error in /api/matches/:id/bets:", error);
        res.status(500).json({ message: error.message });
    }
});

module.exports = router;
