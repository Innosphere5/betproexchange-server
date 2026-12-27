const Match = require("../models/Match");
const MarketOdds = require("../models/MarketOdds");
const OddsMarket = require("../models/OddsMarket");
const supabaseService = require("./supabaseService");
const { getData } = require("./apiManager");
const {
  shouldIncludeFixture,
  getMatchScheduleWindow,
  isTestMatchFormat,
  selectDisplayableFixtures,
  getCricketPriority,
  getMatchFormat,
  isInternationalFixture,
  isTopFranchiseLeague,
  isTargetBPExchFixture,
  isVirtualOrSimulated,
  normalizeText,
} = require("./fixtureFilter");
const {
  selectAccurateMatchOddsMarket,
  extractRunnerDepthFromQuote,
} = require("./oddspapiCricketCatalog");

/**
 * Extracts Match Odds (h2h / winner) from oddspapi odds response.
 * Prefers Betfair Exchange quotes with full back/lay market depth.
 */
function extractMatchOdds(oddsResponse, fixtureHint = null) {
  if (!oddsResponse || !oddsResponse.odds) return null;

  const bookmakers = oddsResponse.odds;
  const preferredBookies = ["betfair-ex", "betfair_ex", "pinnacle"];

  let targetQuotes = null;
  let usedBookie = null;

  for (const b of preferredBookies) {
    if (bookmakers[b] && Object.keys(bookmakers[b]).length > 0) {
      targetQuotes = bookmakers[b];
      usedBookie = b;
      break;
    }
  }

  if (!targetQuotes) {
    const keys = Object.keys(bookmakers);
    if (keys.length > 0) {
      targetQuotes = bookmakers[keys[0]];
      usedBookie = keys[0];
    }
  }

  if (!targetQuotes) return null;

  const isExchange = usedBookie.includes("ex");
  const quotesList = Object.values(targetQuotes).filter(
    (q) => q && q.active !== false,
  );

  // Group by marketId
  const byMarket = {};
  for (const q of quotesList) {
    const mId = q.marketId ?? "default";
    if (!byMarket[mId]) byMarket[mId] = [];
    byMarket[mId].push(q);
  }

  const isTest = isTestMatchFormat(fixtureHint || oddsResponse);

  // Select accurate Match Odds market:
  // - Non-Test (T10/T20/ODI): prioritize market 271 (Winner) over 273 (1X2)
  // - Test: prioritize market 273 (1X2 incl. Draw)
  let winnerMarket = selectAccurateMatchOddsMarket(byMarket, isTest);

  if (!winnerMarket || winnerMarket.length < 2) return null;

  let homeQ = null;
  let awayQ = null;
  let drawQ = null;

  if (winnerMarket.length === 3) {
    drawQ = winnerMarket.find(q => {
      const name = String(q.outcomeName || q.name || q.label || '').trim().toLowerCase();
      return q.outcomeId === 274 || name === 'x' || name === 'the draw' || name === 'draw' || name === 'tie';
    });

    const nonDraw = winnerMarket.filter(q => q !== drawQ);
    nonDraw.sort((a, b) => (Number(a.outcomeId) || 0) - (Number(b.outcomeId) || 0));
    homeQ = nonDraw[0];
    awayQ = nonDraw[1];
  } else {
    winnerMarket.sort(
      (a, b) => (Number(a.outcomeId) || 0) - (Number(b.outcomeId) || 0),
    );
    homeQ = winnerMarket[0];
    awayQ = winnerMarket[1];
  }

  if (!homeQ || !awayQ) return null;

  const homeDepth = extractRunnerDepthFromQuote(homeQ, isExchange, isExchange ? "0" : "500");
  const awayDepth = extractRunnerDepthFromQuote(awayQ, isExchange, isExchange ? "0" : "500");
  const drawDepth = drawQ ? extractRunnerDepthFromQuote(drawQ, isExchange, isExchange ? "0" : "500") : null;

  const backOddsA = homeDepth.back || null;
  const layOddsA = homeDepth.lay || null;
  const depthBackA = homeDepth.backVol;
  const depthLayA = homeDepth.layVol;

  const backOddsB = awayDepth.back || null;
  const layOddsB = awayDepth.lay || null;
  const depthBackB = awayDepth.backVol;
  const depthLayB = awayDepth.layVol;

  let backOddsDraw = drawDepth ? (drawDepth.back || null) : null;
  let layOddsDraw = drawDepth ? (drawDepth.lay || null) : null;
  let depthBackDraw = drawDepth ? drawDepth.backVol : "0";
  let depthLayDraw = drawDepth ? drawDepth.layVol : "0";

  if (!isTest) {
    // Only Test / First-Class matches display The Draw; T10 / T20 / ODI use Tied Match in footer
    backOddsDraw = null;
    layOddsDraw = null;
    depthBackDraw = "0";
    depthLayDraw = "0";
  } else if ((!backOddsDraw || backOddsDraw === 0) && backOddsA > 1 && backOddsB > 1) {
    const probA = 1 / backOddsA;
    const probB = 1 / backOddsB;
    const probDraw = Math.max(0.01, 1.02 - (probA + probB));
    backOddsDraw = Number((1 / probDraw).toFixed(2));
    layOddsDraw = Number((backOddsDraw + 0.02).toFixed(2));
    depthBackDraw = "100";
    depthLayDraw = "100";
  }

  return {
    bookmaker: usedBookie,
    backOddsA,
    layOddsA,
    depthBackA,
    depthLayA,
    backOddsB,
    layOddsB,
    depthBackB,
    depthLayB,
    backOddsDraw,
    layOddsDraw,
    depthBackDraw,
    depthLayDraw,
    matchOddsDepth: {
      teamABack: homeDepth.backOdds,
      teamALay: homeDepth.layOdds,
      teamBBack: awayDepth.backOdds,
      teamBLay: awayDepth.layOdds,
      drawBack: isTest ? (drawDepth?.backOdds || (backOddsDraw ? [{ price: backOddsDraw, volume: depthBackDraw }] : [])) : [],
      drawLay: isTest ? (drawDepth?.layOdds || (layOddsDraw ? [{ price: layOddsDraw, volume: depthLayDraw }] : [])) : [],
    },
    isTestMatch: isTest,
  };
}

/**
 * 1-Day Completed Matches Cleanup Algorithm:
 * Purges completed/resulted matches older than 24 hours from MongoDB, MarketOdds,
 * OddsMarket, Redis caches, and Supabase `match_results`.
 */
async function cleanupCompletedMatches() {
  try {
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const thirtySixHoursAgo = new Date(Date.now() - 36 * 60 * 60 * 1000);

    // Always sweep Supabase 24h archive in parallel
    await supabaseService.purgeExpiredMatchResults().catch(() => {});

    const staleQuery = {
      $and: [
        { status: { $ne: 'live' } },
        {
          $or: [
            { status: 'completed' },
            { status: 'resulted' },
            { winner: { $ne: null } },
            { isCompleted: true },
            { 'score.statusText': { $regex: /finished|completed|result/i } }
          ]
        },
        {
          $or: [
            { completedAt: { $ne: null, $lt: oneDayAgo } },
            {
              $and: [
                { $or: [{ completedAt: null }, { completedAt: { $exists: false } }] },
                {
                  $or: [
                    { lastUpdated: { $lt: oneDayAgo } },
                    { startTime: { $lt: thirtySixHoursAgo } }
                  ]
                }
              ]
            }
          ]
        }
      ]
    };

    const staleMatches = await Match.find(staleQuery).select('matchId').lean();
    if (staleMatches.length === 0) return { deletedCount: 0 };

    const staleIds = staleMatches.map(m => m.matchId).filter(Boolean);

    const deleteRes = await Match.deleteMany({ matchId: { $in: staleIds } });
    await MarketOdds.deleteMany({ matchId: { $in: staleIds } }).catch(() => {});
    await OddsMarket.deleteMany({ dbMatchId: { $in: staleIds } }).catch(() => {});

    try {
      const resultCacheService = require('./resultCacheService');
      await resultCacheService.evictMatchIds(staleIds);
    } catch (rErr) {}

    console.log(`[MatchService] 🧹 1-Day Cleanup: Permanently deleted ${deleteRes.deletedCount} old completed match(es) from DB.`);
    return deleteRes;
  } catch (err) {
    console.error('[MatchService] ❌ Error in cleanupCompletedMatches:', err.message);
    return { deletedCount: 0 };
  }
}

function normalizeMatchPairKey(teamA, teamB) {
  const clean = (s) => normalizeText(s)
    .replace(/\b(women|w|men|team|cricket|national|xi)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return [clean(teamA), clean(teamB)].sort().join("::");
}

function mapSportmonksFixtureToCanonical(smFix) {
  if (!smFix || !smFix.id || !smFix.localteam?.name || !smFix.visitorteam?.name) return null;
  let parseSportmonksFixture = null;
  try {
    ({ parseSportmonksFixture } = require("./sportmonksScoreService"));
  } catch (_) {}
  const parsed = parseSportmonksFixture ? parseSportmonksFixture(smFix, null) : null;

  const startSec = smFix.starting_at ? Math.floor(new Date(smFix.starting_at).getTime() / 1000) : Math.floor(Date.now() / 1000);
  const rawStatus = String(smFix.status || "").trim();
  const isNotStarted = /^(ns|not started|tba|tbd)$/i.test(rawStatus);
  const isFutureScheduled = startSec * 1000 > Date.now() + 60 * 60 * 1000;
  const isCompleted = parsed
    ? parsed.status === "completed"
    : /^(finished|completed|aban\.|abandoned|cancelled|no result)$/i.test(rawStatus);
  const isLive = !isCompleted && !isNotStarted && !isFutureScheduled && (
    parsed?.status === "live" ||
    Boolean(smFix.live) ||
    /^(1st innings|2nd innings|3rd innings|4th innings|innings break|tea|lunch|stumps|int\.|live|delayed)$/i.test(rawStatus)
  );

  return {
    fixtureId: String(smFix.id),
    sportmonksFixtureId: Number(smFix.id),
    sport: { sportName: "Cricket" },
    tournament: { tournamentName: smFix.league?.name || "Cricket" },
    participants: {
      participant1Name: smFix.localteam.name,
      participant2Name: smFix.visitorteam.name,
    },
    startTime: startSec,
    status: {
      live: isLive,
      statusName: isCompleted ? "Finished" : (isLive ? "InPlay" : "Pre-Game"),
    },
    hasSportmonksLiveScore: Boolean(isLive && parsed),
    sportmonksScore: (isLive && parsed) ? parsed : null,
    isSportmonksFallback: true,
  };
}

/**
 * Fetch cricket fixtures & live scores from Sportmonks API as automatic fallback
 * whenever OddsPapi fails, returns empty, or omits active BPExch fixtures.
 */
async function fetchSportmonksFallbackFixtures(windowStartDate, windowEndDate) {
  try {
    if (process.env.SPORTMONKS_ENABLED !== "true" || String(process.env.SCORE_PROVIDER_MODE || "roanuz").toLowerCase().trim() === "roanuz") {
      return [];
    }
    const poolClient = require("./sportmonksPoolClient");
    if (!poolClient?.slots?.length) return [];

    const fromStr = (windowStartDate || new Date(Date.now() - 86400000)).toISOString().slice(0, 10);
    const toStr = (windowEndDate || new Date(Date.now() + 14 * 86400000)).toISOString().slice(0, 10);

    const [liveRes, rangeRes] = await Promise.allSettled([
      poolClient.getLiveScores(),
      poolClient.getFixturesByDateRange(fromStr, toStr),
    ]);

    const rawById = new Map();
    if (liveRes.status === "fulfilled" && Array.isArray(liveRes.value)) {
      for (const f of liveRes.value) if (f?.id) rawById.set(f.id, f);
    }
    if (rangeRes.status === "fulfilled" && Array.isArray(rangeRes.value)) {
      for (const f of rangeRes.value) if (f?.id && !rawById.has(f.id)) rawById.set(f.id, f);
    }

    const mapped = [];
    const now = new Date();
    for (const raw of rawById.values()) {
      const canonical = mapSportmonksFixtureToCanonical(raw);
      if (canonical && shouldIncludeFixture(canonical, now)) {
        mapped.push(canonical);
      }
    }
    return mapped;
  } catch (err) {
    console.warn("[MatchService] Sportmonks fixture fallback notice:", err.message);
    return [];
  }
}

/**
 * fetchUpcomingMatches
 *
 * Fetches real cricket fixtures from oddspapi REST API with Sportmonks API fallback
 * across yesterday + upcoming 14-day BPExch window (plus actively live events).
 */
const fetchUpcomingMatches = async (io) => {
  try {
    console.log("[MatchService] Syncing cricket fixtures (Oddspapi + Sportmonks fallback)...");

    // Run 1-day completed matches cleanup algorithm + stale live status cleanup
    await cleanupCompletedMatches();
    try {
      const { updateMatchStatuses } = require("./statusService");
      await updateMatchStatuses(io);
    } catch (_) {}

    // 1. Prune SRL/virtuals and any non-live, non-completed upcoming matches outside [yesterday .. +14d]
    const now = new Date();
    const { windowStartMs, windowEndMs, windowStartDate, windowEndDate } = getMatchScheduleWindow(now);

    await Match.deleteMany({
      $or: [
        { teamA: /srl/i },
        { teamB: /srl/i },
        { league: /srl/i },
        { sportKey: /srl/i },
      ],
    });

    const prunedWindowCount = await Match.deleteMany({
      status: 'upcoming',
      $or: [
        { startTime: { $lt: windowStartDate } },
        { startTime: { $gt: windowEndDate } },
      ],
    });

    if (prunedWindowCount.deletedCount > 0) {
      console.log(
        `[MatchService] 🗑️ Window Reset: Cleaned ${prunedWindowCount.deletedCount} out-of-window match(es).`,
      );
    }

    // 2. Fetch fixtures from OddsPapi AND Sportmonks fallback in parallel
    const windowStartTs = Math.floor(windowStartMs / 1000);
    const windowEndTs = Math.floor(windowEndMs / 1000);

    const [upcomingFixtures, liveFixtures, smFallbackFixtures] = await Promise.all([
      getData("fixtures", {
        params: {
          startTimeFrom: windowStartTs,
          startTimeTo: windowEndTs,
        },
      }).catch(() => []),
      getData("fixtures/live").catch(() => []),
      fetchSportmonksFallbackFixtures(windowStartDate, windowEndDate).catch(() => []),
    ]);

    // Index Sportmonks fixtures by normalized teams for cross-linking + live recovery
    const smByPair = new Map();
    for (const sm of smFallbackFixtures) {
      const key = normalizeMatchPairKey(sm.participants.participant1Name, sm.participants.participant2Name);
      if (!smByPair.has(key)) smByPair.set(key, []);
      smByPair.get(key).push(sm);
    }

    // Merge and deduplicate raw OddsPapi fixture objects by fixture ID
    const fixtureMap = new Map();
    for (const f of [...(liveFixtures || []), ...(upcomingFixtures || [])]) {
      const fId = f?.fixtureId || f?.id;
      if (fId && !fixtureMap.has(fId)) {
        fixtureMap.set(fId, f);
      }
    }

    // Cross-link OddsPapi matches with Sportmonks IDs & recover premature OddsPapi 'Finished' during innings breaks
    const linkedSmIds = new Set();
    for (const f of fixtureMap.values()) {
      const p1 = f.participants?.participant1Name || f.home_team || "";
      const p2 = f.participants?.participant2Name || f.away_team || "";
      const pairKey = normalizeMatchPairKey(p1, p2);
      const startMs = (f.startTime || 0) * 1000;
      const smMatches = smByPair.get(pairKey) || [];
      const isTest = isTestMatchFormat(f);
      const maxDiffMs = isTest ? 6 * 24 * 3600 * 1000 : 36 * 3600 * 1000;

      const matchedSm = smMatches
        .filter((sm) => !linkedSmIds.has(sm.sportmonksFixtureId))
        .map((sm) => ({ sm, diff: Math.abs((sm.startTime * 1000) - startMs) }))
        .filter((x) => x.diff <= maxDiffMs)
        .sort((a, b) => a.diff - b.diff)[0]?.sm;
      if (matchedSm) {
        f.sportmonksFixtureId = matchedSm.sportmonksFixtureId;
        f.sportmonksScore = matchedSm.sportmonksScore || null;
        linkedSmIds.add(matchedSm.sportmonksFixtureId);
        if (matchedSm.status?.live && !f.status?.live) {
          f.status = { live: true, statusName: "InPlay" };
          f.hasSportmonksLiveScore = true;
        }
      }

      // Guard: OddsPapi frequently flags live matches 'Finished' during T20/ODI innings breaks.
      // Never drop/complete a match inside its max live window unless Roanuz confirms completion!
      const sName = String(f.status?.statusName || "").toLowerCase();
      if (!f.status?.live && (sName === "finished" || sName === "ended") && isTargetBPExchFixture(f) && startMs > 0) {
        const hoursSinceStart = (Date.now() - startMs) / 3600000;
        const maxLiveHours = isTest ? 115 : (getMatchFormat(f) === "ODI" ? 10 : 5);
        if (hoursSinceStart >= 0 && hoursSinceStart <= maxLiveHours) {
          let confirmedLive = false;
          try {
            const { verifyMatchCompletionWithRoanuz } = require("./resultSettlementService");
            const rzCheck = await verifyMatchCompletionWithRoanuz(null, f);
            if (rzCheck.known && !rzCheck.confirmedCompleted) {
              confirmedLive = true;
              console.log(`[MatchService] 🔄 Kept active match LIVE via Roanuz (${rzCheck.rzStatus}/${rzCheck.rzPlayStatus}) despite OddsPapi Finished: ${p1} v ${p2}`);
            }
          } catch (_) {}
          if (!confirmedLive) {
            try {
              const fId = f.fixtureId || f.id;
              const oddsResp = await getData("fixtures/odds", { params: { fixtureId: fId, bookmakers: "betfair-ex,pinnacle" } });
              f._preFetchedOddsResponse = oddsResp;
              const parsedCheck = oddsResp ? extractMatchOdds(oddsResp, f) : null;
              if (parsedCheck && parsedCheck.bookmaker?.includes("ex") && parsedCheck.backOddsA > 1.02 && parsedCheck.backOddsB > 1.02) {
                confirmedLive = true;
                f.hasActiveExchangeMarkets = true;
                console.log(`[MatchService] 🔄 Recovered active Innings-Break match from premature OddsPapi Finished flag: ${p1} v ${p2}`);
              }
            } catch (_) {}
          }
          if (confirmedLive) {
            f.status = { live: true, statusName: "InPlay" };
          }
        }
      }
    }

    // Append Sportmonks fixtures not covered by OddsPapi (covers OddsPapi 429, outage, or omissions)
    let smAddedCount = 0;
    for (const sm of smFallbackFixtures) {
      if (!linkedSmIds.has(sm.sportmonksFixtureId) && !fixtureMap.has(sm.fixtureId)) {
        fixtureMap.set(sm.fixtureId, sm);
        smAddedCount++;
      }
    }

    const response = Array.from(fixtureMap.values());

    if (!response || response.length === 0) {
      console.warn("[MatchService] No fixtures returned from Oddspapi or Sportmonks.");
      return;
    }

    console.log(
      `[MatchService] Total fixtures (Oddspapi + ${smAddedCount} Sportmonks fallback): ${response.length}`,
    );

    // 3. Filter valid cricket fixtures and prioritize international
    const validCandidates = response.filter((f) => shouldIncludeFixture(f, now));

    // Sort: Priority DESC (International Tier 1 > Tier 2 > Tier 3), then startTime ASC
    validCandidates.sort((a, b) => {
      const prioA = getCricketPriority(a);
      const prioB = getCricketPriority(b);
      if (prioB !== prioA) return prioB - prioA;
      return (a.startTime || 0) - (b.startTime || 0);
    });

    console.log(
      `[MatchService] Filtered candidates: ${validCandidates.length}. Processing matches...`,
    );

    // 4. Fetch odds for candidates (checking international & top T20 franchises like BBL/WBBL/ILT20)
    const fixturePool = [];
    const maxFixturesToProcess = 200;

    for (const fixture of validCandidates) {
      const fixtureId = fixture.fixtureId || fixture.id;
      if (!fixtureId) continue;

      const isInternational = isInternationalFixture(fixture);
      const isMajorFranchise = typeof isTopFranchiseLeague === "function" && isTopFranchiseLeague(fixture);
      const isLive = Boolean(fixture.status?.live || fixture.status === "live");
      const startMs = (fixture.startTime || 0) * 1000;
      const isWithin72Hours = startMs <= Date.now() + 72 * 3600 * 1000;

      let oddsResponse = fixture._preFetchedOddsResponse || null;
      let parsedOdds = oddsResponse ? extractMatchOdds(oddsResponse, fixture) : null;

      // Only call OddsPapi odds endpoint for non-Sportmonks-only fixtures that are live or within 72h
      if (!parsedOdds && !fixture.isSportmonksFallback && (isLive || isWithin72Hours || fixture.hasOdds)) {
        try {
          oddsResponse = await getData("fixtures/odds", {
            params: { fixtureId, bookmakers: "betfair-ex,pinnacle" },
          });

          if (oddsResponse) {
            parsedOdds = extractMatchOdds(oddsResponse, fixture);
          }
        } catch (err) {
          console.warn(`[MatchService] Could not fetch odds for fixture ${fixtureId}:`, err.message);
        }
      }

      const hasOdds = Boolean(parsedOdds && (parsedOdds.backOddsA !== null || parsedOdds.backOddsB !== null));

      // For Tier 1/2 international matches and top franchise leagues (BBL/WBBL/ILT20/IPL/etc.), include even if odds are pending
      // For other domestic matches, only include if they have active exchange odds or Sportmonks live coverage
      if (!isInternational && !isMajorFranchise && !hasOdds && !fixture.hasSportmonksLiveScore) {
        continue;
      }

      fixturePool.push({
        ...fixture,
        oddsData: parsedOdds,
        hasOdds: hasOdds,
      });

      if (fixturePool.length >= maxFixturesToProcess) break;
    }

    // 5. Map fixtures to Match model format
    const topMatches = fixturePool.map((f) => {
      const odds = f.oddsData;
      const isTest = isTestMatchFormat(f);
      return {
        matchId: f.fixtureId || f.id,
        sportmonksFixtureId: f.sportmonksFixtureId || null,
        tournamentId: f.tournament?.tournamentId || null,
        teamA: f.participants?.participant1Name || f.home_team || "Team 1",
        teamB: f.participants?.participant2Name || f.away_team || "Team 2",
        league: f.tournament?.tournamentName || f.league || "Cricket",
        startTime: new Date((f.startTime || f.commence_time || 0) * 1000),
        status: f.status?.live
          ? "live"
          : f.status?.statusName === "Finished"
            ? "completed"
            : "upcoming",
        sportKey: isInternationalFixture(f)
          ? "cricket_international"
          : "cricket_domestic",
        ...(f.sportmonksScore ? { sportmonksScore: f.sportmonksScore } : {}),
        backOddsA: odds ? odds.backOddsA : null,
        layOddsA: odds ? odds.layOddsA : null,
        depthBackA: odds ? odds.depthBackA : "0",
        depthLayA: odds ? odds.depthLayA : "0",
        backOddsB: odds ? odds.backOddsB : null,
        layOddsB: odds ? odds.layOddsB : null,
        depthBackB: odds ? odds.depthBackB : "0",
        depthLayB: odds ? odds.depthLayB : "0",
        backOddsDraw: isTest && odds ? odds.backOddsDraw : null,
        layOddsDraw: isTest && odds ? odds.layOddsDraw : null,
        depthBackDraw: isTest && odds ? odds.depthBackDraw : "0",
        depthLayDraw: isTest && odds ? odds.depthLayDraw : "0",
        isTestMatch: isTest,
        marketStatus: "OPEN",
        lastUpdated: new Date(),
      };
    });

    const activeIds = topMatches.map((m) => m.matchId);

    // 6. Upsert matches and MarketOdds into DB
    for (const m of topMatches) {
      const { sportmonksScore, ...dbDocFields } = m;
      const existingMatch = await Match.findOne({ matchId: m.matchId }).lean();
      const existingHasOdds = existingMatch && existingMatch.backOddsA != null;
      const syncHasNoOdds = m.backOddsA == null;
      // CRITICAL: Never let a fixture-sync poll downgrade an actively live/innings-break match
      // in MongoDB to 'completed'. Authoritative completion is handled solely by roanuzScoreService /
      // statusService / resultSettlementService once the match truly finishes.
      if (existingMatch?.status === 'live' && dbDocFields.status === 'completed') {
        console.warn(`[MatchService] 🛡️ Blocked fixture-sync downgrade of live match ${m.teamA} v ${m.teamB} (${m.matchId}) to completed.`);
        dbDocFields.status = 'live';
        dbDocFields.marketStatus = existingMatch.marketStatus === 'CLOSED' ? 'OPEN' : (existingMatch.marketStatus || 'OPEN');
      }
      const recoveringToLive = dbDocFields.status === 'live' && (existingMatch?.status === 'completed' || existingMatch?.score?.overs === 'Final');
      if (recoveringToLive) {
        dbDocFields.winner = null;
        dbDocFields.completedAt = null;
        dbDocFields.marketStatus = 'OPEN';
      }

      if (syncHasNoOdds && existingHasOdds) {
        const patch = {
          teamA: dbDocFields.teamA,
          teamB: dbDocFields.teamB,
          league: dbDocFields.league,
          startTime: dbDocFields.startTime,
          status: dbDocFields.status,
          sportKey: dbDocFields.sportKey,
          isTestMatch: Boolean(dbDocFields.isTestMatch),
          lastUpdated: dbDocFields.lastUpdated,
        };
        if (recoveringToLive) {
          patch.winner = null;
          patch.completedAt = null;
          patch.marketStatus = 'OPEN';
          patch['score.overs'] = '0.0';
          patch['score.statusText'] = '';
        }
        if (dbDocFields.sportmonksFixtureId && !existingMatch?.sportmonksFixtureId) {
          patch.sportmonksFixtureId = dbDocFields.sportmonksFixtureId;
        }
        if (sportmonksScore) {
          patch.score = { ...(existingMatch?.score || {}), ...sportmonksScore, lastUpdated: new Date() };
        }
        if (!dbDocFields.isTestMatch) {
          patch.backOddsDraw = null;
          patch.layOddsDraw = null;
          patch.depthBackDraw = "0";
          patch.depthLayDraw = "0";
          patch.bookmakerBackDraw = null;
          patch.bookmakerLayDraw = null;
        }
        await Match.findOneAndUpdate(
          { matchId: m.matchId },
          { $set: patch },
        );
      } else {
        const upsertSet = {
          ...dbDocFields,
          ...(sportmonksScore ? { score: { ...sportmonksScore, lastUpdated: new Date() } } : {}),
        };
        if (recoveringToLive && !sportmonksScore) {
          upsertSet['score.overs'] = '0.0';
          upsertSet['score.statusText'] = '';
          upsertSet['score.lastUpdated'] = new Date();
        }
        await Match.findOneAndUpdate(
          { matchId: m.matchId },
          {
            $set: upsertSet,
            $setOnInsert: sportmonksScore ? {} : {
              score: {
                teamA_runs: "0/0",
                teamB_runs: "0/0",
                overs: "0.0",
                lastUpdated: new Date(),
              },
            },
          },
          { upsert: true, returnDocument: "after" },
        );
      }

      if (m.backOddsA !== null) {
        await MarketOdds.findOneAndUpdate(
          { matchId: m.matchId },
          {
            $set: {
              dbMatchId: m.matchId,
              teamA: m.teamA,
              teamB: m.teamB,
              teamABack: m.backOddsA,
              teamALay: m.layOddsA,
              teamBBack: m.backOddsB,
              teamBLay: m.layOddsB,
              marketStatus: "OPEN",
              isLive: m.status === "live",
              updatedAt: new Date(),
            },
          },
          { upsert: true },
        );
      }
    }

    // 7. Prune inactive/unimportant matches outside the today..tomorrow schedule window (preserve completed matches for 24h TTL)
    const staleLiveTime = new Date(Date.now() - 12 * 60 * 60 * 1000);
    const staleTestLiveTime = new Date(Date.now() - 120 * 60 * 60 * 1000);
    const staleTestScoreTime = new Date(Date.now() - 28 * 60 * 60 * 1000);
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const deleteResult = await Match.deleteMany({
      matchId: { $nin: activeIds },
      $or: [
        { status: "upcoming" },
        { status: "completed", completedAt: { $lt: oneDayAgo } },
        { status: "completed", completedAt: null, lastUpdated: { $lt: oneDayAgo } },
        { status: "live", isTestMatch: { $ne: true }, format: { $ne: "TEST" }, startTime: { $lt: staleLiveTime } },
        { status: "live", $or: [{ isTestMatch: true }, { format: "TEST" }], startTime: { $lt: staleTestLiveTime } },
        { status: "live", $or: [{ isTestMatch: true }, { format: "TEST" }], "score.lastUpdated": { $lt: staleTestScoreTime } },
      ],
    });

    if (deleteResult.deletedCount > 0) {
      console.log(
        `[MatchService] 🗑️ Pruned ${deleteResult.deletedCount} old or out-of-window matches.`,
      );
    }

    console.log(
      `[MatchService] ✅ Sync complete. Total synced matches: ${activeIds.length}`,
    );

    // Invalidate Redis match catalog cache & broadcast strictly active matches
    try {
      const { broadcastActiveCatalog } = require('./matchCatalogService');
      await broadcastActiveCatalog(io);
    } catch (rErr) {}
  } catch (error) {
    console.error("[MatchService] Error during sync:", error.message);
  }
};

module.exports = {
  fetchUpcomingMatches,
  extractMatchOdds,
  cleanupCompletedMatches,
  fetchSportmonksFallbackFixtures,
  mapSportmonksFixtureToCanonical,
};

