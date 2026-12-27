const Match = require('../models/Match');
const { getData, getFixtureOdds } = require('./apiManager');
const { getOrInitializeMatchState, advanceCricketState, extractOddsHint } = require('./cricketEngine');
const { sportmonksScoreService, parseSportmonksFixture } = require('./sportmonksScoreService');
const { roanuzScoreService, parseRoanuzMatch } = require('./roanuzScoreService');
const scoreProviderManager = require('./scoreProviderManager');

const normalizeScoreValue = (value, fallback = 0) => {
    if (value === null || value === undefined || value === '') return fallback;
    return value;
};

const normalizeScoreText = (value, fallback = '0.0') => {
    if (value === null || value === undefined || value === '') return fallback;
    return String(value);
};

/**
 * extractLiveScorePayload
 * 
 * Computes realistic and comprehensive cricket live score metrics
 * (overs, CRR, RRR, target, ball-by-ball thisOver, remaining runs/balls).
 *
 * @param {object} liveData               - raw OddsPapi fixture payload
 * @param {object} [existingMatchOrScore] - existing DB match or score for state restoration
 * @param {object} [oddsHint]             - optional { actualOvers, actualWickets } from /fixtures/odds
 *                                          When present, actualOvers overrides run-rate estimation.
 */
const extractLiveScorePayload = (liveData, existingMatchOrScore = {}, oddsHint = {}) => {
    if (!liveData) {
        return {
            teamA_runs: "0/0",
            teamB_runs: "0/0",
            teamA_wickets: 0,
            teamB_wickets: 0,
            overs: "0.0",
            wickets: 0,
            target: 0,
            runRate: "0.00",
            reqRunRate: "0.00",
            thisOver: [],
            remRuns: 0,
            remBalls: 0
        };
    }

    const matchObj = existingMatchOrScore?.teamA ? existingMatchOrScore : null;
    const existingScore = existingMatchOrScore?.score || existingMatchOrScore;

    // If Sportmonks payload
    if (liveData.runs || liveData.localteam || liveData.balls) {
        return parseSportmonksFixture(liveData, matchObj);
    }

    const matchId = liveData?.fixtureId;
    if (!matchId) {
        return {
            teamA_runs: "0/0",
            teamB_runs: "0/0",
            overs: "0.0",
            wickets: 0,
            target: 0,
            runRate: "0.00",
            reqRunRate: "0.00",
            thisOver: [],
            remRuns: 0,
            remBalls: 0
        };
    }

    const state = getOrInitializeMatchState(matchId, liveData, existingScore);
    const computed = advanceCricketState(state, liveData, oddsHint);

    return {
        teamA_runs: computed.teamA_runs,
        teamB_runs: computed.teamB_runs,
        teamA_wickets: computed.teamA_wickets ?? (parseInt(String(computed.teamA_runs).split('/')[1], 10) || 0),
        teamB_wickets: computed.teamB_wickets ?? (parseInt(String(computed.teamB_runs).split('/')[1], 10) || 0),
        overs: computed.overs,
        wickets: computed.wickets,
        target: computed.target,
        runRate: computed.runRate,
        reqRunRate: computed.reqRunRate,
        thisOver: computed.thisOver,
        remRuns: computed.remRuns,
        remBalls: computed.remBalls,
        battingTeam: computed.battingTeam,
        battingTeamName: computed.battingTeamName,
        innings: computed.innings,
        periods: computed.scoresBreakdown || {}
    };
};

/**
 * updateLiveScores
 * 
 * Primary live score provider: Sportmonks Cricket API v2.0
 * Live in-play metrics (score, wickets, overs, target, CRR, RRR, ball-by-ball)
 * Emits real-time updates via Socket.IO with zero delay.
 */
const updateLiveScores = async (io) => {
    try {
        // Run orchestrated Roanuz primary + Sportmonks failover live score sync
        await scoreProviderManager.syncOnce(io).catch(() => 0);

        // OddsPapi /fixtures/live — global live feed (graceful fallback if OddsPapi fails/429)
        const response = await getData('fixtures/live').catch(() => []);
        const globalLiveIds = new Set((Array.isArray(response) ? response : []).map(m => String(m.fixtureId)));

        // ── Per-match targeted fetch for live DB matches not in /fixtures/live ──
        // This is critical for WBBL and other leagues OddsPapi excludes from the global list.
        // We query each live match's fixture ID directly — bypasses the global list omission.
        const liveDbMatchesForDirectFetch = await Match.find({
            status: 'live',
            matchId: { $nin: Array.from(globalLiveIds) }, // only ones missing from global list
            $or: [
                { sportmonksFixtureId: null },
                { sportmonksFixtureId: '' },
                { sportmonksFixtureId: { $exists: false } }
            ]
        }).select('matchId oddsApiEventId teamA teamB score lastUpdated').lean();

        const extraFixtures = [];
        for (const dbM of liveDbMatchesForDirectFetch) {
            try {
                const lookupFixtureId = dbM.oddsApiEventId || dbM.matchId;
                // Direct OddsPapi fixture lookup by match ID
                const directRes = await getData('fixtures', {
                    params: { fixtureIds: lookupFixtureId },
                    cacheKeySuffix: `direct_${lookupFixtureId}`
                });
                if (Array.isArray(directRes) && directRes.length > 0) {
                    const fixture = directRes[0];

                    // ── Also fetch /fixtures/odds to extract actual overs + wickets ──
                    // OddsPapi fancy markets ("N Over Run" handicap lines, "Fall of Nth Wkt")
                    // provide far more accurate overs/wickets than run-rate estimation.
                    try {
                        const oddsRaw = await getFixtureOdds(dbM.matchId);
                        if (oddsRaw) {
                            const oddsSource = (oddsRaw.odds && typeof oddsRaw.odds === 'object') ? oddsRaw.odds : oddsRaw;
                            // normalizedOdds: keyed by bookie → array of quote objects
                            const normalizedOdds = {};
                            if (Array.isArray(oddsSource)) {
                                for (const q of oddsSource) {
                                    if (!q) continue;
                                    const bk = q.bookmakerName || q.bookmaker || 'unknown';
                                    if (!normalizedOdds[bk]) normalizedOdds[bk] = [];
                                    normalizedOdds[bk].push(q);
                                }
                            } else if (typeof oddsSource === 'object') {
                                for (const [bk, qs] of Object.entries(oddsSource)) {
                                    if (!qs) continue;
                                    normalizedOdds[bk] = Array.isArray(qs) ? qs.filter(Boolean) : Object.values(qs).filter(Boolean);
                                }
                            }
                            const format = require('./cricketEngine').detectFormat(
                                dbM.league || fixture.tournament?.tournamentName || ''
                            );
                            fixture._oddsHint = extractOddsHint(normalizedOdds, format.maxOvers);
                            fixture._hasActiveExchangeOdds = Object.entries(normalizedOdds).some(([bk, quotes]) =>
                                bk.includes('ex') && Array.isArray(quotes) && quotes.some((q) =>
                                    q && q.active !== false && Number(q.price) > 1.02 && Number(q.price) < 50
                                )
                            );
                            if (fixture._oddsHint.actualOvers != null || fixture._oddsHint.actualWickets != null) {
                                console.log(`[ScoreService] ⚡ OddsHint for ${dbM.teamA} v ${dbM.teamB}: overs=${fixture._oddsHint.actualOvers} wkts=${fixture._oddsHint.actualWickets}`);
                            }
                        }
                    } catch (oddsErr) {
                        // silent — odds fetch is best-effort; score still updates without hint
                    }

                    extraFixtures.push(fixture);
                    console.log(`[ScoreService] ✅ Direct fixture lookup hit for ${dbM.teamA} v ${dbM.teamB} (${dbM.matchId})`);
                }
            } catch (fetchErr) {
                // silent — direct fetch is best-effort
            }
        }

        // Merge global + direct-fetched fixtures, deduplicating by fixtureId
        const allFixtures = [...(Array.isArray(response) ? response : [])];
        for (const f of extraFixtures) {
            if (!globalLiveIds.has(String(f.fixtureId))) {
                allFixtures.push(f);
            }
        }

        if (!allFixtures || allFixtures.length === 0) {
            return;
        }

        let updatedCount = 0;

        for (const liveData of allFixtures) {
            const matchId = liveData.fixtureId;
            let matchInDb = await Match.findOne({ matchId });

            if (!matchInDb) {
                const { shouldIncludeFixture } = require('./fixtureFilter');
                if (!shouldIncludeFixture(liveData)) {
                    continue;
                }
                // Upsert new live match if it was missed by matchService and passes filter
                matchInDb = await Match.create({
                    matchId: matchId,
                    tournamentId: liveData.tournament?.tournamentId || null,
                    teamA: liveData.participants?.participant1Name || 'Team 1',
                    teamB: liveData.participants?.participant2Name || 'Team 2',
                    league: liveData.tournament?.tournamentName || 'Unknown League',
                    startTime: new Date((liveData.startTime || Math.floor(Date.now() / 1000)) * 1000),
                    status: 'live',
                    tossMarketStatus: 'CLOSED',
                    tossBackA: null,
                    tossLayA: null,
                    tossBackB: null,
                    tossLayB: null,
                    sportKey: 'cricket_international',
                    lastUpdated: new Date()
                });
                console.log(`[ScoreService] Automatically added verified real LIVE match: ${matchInDb.teamA} v ${matchInDb.teamB} (Toss Closed)`);
            } else {
                // Primary Guard: Never let delayed OddsPapi scores overwrite matches managed by Roanuz or Sportmonks failover
                if (matchInDb.roanuzMatchKey || scoreProviderManager.hasCachedScore(matchInDb)) {
                    continue; // Authoritative Roanuz/Sportmonks live ball-by-ball active — skip OddsPapi fallback
                }

                // Guard: Don't overwrite if Sportmonks updated this match within the last 30 seconds
                const lastUp = matchInDb.score?.lastUpdated || matchInDb.lastUpdated;
                if (lastUp && matchInDb.sportmonksFixtureId) {
                    const ageMs = Date.now() - new Date(lastUp).getTime();
                    if (ageMs < 30000) {
                        continue; // Fresh Sportmonks data — skip OddsPapi fallback for this match
                    }
                }
            }

            // ✅ GUARD: Never write live scores to a future match (startTime > now + 24h)
            // Prevents cross-series contamination (e.g., live Test score onto future ODI)
            if (matchInDb.startTime) {
                const msUntilStart = new Date(matchInDb.startTime).getTime() - Date.now();
                if (msUntilStart > 24 * 60 * 60 * 1000 && matchInDb.status !== 'live') {
                    console.warn(`[ScoreService] ⚠️ Skipping score update for future match ${matchId} (starts in ${Math.round(msUntilStart / 3600000)}h)`);
                    continue;
                }
            }

            const parsedScore = extractLiveScorePayload(liveData, matchInDb.score || {}, liveData._oddsHint || {});
            const teamA_score = parsedScore.teamA_runs;
            const teamB_score = parsedScore.teamB_runs;

            // Determine if match is finished
            const p1Total = parseInt(teamA_score.split('/')[0], 10) || 0;
            const p2Total = parseInt(teamB_score.split('/')[0], 10) || 0;

            // Monotonic Progress Guard: Cricket scores within an innings can never decrease
            const currRunsA = parseInt(String(matchInDb.score?.teamA_runs || '0').split('/')[0], 10) || 0;
            const currRunsB = parseInt(String(matchInDb.score?.teamB_runs || '0').split('/')[0], 10) || 0;
            if (matchInDb.score?.innings && matchInDb.score.innings === parsedScore.innings) {
                if ((p1Total < currRunsA && p1Total > 0) || (p2Total < currRunsB && p2Total > 0)) {
                    continue; // Reject regressive / out-of-order score update
                }
            }

            const { isTestMatchFormat } = require('./fixtureFilter');
            const isTestMatch = isTestMatchFormat({
                league: matchInDb?.league || liveData.tournament?.tournamentName,
                teamA: matchInDb?.teamA,
                teamB: matchInDb?.teamB,
                format: matchInDb?.format,
                isTestMatch: matchInDb?.isTestMatch,
            });

            const isLiveStatus = Boolean(liveData.status?.live === true ||
                liveData.status?.statusName === 'Live' ||
                liveData.status?.statusId === 1);

            const isApiFinished = !isLiveStatus && !isTestMatch && (
                liveData.status?.statusName === 'Finished' ||
                liveData.status?.statusId === 2
            );

            const p1Wkts = parseInt(String(teamA_score).split('/')[1], 10) || Number(parsedScore.teamA_wickets) || 0;
            const p2Wkts = parseInt(String(teamB_score).split('/')[1], 10) || Number(parsedScore.teamB_wickets) || 0;
            const bothTeamsBatted = (p1Total > 0 || p1Wkts > 0) && (p2Total > 0 || p2Wkts > 0);
            const isSecondInningsChasing = parsedScore.target > 0 && (parsedScore.innings >= 2) && bothTeamsBatted;

            const isTargetReached = isSecondInningsChasing && (
                (parsedScore.battingTeam === 'teamB' && p2Total >= parsedScore.target) ||
                (parsedScore.battingTeam === 'teamA' && p1Total >= parsedScore.target)
            );

            const isBallsExhausted = isSecondInningsChasing && parsedScore.remBalls === 0 && parsedScore.remRuns > 0;

            let isApiConfirmedFinished = isApiFinished;
            if (isApiFinished) {
                try {
                    const { verifyMatchCompletionWithRoanuz } = require('./resultSettlementService');
                    const rzCheck = await verifyMatchCompletionWithRoanuz(matchInDb, liveData);
                    if (rzCheck.known && !rzCheck.confirmedCompleted) {
                        console.log(`[ScoreService] ⏸️ Match ${matchId} (${matchInDb.teamA} v ${matchInDb.teamB}) still active in Roanuz/Sportmonks (${rzCheck.rzStatus}/${rzCheck.rzPlayStatus}) — ignoring Oddspapi Finished.`);
                        isApiConfirmedFinished = false;
                        if (rzCheck.roanuzKey && !matchInDb.roanuzMatchKey) {
                            await Match.updateOne({ matchId }, { $set: { roanuzMatchKey: rzCheck.roanuzKey } }).catch(() => { });
                        }
                    } else if (!rzCheck.known) {
                        const existingStatusLower = String(matchInDb?.score?.statusText || '').toLowerCase();
                        const looksLikeInningsBreak = Boolean(
                            existingStatusLower.includes('innings break') ||
                            existingStatusLower.includes('stump') ||
                            existingStatusLower.includes('lunch') ||
                            existingStatusLower.includes('tea') ||
                            existingStatusLower.includes('rain') ||
                            existingStatusLower.includes('delay') ||
                            (parsedScore.target > 0 && !bothTeamsBatted)
                        );
                        const oneSided = (p1Total === 0 && p2Total > 0) || (p2Total === 0 && p1Total > 0);
                        const minsElapsed = matchInDb?.startTime ? (Date.now() - new Date(matchInDb.startTime).getTime()) / 60000 : 0;
                        const minWaitMins = /odi|one day|list a/i.test(matchInDb?.league || '') ? 480 : 220;
                        const hasOpenExchange = Boolean(
                            liveData._hasActiveExchangeOdds ||
                            (matchInDb?.backOddsA > 1.02 && matchInDb?.backOddsB > 1.02 && matchInDb?.backOddsA < 20 && matchInDb?.backOddsB < 20)
                        );
                        if (looksLikeInningsBreak || hasOpenExchange || (oneSided && minsElapsed >= 0 && minsElapsed < minWaitMins)) {
                            console.log(`[ScoreService] ⏸️ Match ${matchId} (${matchInDb.teamA} v ${matchInDb.teamB}) appears in innings break/active exchange trading (${p1Total}-${p2Total}, ${minsElapsed.toFixed(0)}m) — keeping LIVE.`);
                            isApiConfirmedFinished = false;
                        }
                    }
                } catch (_) { }
            }

            const isFinished = isTestMatch
                ? false
                : (isApiConfirmedFinished || (parsedScore.target > 0 && isTargetReached) || (!isLiveStatus && isBallsExhausted));

            let winner = null; // Always derive winner fresh — never carry stale DB value for live matches

            if (isFinished) {
                if (parsedScore.target > 0) {
                    if (isTargetReached) {
                        winner = parsedScore.battingTeam === 'teamB' ? matchInDb.teamB : matchInDb.teamA;
                    } else if (p1Total > p2Total) {
                        winner = matchInDb.teamA;
                    } else if (p2Total > p1Total) {
                        winner = matchInDb.teamB;
                    } else {
                        winner = 'TIE';
                    }
                } else {
                    if (p1Total > p2Total) winner = matchInDb.teamA;
                    else if (p2Total > p1Total) winner = matchInDb.teamB;
                    else winner = 'TIE';
                }
            }
            // If match is LIVE, winner must be null — prevents UI from showing "MATCH COMPLETED"

            const currentStatus = isFinished ? 'completed' : 'live';
            const oversDisplay = isFinished ? "Final" : parsedScore.overs;

            const hasChanged = (
                matchInDb.score?.teamA_runs !== teamA_score ||
                matchInDb.score?.teamB_runs !== teamB_score ||
                matchInDb.score?.overs !== oversDisplay ||
                matchInDb.score?.runRate !== parsedScore.runRate ||
                matchInDb.score?.reqRunRate !== parsedScore.reqRunRate ||
                matchInDb.score?.thisOver?.join(',') !== parsedScore.thisOver.join(',') ||
                matchInDb.score?.remRuns !== parsedScore.remRuns ||
                matchInDb.score?.remBalls !== parsedScore.remBalls ||
                matchInDb.score?.battingTeam !== parsedScore.battingTeam ||
                matchInDb.status !== currentStatus
            );

            const scoreLastUpMs = matchInDb.score?.lastUpdated ? new Date(matchInDb.score.lastUpdated).getTime() : 0;
            const shouldRefreshTimestamp = currentStatus === 'live' && (!scoreLastUpMs || (Date.now() - scoreLastUpMs) > 25000);
            const shouldCloseToss = matchInDb.tossMarketStatus !== 'CLOSED' || matchInDb.tossBackA !== null;

            if (hasChanged || shouldCloseToss || isFinished || shouldRefreshTimestamp) {
                const updatePayload = {
                    status: currentStatus,
                    winner: winner,
                    score: {
                        teamA_runs: teamA_score,
                        teamB_runs: teamB_score,
                        teamA_wickets: parsedScore.teamA_wickets,
                        teamB_wickets: parsedScore.teamB_wickets,
                        overs: oversDisplay,
                        wickets: parsedScore.wickets,
                        target: parsedScore.target,
                        runRate: parsedScore.runRate,
                        reqRunRate: parsedScore.reqRunRate,
                        thisOver: parsedScore.thisOver,
                        remRuns: parsedScore.remRuns,
                        remBalls: parsedScore.remBalls,
                        battingTeam: parsedScore.battingTeam,
                        battingTeamName: parsedScore.battingTeamName,
                        innings: parsedScore.innings,
                        periods: parsedScore.periods,
                        // Track whether overs came from real odds market data or were estimated
                        oversSource: parsedScore.oversSource || 'estimated',
                        lastUpdated: new Date()
                    },
                    lastUpdated: new Date()
                };

                if (shouldCloseToss) {
                    updatePayload.tossMarketStatus = 'CLOSED';
                    updatePayload.tossBackA = null;
                    updatePayload.tossLayA = null;
                    updatePayload.tossBackB = null;
                    updatePayload.tossLayB = null;
                    updatePayload.tossDepthBackA = '0';
                    updatePayload.tossDepthLayA = '0';
                    updatePayload.tossDepthBackB = '0';
                    updatePayload.tossDepthLayB = '0';
                }

                if (isFinished) {
                    updatePayload.completedAt = matchInDb?.completedAt || new Date();
                    updatePayload.marketStatus = 'CLOSED';
                    updatePayload.bookmakerMarketStatus = 'CLOSED';
                    updatePayload.tossMarketStatus = 'CLOSED';
                    updatePayload.backOddsA = null;
                    updatePayload.layOddsA = null;
                    updatePayload.backOddsB = null;
                    updatePayload.layOddsB = null;
                    updatePayload.bookmakerBackA = null;
                    updatePayload.bookmakerLayA = null;
                    updatePayload.bookmakerBackB = null;
                    updatePayload.bookmakerLayB = null;
                    updatePayload.tossBackA = null;
                    updatePayload.tossLayA = null;
                    updatePayload.tossBackB = null;
                    updatePayload.tossLayB = null;
                }

                await Match.updateOne({ matchId }, { $set: updatePayload });
                updatedCount++;

                if (isFinished) {
                    const { settleMatch } = require('./settlementService');
                    const resultCacheService = require('./resultCacheService');
                    const updatedDoc = matchInDb?.toObject ? matchInDb.toObject() : matchInDb;
                    await resultCacheService.publishCompletedMatchResult(
                        { ...updatedDoc, ...updatePayload, matchId },
                        io,
                        { broadcastCatalog: true }
                    ).catch(() => { });
                    settleMatch(matchId, winner || 'VOID', io).catch(err => {
                        console.error('[ScoreService] Settlement error:', err.message);
                    });
                }

                if (shouldCloseToss && io) {
                    io.emit('toss_odds_update', {
                        matchId: String(matchId),
                        tossMarketStatus: 'CLOSED',
                        tossWinner: matchInDb.tossWinner || null,
                        tossBackA: null,
                        tossLayA: null,
                        tossBackB: null,
                        tossLayB: null,
                        isLive: currentStatus === 'live',
                        updatedAt: new Date()
                    });
                }
            }

            if (io) {
                io.emit('live_score_update', {
                    matchId: matchId,
                    score: parsedScore.battingTeam === 'teamB' ? p2Total : p1Total,
                    overs: oversDisplay,
                    wickets: parsedScore.wickets,
                    teamA_wickets: parsedScore.teamA_wickets,
                    teamB_wickets: parsedScore.teamB_wickets,
                    status: currentStatus,
                    teamA_runs: teamA_score,
                    teamB_runs: teamB_score,
                    target: parsedScore.target,
                    runRate: parsedScore.runRate,
                    reqRunRate: parsedScore.reqRunRate,
                    thisOver: parsedScore.thisOver,
                    remRuns: parsedScore.remRuns,
                    remBalls: parsedScore.remBalls,
                    battingTeam: parsedScore.battingTeam,
                    battingTeamName: parsedScore.battingTeamName,
                    innings: parsedScore.innings,
                    periods: parsedScore.periods
                });

                const fancyMarketsService = require('./fancyMarketsService');
                fancyMarketsService.handleLiveMatchOdds(matchId, io);
            }
        }

        // 2. Handle matches marked 'live' in DB but NOT in the current API response
        //    IMPORTANT: /fixtures/live only returns ~5 results, so omission does NOT mean finished.
        //    We must do a targeted fixture lookup to verify the actual status before settling.
        const liveMatchIdsFromApi = response.map(m => m.fixtureId);
        const staleMatches = await Match.find({
            status: 'live',
            matchId: { $nin: liveMatchIdsFromApi }
        });

        if (staleMatches.length > 0) {
            console.log(`[ScoreService] 🔍 Found ${staleMatches.length} DB-live matches not in /fixtures/live. Verifying via targeted lookup...`);
            const confirmedStaleIds = [];
            for (const staleMatch of staleMatches) {
                try {
                    const verifyRes = await getData('fixtures', {
                        params: { fixtureIds: staleMatch.matchId }
                    });
                    if (Array.isArray(verifyRes) && verifyRes.length > 0) {
                        const f = verifyRes[0];
                        const stillLive = Boolean(f.status?.live || f.status?.statusId === 1 || f.status?.statusName === 'Live');
                        const isFinished = !stillLive && (f.status?.statusName === 'Finished' || f.status?.statusId === 2);
                        if (stillLive) {
                            // Never let delayed OddsPapi scores overwrite authoritative Roanuz or fresh Sportmonks data
                            if (staleMatch.roanuzMatchKey || scoreProviderManager.hasCachedScore(staleMatch)) {
                                continue;
                            }
                            const lastUp = staleMatch.score?.lastUpdated || staleMatch.lastUpdated;
                            if (lastUp && staleMatch.sportmonksFixtureId && (Date.now() - new Date(lastUp).getTime()) < 30000) {
                                continue;
                            }

                            // ✅ GUARD: Don't set a future match to 'live' from stale verification
                            if (staleMatch.startTime) {
                                const msUntilStart = new Date(staleMatch.startTime).getTime() - Date.now();
                                if (msUntilStart > 24 * 60 * 60 * 1000) {
                                    console.warn(`[ScoreService] ⚠️ Skipping stale-verify live write for future match ${staleMatch.matchId} (starts in ${Math.round(msUntilStart / 3600000)}h)`);
                                    confirmedStaleIds.push(staleMatch.matchId);
                                    continue;
                                }
                            }
                            // Match is still live — just not in the small /fixtures/live response. Process its score.
                            const parsedScore = extractLiveScorePayload(f, staleMatch.score || {});
                            const p1 = parseInt(String(parsedScore.teamA_runs).split('/')[0], 10) || 0;
                            const p2 = parseInt(String(parsedScore.teamB_runs).split('/')[0], 10) || 0;
                            await Match.updateOne(
                                { matchId: staleMatch.matchId },
                                {
                                    $set: {
                                        status: 'live',
                                        winner: null, // Clear any stale winner
                                        score: {
                                            teamA_runs: parsedScore.teamA_runs,
                                            teamB_runs: parsedScore.teamB_runs,
                                            overs: parsedScore.overs,
                                            wickets: parsedScore.wickets,
                                            target: parsedScore.target,
                                            runRate: parsedScore.runRate,
                                            reqRunRate: parsedScore.reqRunRate,
                                            thisOver: parsedScore.thisOver,
                                            remRuns: parsedScore.remRuns,
                                            remBalls: parsedScore.remBalls,
                                            battingTeam: parsedScore.battingTeam,
                                            battingTeamName: parsedScore.battingTeamName,
                                            innings: parsedScore.innings,
                                            periods: parsedScore.periods,
                                            lastUpdated: new Date()
                                        },
                                        lastUpdated: new Date()
                                    }
                                }
                            );
                            if (io) {
                                io.emit('live_score_update', {
                                    matchId: staleMatch.matchId,
                                    score: parsedScore.battingTeam === 'teamB' ? p2 : p1,
                                    overs: parsedScore.overs,
                                    wickets: parsedScore.wickets,
                                    status: 'live',
                                    teamA_runs: parsedScore.teamA_runs,
                                    teamB_runs: parsedScore.teamB_runs,
                                    target: parsedScore.target,
                                    runRate: parsedScore.runRate,
                                    reqRunRate: parsedScore.reqRunRate,
                                    thisOver: parsedScore.thisOver,
                                    remRuns: parsedScore.remRuns,
                                    remBalls: parsedScore.remBalls,
                                    battingTeam: parsedScore.battingTeam,
                                    battingTeamName: parsedScore.battingTeamName,
                                    innings: parsedScore.innings,
                                    periods: parsedScore.periods
                                });
                            }
                            console.log(`[ScoreService] ✅ ${staleMatch.teamA} v ${staleMatch.teamB} confirmed STILL LIVE via targeted lookup.`);
                        } else if (isFinished) {
                            if (staleMatch.roanuzMatchKey || scoreProviderManager.hasCachedScore(staleMatch)) {
                                continue;
                            }
                            const hasOpenExchange = Boolean(
                                staleMatch.marketStatus === 'OPEN' &&
                                staleMatch.backOddsA > 1.02 &&
                                staleMatch.backOddsB > 1.02 &&
                                staleMatch.backOddsA < 20 &&
                                staleMatch.backOddsB < 20
                            );
                            if (hasOpenExchange) {
                                console.log(`[ScoreService] ⏸️ ${staleMatch.teamA} v ${staleMatch.teamB} still has open trading odds — skipping Finished flag.`);
                                continue;
                            }
                            confirmedStaleIds.push(staleMatch.matchId);
                            console.log(`[ScoreService] 🏁 ${staleMatch.teamA} v ${staleMatch.teamB} confirmed FINISHED via targeted lookup.`);
                        } else {
                            console.log(`[ScoreService] ⏳ ${staleMatch.teamA} v ${staleMatch.teamB} status: ${f.status?.statusName} — not settling yet.`);
                        }
                    }
                } catch (err) {
                    console.warn(`[ScoreService] Could not verify fixture ${staleMatch.matchId}:`, err.message);
                }
            }
            if (confirmedStaleIds.length > 0) {
                console.log(`[ScoreService] 🏁 ${confirmedStaleIds.length} matches confirmed finished. Triggering settlement...`);
                const { processMatchResults } = require('./resultSettlementService');
                processMatchResults(io).catch(err => console.error('[ScoreService] Settlement trigger error:', err.message));
            }
        }

        if (updatedCount > 0) {
            console.log(`[ScoreService] Updated live scores for ${updatedCount} matches.`);
        }

    } catch (error) {
        console.error('[ScoreService] Error updating scores:', error.message);
    }
};

module.exports = { updateLiveScores, extractLiveScorePayload };
