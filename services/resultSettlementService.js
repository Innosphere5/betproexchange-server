const Match = require('../models/Match');
const Bet = require('../models/Bet');
const { getData } = require('./apiManager');
const { settleMatch } = require('./settlementService');
const { broadcastActiveCatalog } = require('./matchCatalogService');
const { isTestMatchFormat } = require('./fixtureFilter');
const supabaseService = require('./supabaseService');

/**
 * Verifies against Roanuz whether a cricket match (Test, ODI, T20, T10) has truly concluded
 * (all required innings completed & official winner/result recorded).
 * Oddspapi frequently flags live matches as statusId=2 ("Finished") mid-innings, during breaks, or at Stumps.
 */
async function verifyMatchCompletionWithSportmonks(dbMatch, apiMatch) {
    try {
        if (process.env.SPORTMONKS_ENABLED !== 'true' || String(process.env.SCORE_PROVIDER_MODE || 'roanuz').toLowerCase().trim() === 'roanuz') {
            return { known: false, confirmedCompleted: false };
        }
        const poolClient = require('./sportmonksPoolClient');
        if (!poolClient?.slots?.length) {
            return { known: false, confirmedCompleted: false };
        }
        const { parseSportmonksFixture } = require('./sportmonksScoreService');
        const teamA = dbMatch?.teamA || apiMatch?.participants?.participant1Name || '';
        const teamB = dbMatch?.teamB || apiMatch?.participants?.participant2Name || '';
        const norm = (s) => String(s || '').toLowerCase()
            .replace(/\b(women|w|team|cricket|national|men|xi)\b/g, '')
            .replace(/[^a-z0-9]/g, '');
        const nA = norm(teamA);
        const nB = norm(teamB);

        let fixture = null;
        if (dbMatch?.sportmonksFixtureId) {
            fixture = await poolClient.getFixtureById(dbMatch.sportmonksFixtureId).catch(() => null);
        }

        if (!fixture && nA && nB) {
            const targetDate = dbMatch?.startTime
                ? new Date(dbMatch.startTime).toISOString().slice(0, 10)
                : new Date().toISOString().slice(0, 10);
            const dayFixtures = await poolClient.getFixturesByDate(targetDate).catch(() => []);
            if (Array.isArray(dayFixtures)) {
                fixture = dayFixtures.find((f) => {
                    const fA = norm(f.localteam?.name);
                    const fB = norm(f.visitorteam?.name);
                    return (fA === nA && fB === nB) || (fA === nB && fB === nA);
                }) || null;
                if (fixture?.id) {
                    const detailed = await poolClient.getFixtureById(fixture.id).catch(() => null);
                    if (detailed) fixture = detailed;
                }
            }
        }

        if (!fixture) {
            return { known: false, confirmedCompleted: false };
        }

        const parsed = parseSportmonksFixture(fixture, dbMatch);
        if (!parsed) {
            return { known: false, confirmedCompleted: false };
        }

        const smStatus = String(fixture.status || '').toLowerCase();
        const isFinished = parsed.status === 'completed';
        if (!isFinished) {
            return { known: true, confirmedCompleted: false, sportmonksFixtureId: fixture.id, rzStatus: smStatus, rzPlayStatus: parsed.status };
        }

        return {
            known: true,
            confirmedCompleted: true,
            sportmonksFixtureId: fixture.id,
            winningTeam: parsed.winner || 'VOID',
            rzStatus: smStatus,
            rzPlayStatus: 'completed',
        };
    } catch (err) {
        console.warn('[ResultSettlement] Sportmonks fallback completion check warning:', err.message);
        return { known: false, confirmedCompleted: false };
    }
}

async function verifyMatchCompletionWithRoanuz(dbMatch, apiMatch, cachedFixturesData = null) {
    try {
        const roanuzClient = require('./roanuzClient');
        const teamA = dbMatch?.teamA || apiMatch?.participants?.participant1Name || '';
        const teamB = dbMatch?.teamB || apiMatch?.participants?.participant2Name || '';
        const norm = (s) => String(s || '').toLowerCase()
            .replace(/\b(women|w|team|cricket|national|men|xi)\b/g, '')
            .replace(/[^a-z0-9]/g, '');
        const nA = norm(teamA);
        const nB = norm(teamB);

        const isTest = isTestMatchFormat({
            league: dbMatch?.league || apiMatch?.tournament?.tournamentName,
            teamA,
            teamB,
            format: dbMatch?.format,
            isTestMatch: dbMatch?.isTestMatch,
        });

        let matchKey = dbMatch?.roanuzMatchKey || null;
        if (!matchKey && nA && nB) {
            const fixturesData = cachedFixturesData || await roanuzClient.getFixtures().catch(() => null);
            const days = fixturesData?.data?.month?.days || [];
            const targetMs = dbMatch?.startTime
                ? new Date(dbMatch.startTime).getTime()
                : (apiMatch?.startTime ? Number(apiMatch.startTime) * 1000 : 0);
            const maxWindowHours = isTest ? 130 : 48;

            for (const d of days) {
                for (const m of (d.matches || [])) {
                    const mA = norm(m.teams?.a?.name);
                    const mB = norm(m.teams?.b?.name);
                    const teamsMatch = (mA === nA && mB === nB) || (mA === nB && mB === nA);
                    if (!teamsMatch) continue;
                    if (targetMs > 0 && m.start_at) {
                        const diffH = Math.abs(Number(m.start_at) * 1000 - targetMs) / 3600000;
                        if (diffH > maxWindowHours) continue;
                    }
                    matchKey = m.key;
                    break;
                }
                if (matchKey) break;
            }
        }

        if (!matchKey) {
            return await verifyMatchCompletionWithSportmonks(dbMatch, apiMatch);
        }

        const detail = await roanuzClient.getMatch(matchKey).catch(() => null);
        const data = detail?.data;
        if (!data) {
            return await verifyMatchCompletionWithSportmonks(dbMatch, apiMatch);
        }

        const rzStatus = String(data.status || '').toLowerCase();
        const rzPlayStatus = String(data.play_status || '').toLowerCase();
        const hasWinnerOrResult = Boolean(
            data.winner ||
            data.play?.result?.winner ||
            ['draw', 'tie', 'no_result'].includes(String(data.play?.result?.result_type || '').toLowerCase())
        );

        const isCompletedInRoanuz = (rzStatus === 'completed' || rzPlayStatus === 'completed') && hasWinnerOrResult;
        if (!isCompletedInRoanuz) {
            return { known: true, confirmedCompleted: false, roanuzKey: matchKey, rzStatus, rzPlayStatus };
        }

        let winningTeam = 'VOID';
        const rawWinnerKey = data.winner || data.play?.result?.winner;
        const rType = String(data.play?.result?.result_type || '').toLowerCase();
        if (rawWinnerKey === 'a') winningTeam = (norm(data.teams?.a?.name) === nB ? teamB : (norm(data.teams?.a?.name) === nA ? teamA : data.teams?.a?.name)) || teamA;
        else if (rawWinnerKey === 'b') winningTeam = (norm(data.teams?.b?.name) === nA ? teamA : (norm(data.teams?.b?.name) === nB ? teamB : data.teams?.b?.name)) || teamB;
        else if (rType === 'draw') winningTeam = 'The Draw';
        else if (rType === 'tie') winningTeam = 'TIE';

        return { known: true, confirmedCompleted: true, roanuzKey: matchKey, winningTeam, rzStatus, rzPlayStatus };
    } catch (err) {
        console.warn('[ResultSettlement] Roanuz completion verification warning:', err.message);
        return await verifyMatchCompletionWithSportmonks(dbMatch, apiMatch);
    }
}

const verifyTestMatchCompletionWithRoanuz = verifyMatchCompletionWithRoanuz;

/**
 * processMatchResults
 * 
 * Uses oddspapi REST API to fetch recently completed fixtures,
 * determine the winner, and trigger bet settlement.
 * 
 * ENHANCED:
 * 1. Checks all pending matches and ALL un-settled bets in DB.
 * 2. Directly passes fixtureIds to Oddspapi v5 to retrieve official finished status & scores.
 * 3. Handles flexible fixtureId matching (with/without 'id' prefix).
 * 4. Extracts winner from Oddspapi scores (result, fulltime, or period breakdown).
 * 5. Upserts Match record in DB if missing/pruned so UI reflects completed status & winner.
 * 6. Invokes settleMatch which calculates liability/profit, updates wallets, and distributes
 *    P/L up the hierarchy chain to reflect accurately in Daily Report and Final Sheet.
 */
const processMatchResults = async (io) => {
    try {
        console.log('[ResultSettlement] Checking for completed match results...');

        // 1. Get IDs from pending/un-resulted matches in DB
        const pendingMatches = await Match.find({
            $or: [
                { status: { $ne: 'completed' } },
                { winner: null },
                { winner: { $exists: false } }
            ]
        });
        const pendingMatchIds = pendingMatches.map(m => m.matchId).filter(Boolean);

        // 2. Get IDs from active/unsettled bets (catches matches that were pruned from DB)
        const activeBets = await Bet.find({
            status: { $in: ['pending', 'MATCHED'] }
        });
        const betMatchIds = [...new Set(activeBets.map(b => b.matchId).filter(Boolean))];

        // Combine unique IDs to check
        const allIdsToCheck = [...new Set([...pendingMatchIds, ...betMatchIds])];

        if (allIdsToCheck.length === 0) {
            console.log('[ResultSettlement] No pending matches or active bets found to check.');
            return;
        }

        console.log(`[ResultSettlement] Found ${allIdsToCheck.length} unique match IDs to check result status:`, allIdsToCheck);

        // 3. Collect API fixtures:
        // A. Direct targeted fetch by fixtureIds (handles fixtures regardless of start date)
        // Format IDs both as original and with/without 'id' prefix to ensure Oddspapi matches
        const formattedFixtureIds = [];
        allIdsToCheck.forEach(id => {
            const raw = String(id).trim();
            if (raw) {
                formattedFixtureIds.push(raw);
                if (raw.startsWith('id')) {
                    formattedFixtureIds.push(raw.replace(/^id/, ''));
                } else {
                    formattedFixtureIds.push(`id${raw}`);
                }
            }
        });

        const uniqueApiIds = [...new Set(formattedFixtureIds)];
        const apiFixturesMap = new Map();

        // Batch in groups of 20 IDs for Oddspapi
        const BATCH_SIZE = 20;
        for (let i = 0; i < uniqueApiIds.length; i += BATCH_SIZE) {
            const chunk = uniqueApiIds.slice(i, i + BATCH_SIZE);
            try {
                const chunkResponse = await getData('fixtures', {
                    params: { fixtureIds: chunk.join(',') }
                });
                if (Array.isArray(chunkResponse)) {
                    chunkResponse.forEach(f => {
                        const fId = String(f.fixtureId || f.id || '');
                        if (fId) {
                            apiFixturesMap.set(fId, f);
                            apiFixturesMap.set(fId.replace(/^id/, ''), f);
                            apiFixturesMap.set(`id${fId.replace(/^id/, '')}`, f);
                        }
                    });
                }
            } catch (err) {
                console.warn(`[ResultSettlement] Failed to fetch fixtures chunk:`, err.message);
            }
        }

        // B. Also fetch general recent fixtures window as a fallback
        const yesterdayTs = Math.floor((Date.now() - 36 * 60 * 60 * 1000) / 1000);
        const tomorrowTs = Math.floor((Date.now() + 24 * 60 * 60 * 1000) / 1000);

        try {
            const windowResponse = await getData('fixtures', {
                params: {
                    startTimeFrom: yesterdayTs,
                    startTimeTo: tomorrowTs,
                }
            });
            if (Array.isArray(windowResponse)) {
                windowResponse.forEach(f => {
                    const fId = String(f.fixtureId || f.id || '');
                    if (fId && !apiFixturesMap.has(fId)) {
                        apiFixturesMap.set(fId, f);
                        apiFixturesMap.set(fId.replace(/^id/, ''), f);
                        apiFixturesMap.set(`id${fId.replace(/^id/, '')}`, f);
                    }
                });
            }
        } catch (err) {
            console.warn(`[ResultSettlement] Failed window fetch:`, err.message);
        }

        console.log(`[ResultSettlement] Total API fixtures retrieved for settlement evaluation: ${apiFixturesMap.size}`);

        const roanuzClient = require('./roanuzClient');
        const cachedRoanuzFixtures = await roanuzClient.getFixtures().catch(() => null);

        for (const matchId of allIdsToCheck) {
            const cleanId = String(matchId).replace(/^id/, '');
            const altId = String(matchId).startsWith('id') ? cleanId : `id${cleanId}`;

            const apiMatch = apiFixturesMap.get(String(matchId)) ||
                apiFixturesMap.get(cleanId) ||
                apiFixturesMap.get(altId);

            if (!apiMatch) {
                continue;
            }

            const statusObj = apiMatch.status || {};
            const statusName = String(statusObj.statusName || '').toLowerCase().trim();
            const statusId = Number(statusObj.statusId);

            const isLive = Boolean(apiMatch.status?.live || statusName === 'live' || statusId === 1);

            // oddspapi statuses: statusId=2 means "Finished", statusId=3 means "Cancelled"
            const isCompleted = !isLive && (
                statusName === 'finished' ||
                statusName === 'ended' ||
                statusId === 2
            );

            const isCancelled = statusName === 'cancelled' ||
                statusName === 'abandoned' ||
                statusId === 3;

            // Handle reissuedFixtureId for postponed/re-listed matches
            if (isCancelled) {
                const reissuedId = apiMatch.reissuedFixtureId;
                if (reissuedId) {
                    console.log(`[ResultSettlement] 🔁 Match ${matchId} fixture reissued as ${reissuedId}. Carrying over bets...`);
                    await Match.updateMany(
                        { matchId: { $in: [matchId, altId] } },
                        { $set: { reissuedFixtureId: reissuedId, oddsApiEventId: reissuedId, lastUpdated: new Date() } }
                    );
                    continue;
                }

                const startTimeMs = apiMatch.startTime ? apiMatch.startTime * 1000 : 0;
                const hoursSinceStart = startTimeMs > 0 ? (Date.now() - startTimeMs) / (1000 * 60 * 60) : 0;

                if (hoursSinceStart > 12) {
                    console.log(`[ResultSettlement] ⛔ Permanent cancellation confirmed for ${matchId}. Refunding bets.`);
                    const nowTs = new Date();
                    await Match.updateMany(
                        { matchId: { $in: [matchId, altId] } },
                        { $set: { status: 'completed', winner: 'REFUND', marketStatus: 'CLOSED', completedAt: nowTs, lastUpdated: nowTs } }
                    );
                    await settleMatch(matchId, 'REFUND', io);
                }
                continue;
            }

            if (isCompleted) {
                console.log(`[ResultSettlement] 🏆 Match ${matchId} (${apiMatch.participants?.participant1Name} v ${apiMatch.participants?.participant2Name}) is FINISHED.`);

                // Extract scores
                const scoresObj = apiMatch.scores || {};
                const resultScore = scoresObj.result || scoresObj.fulltime || scoresObj['0'] || {};
                let p1Score = Number(resultScore.participant1Score || 0);
                let p2Score = Number(resultScore.participant2Score || 0);

                // Fallback score scan across periods if result/fulltime not explicitly set
                if (p1Score === 0 && p2Score === 0) {
                    for (const [key, val] of Object.entries(scoresObj)) {
                        if (val && typeof val === 'object') {
                            const s1 = Number(val.participant1Score || 0);
                            const s2 = Number(val.participant2Score || 0);
                            if (s1 > p1Score) p1Score = s1;
                            if (s2 > p2Score) p2Score = s2;
                        }
                    }
                }

                let dbMatch = await Match.findOne({ matchId: { $in: [matchId, altId] } });
                const sampleBet = activeBets.find(b => b.matchId === matchId || b.matchId === altId);

                // Authoritative Roanuz verification across ALL cricket formats (T10, T20, ODI, Test):
                // Oddspapi often flags statusId=2 ("Finished") during innings breaks, Stumps, or live mid-innings!
                const isTest = isTestMatchFormat({
                    league: dbMatch?.league || apiMatch.tournament?.tournamentName,
                    teamA: dbMatch?.teamA || apiMatch.participants?.participant1Name,
                    teamB: dbMatch?.teamB || apiMatch.participants?.participant2Name,
                    format: dbMatch?.format,
                    isTestMatch: dbMatch?.isTestMatch,
                });

                let roanuzWinnerOverride = null;
                const rzCheck = await verifyMatchCompletionWithRoanuz(dbMatch, apiMatch, cachedRoanuzFixtures);
                if (rzCheck.known && !rzCheck.confirmedCompleted) {
                    console.log(`[ResultSettlement] ⏸️ Match ${matchId} (${dbMatch?.teamA || ''} v ${dbMatch?.teamB || ''}) is STILL ACTIVE in Roanuz (${rzCheck.rzStatus}/${rzCheck.rzPlayStatus}) — ignoring Oddspapi Finished.`);
                    if (rzCheck.roanuzKey && dbMatch && !dbMatch.roanuzMatchKey) {
                        await Match.updateOne({ matchId: dbMatch.matchId }, { $set: { roanuzMatchKey: rzCheck.roanuzKey } }).catch(() => { });
                    }
                    continue;
                }
                if (rzCheck.known && rzCheck.confirmedCompleted && rzCheck.winningTeam) {
                    roanuzWinnerOverride = rzCheck.winningTeam;
                } else if (!rzCheck.known && isTest) {
                    const startMs = dbMatch?.startTime
                        ? new Date(dbMatch.startTime).getTime()
                        : (apiMatch.startTime ? Number(apiMatch.startTime) * 1000 : 0);
                    const hoursElapsed = startMs > 0 ? (Date.now() - startMs) / 3600000 : 0;
                    if (hoursElapsed < 100) {
                        console.log(`[ResultSettlement] ⏸️ Test match ${matchId} only ${hoursElapsed.toFixed(1)}h elapsed without Roanuz completion (${p1Score} - ${p2Score}). Skipping premature settlement.`);
                        continue;
                    }
                } else if (!rzCheck.known) {
                    // Guard for unlinked limited-overs matches where Oddspapi reports 'Finished' during innings breaks or with 1st-innings-only score
                    const startMs = dbMatch?.startTime
                        ? new Date(dbMatch.startTime).getTime()
                        : (apiMatch.startTime ? Number(apiMatch.startTime) * 1000 : 0);
                    const minsElapsed = startMs > 0 ? (Date.now() - startMs) / 60000 : 0;
                    const oneSidedOnly = (p1Score === 0 && p2Score > 0) || (p2Score === 0 && p1Score > 0);
                    const dbStatusLower = String(dbMatch?.score?.statusText || '').toLowerCase();
                    const dbTarget = Number(dbMatch?.score?.target || 0);
                    const dbP1 = parseInt(String(dbMatch?.score?.teamA_runs || '0').split('/')[0], 10) || 0;
                    const dbP2 = parseInt(String(dbMatch?.score?.teamB_runs || '0').split('/')[0], 10) || 0;
                    const dbOneSided = (dbP1 === 0 && dbP2 > 0) || (dbP2 === 0 && dbP1 > 0);
                    const looksLikeBreak = Boolean(
                        dbStatusLower.includes('innings break') ||
                        dbStatusLower.includes('break') ||
                        dbStatusLower.includes('stump') ||
                        dbStatusLower.includes('lunch') ||
                        dbStatusLower.includes('tea') ||
                        dbStatusLower.includes('rain') ||
                        dbStatusLower.includes('delay') ||
                        (dbTarget > 0 && dbOneSided)
                    );
                    const minFullMatchMins = /odi|one day|list a/i.test(dbMatch?.league || apiMatch?.tournament?.tournamentName || '') ? 480 : 220;
                    const hasOpenExchangeOdds = Boolean(
                        (dbMatch?.marketStatus === 'OPEN' || !dbMatch?.marketStatus) &&
                        dbMatch?.backOddsA > 1.02 &&
                        dbMatch?.backOddsB > 1.02 &&
                        dbMatch?.backOddsA < 20 &&
                        dbMatch?.backOddsB < 20
                    );
                    if (looksLikeBreak || hasOpenExchangeOdds || ((oneSidedOnly || dbOneSided) && minsElapsed >= 0 && minsElapsed < minFullMatchMins)) {
                        console.log(`[ResultSettlement] ⏸️ Match ${matchId} (${dbMatch?.teamA || ''} v ${dbMatch?.teamB || ''}) is still active (${p1Score} - ${p2Score}, ${minsElapsed.toFixed(0)}m elapsed, break=${looksLikeBreak}, openOdds=${hasOpenExchangeOdds}) — skipping premature settlement.`);
                        continue;
                    }
                }

                const p1Name = dbMatch?.teamA || apiMatch.participants?.participant1Name || 'Team 1';
                const p2Name = dbMatch?.teamB || apiMatch.participants?.participant2Name || 'Team 2';

                let winningTeam = roanuzWinnerOverride || 'VOID';
                if (!roanuzWinnerOverride) {
                    if (p1Score > p2Score) winningTeam = p1Name;
                    else if (p2Score > p1Score) winningTeam = p2Name;
                    else if (p1Score > 0 && p1Score === p2Score) winningTeam = 'TIE';
                    else if (sampleBet && sampleBet.matchName) {
                        winningTeam = p1Score > p2Score ? p1Name : (p2Score > p1Score ? p2Name : 'TIE');
                    }
                }

                console.log(`[ResultSettlement] Identified winner for ${matchId}: "${winningTeam}" (Scores: ${p1Name} ${p1Score} - ${p2Name} ${p2Score})`);

                // Upsert Match record in DB with completedAt so 24h TTL auto-deletes it after 1 day
                const completedAt = dbMatch?.completedAt || new Date();
                const resolvedStartTime = dbMatch?.startTime || (apiMatch.startTime ? new Date(apiMatch.startTime * 1000) : new Date());
                const updatedMatch = await Match.findOneAndUpdate(
                    { matchId: { $in: [matchId, altId] } },
                    {
                        $set: {
                            matchId: matchId,
                            oddsApiEventId: apiMatch.fixtureId || apiMatch.id || matchId,
                            teamA: p1Name,
                            teamB: p2Name,
                            league: apiMatch.tournament?.tournamentName || dbMatch?.league || 'Cricket',
                            startTime: resolvedStartTime,
                            status: 'completed',
                            winner: winningTeam,
                            completedAt,
                            score: {
                                teamA_runs: `${p1Score}`,
                                teamB_runs: `${p2Score}`,
                                overs: "Final",
                                lastUpdated: new Date()
                            },
                            marketStatus: 'CLOSED',
                            bookmakerMarketStatus: 'CLOSED',
                            backOddsA: null,
                            layOddsA: null,
                            backOddsB: null,
                            layOddsB: null,
                            bookmakerBackA: null,
                            bookmakerLayA: null,
                            bookmakerBackB: null,
                            bookmakerLayB: null,
                            lastUpdated: new Date()
                        }
                    },
                    { upsert: true, new: true }
                );

                const resultCacheService = require('./resultCacheService');
                await resultCacheService.publishCompletedMatchResult(updatedMatch, io, { broadcastCatalog: false }).catch(() => { });

                // Trigger Bet Settlement for this match across all parent hierarchies
                await settleMatch(matchId, winningTeam, io);
            }
        }

        // Notify UI with active-only catalog (excludes completed matches)
        if (io) {
            await broadcastActiveCatalog(io);
        }

    } catch (error) {
        console.error('[ResultSettlement] CRITICAL ERROR:', error.message);
    }
};

module.exports = { processMatchResults, verifyMatchCompletionWithRoanuz, verifyTestMatchCompletionWithRoanuz };
