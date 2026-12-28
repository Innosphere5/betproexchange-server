const Match = require('../models/Match');
const redisCache = require('./upstashRedisCache');
const { shouldIncludeFixture, getCricketPriority, getMatchScheduleWindow } = require('./fixtureFilter');

/**
 * Projection excluding heavy per-market nested arrays (`fancyMarkets`, `figureMarkets`,
 * `evenOddMarkets`, `tiedMatchMarket`, `score.batsmen`) for catalog endpoints.
 * Shrinks `/api/matches` payload ~10x (from ~200 KB to ~20 KB) for instant UI load.
 */
const SLIM_CATALOG_PROJECTION = '-fancyMarkets -betfairFancyMarkets -figureMarkets -evenOddMarkets -tiedMatchMarket -matchOddsDepth -oddsData -score.batsmen';

/** Deduplicate matches by normalized matchId and teams + date, always keeping `live` and priced entries. */
function deduplicateMatches(matches) {
  const uniqueMap = new Map();
  const idToKey = new Map();

  const shouldReplace = (existing, candidate) => {
    const cHasOdds = candidate.backOddsA != null || candidate.backOddsB != null;
    const eHasOdds = existing.backOddsA != null || existing.backOddsB != null;
    const cHasScore = Boolean(candidate.roanuzMatchKey || (candidate.score?.overs && candidate.score.overs !== '0.0' && candidate.score.overs !== '0'));
    const eHasScore = Boolean(existing.roanuzMatchKey || (existing.score?.overs && existing.score.overs !== '0.0' && existing.score.overs !== '0'));

    if (candidate.status === 'live' && existing.status !== 'live') return true;
    if (candidate.status !== 'live' && existing.status === 'live') return false;
    if (cHasScore && !eHasScore) return true;
    if (!cHasScore && eHasScore) return false;
    if (cHasOdds && !eHasOdds) return true;
    if (!cHasOdds && eHasOdds) return false;
    return true;
  };

  for (const m of matches || []) {
    const mObj = m?.toObject ? m.toObject() : m;
    if (!mObj?.teamA || !mObj?.teamB) continue;
    const normId = String(mObj.matchId || '').trim().replace(/^id/i, '');
    const dateKey = mObj.startTime ? new Date(mObj.startTime).toISOString().slice(0, 10) : 'nodate';
    const teamsKey = [mObj.teamA.trim().toLowerCase(), mObj.teamB.trim().toLowerCase()].sort().join('-');
    const canonicalKey = (normId && idToKey.get(normId)) || `${teamsKey}_${dateKey}`;

    if (uniqueMap.has(canonicalKey)) {
      const existing = uniqueMap.get(canonicalKey);
      if (shouldReplace(existing, mObj)) {
        uniqueMap.set(canonicalKey, mObj);
      }
    } else {
      uniqueMap.set(canonicalKey, mObj);
    }
    if (normId) idToKey.set(normId, canonicalKey);
  }
  return Array.from(uniqueMap.values());
}

/** Merge live Roanuz in-memory scores when available so dashboard cards stay fresh. */
async function attachHotScore(match) {
  try {
    const scoreProviderManager = require('./scoreProviderManager');
    const hotScore = await scoreProviderManager.getLiveScoreForMatch(match);
    if (hotScore) {
      return {
        ...match,
        score: {
          ...(match.score || {}),
          ...hotScore,
        }
      };
    }
  } catch (_) {}
  return match;
}

/** Sort catalog with LIVE matches strictly first, then priority, then startTime ascending. */
function sortCatalogMatches(matches) {
  return [...matches].sort((a, b) => {
    const isLiveA = a.status === 'live';
    const isLiveB = b.status === 'live';
    if (isLiveA !== isLiveB) return isLiveB ? 1 : -1;

    const prioA = getCricketPriority(a);
    const prioB = getCricketPriority(b);
    if (prioB !== prioA) return prioB - prioA;

    const timeA = new Date(a.startTime || 0).getTime();
    const timeB = new Date(b.startTime || 0).getTime();
    return timeA - timeB;
  });
}

/** Fetch slim live matches, deduplicated and cached in L1/Redis. */
async function getLiveMatchesList({ bypassCache = false } = {}) {
  if (!bypassCache) {
    const cached = await redisCache.getLiveMatches();
    if (Array.isArray(cached) && cached.length > 0) {
      return cached;
    }
  }

  const liveMatches = await Match.find({
    status: 'live',
    $or: [{ winner: null }, { winner: { $exists: false } }]
  })
    .select(SLIM_CATALOG_PROJECTION)
    .sort({ startTime: -1 })
    .lean();

  const now = new Date();
  const filtered = deduplicateMatches(liveMatches)
    .filter((match) => shouldIncludeFixture(match, now));

  const enriched = await Promise.all(filtered.map(attachHotScore));
  await redisCache.setLiveMatches(enriched, 5000);
  return enriched;
}

/** Fetch slim active catalog (live + upcoming), live-sorted and cached in L1/Redis. */
async function getAllMatchesList({ bypassCache = false } = {}) {
  if (!bypassCache) {
    const cached = await redisCache.getAllMatches();
    if (Array.isArray(cached) && cached.length > 0) {
      return cached;
    }
  }

  const now = new Date();
  const { windowStartDate, windowEndDate } = getMatchScheduleWindow(now);

  const matches = await Match.find({
    status: { $in: ['live', 'upcoming'] },
    $and: [
      { $or: [{ winner: null }, { winner: { $exists: false } }] },
      { $or: [{ status: 'live' }, { startTime: { $gte: windowStartDate, $lte: windowEndDate } }] }
    ]
  })
    .select(SLIM_CATALOG_PROJECTION)
    .sort({ startTime: 1 })
    .lean();

  const { isMatchInInningsBreak } = require('./statusService');
  const deduped = sortCatalogMatches(
    deduplicateMatches(matches)
      .filter((match) => {
        if (!shouldIncludeFixture(match, now)) return false;
        if (isMatchInInningsBreak(match)) return true;
        return match.status !== 'completed' && match.status !== 'resulted' && !match.winner;
      })
  );

  for (let i = 0; i < deduped.length; i++) {
    const match = deduped[i];
    if (match.status === 'live' || isMatchInInningsBreak(match)) {
      deduped[i] = await attachHotScore(match);
    }
    const isInBreak = isMatchInInningsBreak(deduped[i]);
    const isMatchCompleted = !isInBreak && (match.status === 'completed' || match.status === 'resulted' || Boolean(match.winner));
    const isMatchLive = match.status === 'live' || (match.startTime && now >= new Date(match.startTime));
    if (!isMatchCompleted && !isMatchLive && !match.tossWinner && match.tossMarketStatus !== 'CLOSED') {
      deduped[i].tossBackA = 1.98;
      deduped[i].tossLayA = 2.02;
      deduped[i].tossBackB = 1.98;
      deduped[i].tossLayB = 2.02;
      deduped[i].tossMarketStatus = 'OPEN';
    }
  }

  await redisCache.setAllMatches(deduped, 10000);
  return deduped;
}

let warmInFlight = false;
let warmerInterval = null;
let warmCount = 0;

/** Warm L1/Redis match caches proactively so user HTTP requests never hit cold MongoDB. */
async function warmMatchCatalog({ forceAll = false } = {}) {
  if (warmInFlight) return;
  warmInFlight = true;
  try {
    warmCount++;
    await getLiveMatchesList({ bypassCache: true });
    if (forceAll || warmCount % 3 === 1) {
      await getAllMatchesList({ bypassCache: true });
    }
  } catch (err) {
    console.warn('[MatchCatalog] Warm warning:', err.message);
  } finally {
    warmInFlight = false;
  }
}

/** Invalidate match caches, fetch active-only list, and broadcast `matches_updated` to clients. */
async function broadcastActiveCatalog(io) {
  await redisCache.invalidateMatchCatalogs().catch(() => {});
  const activeMatches = await getAllMatchesList({ bypassCache: true });
  if (io) {
    io.emit('matches_updated', activeMatches);
  }
  return activeMatches;
}

/** Start background catalog cache warmer (every 3s for live, every 9s for full catalog). */
function startCatalogWarmer() {
  if (warmerInterval) return;
  warmMatchCatalog({ forceAll: true }).catch(() => {});
  warmerInterval = setInterval(() => {
    warmMatchCatalog().catch(() => {});
  }, 3000);
  if (typeof warmerInterval.unref === 'function') warmerInterval.unref();
  console.log('⚡ MatchCatalog background cache warmer active (3s live / 9s full)');
}

module.exports = {
  SLIM_CATALOG_PROJECTION,
  deduplicateMatches,
  sortCatalogMatches,
  getLiveMatchesList,
  getAllMatchesList,
  broadcastActiveCatalog,
  warmMatchCatalog,
  startCatalogWarmer,
};
