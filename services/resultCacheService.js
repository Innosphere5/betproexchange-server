const Match = require('../models/Match');
const redisCache = require('./upstashRedisCache');
const supabaseService = require('./supabaseService');

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const RESULTS_LIST_KEY = 'bpx:matches:results';

const cleanId = (id) => String(id || '').trim().replace(/^id/i, '');

const normalizeTeam = (name) =>
  String(name || '')
    .toLowerCase()
    .replace(/\b(women|w|team|cricket|national|men|xi)\b/g, '')
    .replace(/[^a-z0-9]/g, '');

/**
 * Normalize a completed match record into the canonical UI/cache payload with explicit 24h expiry.
 */
function buildCanonicalResult(matchDoc, now = new Date()) {
  if (!matchDoc || !matchDoc.matchId) return null;
  const rawId = String(matchDoc.matchId).trim();
  const baseId = cleanId(rawId);
  const completedAtDate = matchDoc.completedAt
    ? new Date(matchDoc.completedAt)
    : (matchDoc.lastUpdated ? new Date(matchDoc.lastUpdated) : now);
  const expiresAtDate = matchDoc.expiresAt
    ? new Date(matchDoc.expiresAt)
    : new Date(completedAtDate.getTime() + ONE_DAY_MS);

  const sc = matchDoc.score || {};
  return {
    matchId: rawId,
    teamA: matchDoc.teamA || 'Team A',
    teamB: matchDoc.teamB || 'Team B',
    league: matchDoc.league || 'Cricket',
    format: matchDoc.format || sc.format || null,
    isTestMatch: Boolean(matchDoc.isTestMatch),
    status: 'completed',
    inplay: false,
    isCompleted: true,
    winner: matchDoc.winner || 'VOID',
    startTime: matchDoc.startTime ? new Date(matchDoc.startTime).toISOString() : null,
    completedAt: completedAtDate.toISOString(),
    expiresAt: expiresAtDate.toISOString(),
    lastUpdated: new Date(matchDoc.lastUpdated || completedAtDate).toISOString(),
    marketStatus: 'CLOSED',
    bookmakerMarketStatus: 'CLOSED',
    tossMarketStatus: 'CLOSED',
    backOddsA: null,
    layOddsA: null,
    backOddsB: null,
    layOddsB: null,
    backOddsDraw: null,
    layOddsDraw: null,
    bookmakerBackA: null,
    bookmakerLayA: null,
    bookmakerBackB: null,
    bookmakerLayB: null,
    bookmakerBackDraw: null,
    bookmakerLayDraw: null,
    tossBackA: null,
    tossLayA: null,
    tossBackB: null,
    tossLayB: null,
    score: {
      ...sc,
      status: 'completed',
      overs: 'Final',
      statusText: sc.statusText && !/live|in_play|stumps|lunch|tea/i.test(sc.statusText)
        ? sc.statusText
        : (matchDoc.winner && matchDoc.winner !== 'VOID' ? `${matchDoc.winner} won` : 'Finished'),
      lastUpdated: new Date(sc.lastUpdated || completedAtDate).toISOString(),
    },
    _baseId: baseId,
  };
}

function isResultExpired(result, nowMs = Date.now()) {
  if (!result) return true;
  const expMs = result.expiresAt
    ? new Date(result.expiresAt).getTime()
    : (result.completedAt ? new Date(result.completedAt).getTime() + ONE_DAY_MS : 0);
  return !expMs || expMs <= nowMs;
}

class ResultCacheService {
  constructor(deps = {}) {
    this.redis = deps.redis || redisCache;
    this.supabase = deps.supabase || supabaseService;
    this.MatchModel = deps.MatchModel || Match;
  }

  /**
   * Close any sibling duplicate Match docs in MongoDB sharing the same teams within +-48h
   * so finished matches never stay alive under an alternate provider ID.
   */
  async _closeSiblingDocs(canonical, updateSet) {
    try {
      if (this.MatchModel?.db?.readyState !== 1) return [];
      const nA = normalizeTeam(canonical.teamA);
      const nB = normalizeTeam(canonical.teamB);
      const refStartMs = canonical.startTime ? new Date(canonical.startTime).getTime() : Date.now();
      const base = cleanId(canonical.matchId);

      const candidates = await this.MatchModel.find({
        status: { $ne: 'completed' },
      }).select('matchId teamA teamB startTime roanuzMatchKey oddsApiEventId').lean();

      const siblingIds = [];
      for (const cand of candidates) {
        const cBase = cleanId(cand.matchId);
        const sameId =
          cBase === base ||
          cleanId(cand.oddsApiEventId) === base ||
          cand.matchId === canonical.matchId;

        const cA = normalizeTeam(cand.teamA);
        const cB = normalizeTeam(cand.teamB);
        const sameTeams = Boolean(nA && nB && ((cA === nA && cB === nB) || (cA === nB && cB === nA)));
        const candStartMs = cand.startTime ? new Date(cand.startTime).getTime() : refStartMs;
        const closeInTime = Math.abs(candStartMs - refStartMs) <= 6 * ONE_DAY_MS;

        if (sameId || (sameTeams && closeInTime)) {
          siblingIds.push(cand.matchId);
        }
      }

      if (siblingIds.length > 0) {
        await this.MatchModel.updateMany(
          { matchId: { $in: siblingIds } },
          { $set: updateSet }
        );
      }
      return siblingIds;
    } catch (_) {
      return [];
    }
  }

  _updateProviderMemoryCaches(idVariants, canonical) {
    try {
      const { roanuzScoreService } = require('./roanuzScoreService');
      const { sportmonksScoreService } = require('./sportmonksScoreService');
      const completedScore = {
        ...canonical.score,
        matchId: canonical.matchId,
        teamA: canonical.teamA,
        teamB: canonical.teamB,
        league: canonical.league,
        status: 'completed',
        winner: canonical.winner,
        overs: 'Final',
      };
      for (const svc of [roanuzScoreService, sportmonksScoreService]) {
        if (!svc?.memoryCache) continue;
        for (const id of idVariants) {
          if (svc.memoryCache.has(id)) {
            svc.memoryCache.set(id, { ...svc.memoryCache.get(id), ...completedScore });
          }
        }
      }
    } catch (_) {}
  }

  /**
   * Write-through publisher invoked immediately whenever ANY service marks a match completed.
   * Ensures instant Redis/L1 + Supabase 24h availability, evicts stale live entries, and
   * broadcasts real-time completion to WebSocket clients.
   */
  async publishCompletedMatchResult(matchDoc, io = null, { broadcastCatalog = true } = {}) {
    const canonical = buildCanonicalResult(matchDoc);
    if (!canonical) return null;

    const nowMs = Date.now();
    const expMs = new Date(canonical.expiresAt).getTime();
    const ttlMs = Math.max(0, expMs - nowMs);
    if (ttlMs <= 0) {
      await this.evictMatchIds([canonical.matchId]);
      return null;
    }

    const base = cleanId(canonical.matchId);
    const idVariants = Array.from(new Set([
      canonical.matchId,
      base,
      `id${base}`,
      matchDoc.oddsApiEventId ? String(matchDoc.oddsApiEventId) : null,
      matchDoc.roanuzMatchKey ? String(matchDoc.roanuzMatchKey) : null,
      matchDoc.sportmonksFixtureId ? String(matchDoc.sportmonksFixtureId) : null,
    ].filter(Boolean)));

    // 1. Close sibling Match docs in MongoDB so duplicates cannot linger as live
    const siblingSet = {
      status: 'completed',
      inplay: false,
      isCompleted: true,
      winner: canonical.winner,
      completedAt: new Date(canonical.completedAt),
      marketStatus: 'CLOSED',
      bookmakerMarketStatus: 'CLOSED',
      tossMarketStatus: 'CLOSED',
      backOddsA: null,
      layOddsA: null,
      backOddsB: null,
      layOddsB: null,
      backOddsDraw: null,
      layOddsDraw: null,
      bookmakerBackA: null,
      bookmakerLayA: null,
      bookmakerBackB: null,
      bookmakerLayB: null,
      bookmakerBackDraw: null,
      bookmakerLayDraw: null,
      score: canonical.score,
      lastUpdated: new Date(),
    };
    const siblingIds = await this._closeSiblingDocs(canonical, siblingSet);
    const allAffectedIds = Array.from(new Set([...idVariants, ...siblingIds]));

    // 2. Write-through Redis + L1 Memory Cache (24h auto-expiry TTL)
    await Promise.all([
      ...allAffectedIds.map((id) => this.redis.set(`bpx:result:${id}`, canonical, ttlMs)),
      ...allAffectedIds.map((id) => this.redis.set(`bpx:match:${id}`, canonical, Math.min(ttlMs, 300000))),
      ...allAffectedIds.map((id) => this.redis.setScore(id, { ...canonical.score, status: 'completed', winner: canonical.winner }, Math.min(ttlMs, 60000))),
    ]);

    // Update bpx:matches:results list immediately (never wait 30s for stale list expiry)
    const existingList = await this.redis.get(RESULTS_LIST_KEY).catch(() => null);
    const mergedMap = new Map();
    if (Array.isArray(existingList)) {
      for (const item of existingList) {
        if (!item || isResultExpired(item, nowMs)) continue;
        const k = cleanId(item.matchId);
        if (k) mergedMap.set(k, item);
      }
    }
    mergedMap.set(base, canonical);
    const nextList = Array.from(mergedMap.values())
      .sort((a, b) => new Date(b.completedAt || 0) - new Date(a.completedAt || 0))
      .slice(0, 40);
    await this.redis.set(RESULTS_LIST_KEY, nextList, ONE_DAY_MS);

    // 3. Synchronize provider L1 caches & invalidate stale live catalogs
    this._updateProviderMemoryCaches(allAffectedIds, canonical);
    await this.redis.invalidateMatchCatalogs().catch(() => {});

    // 4. Mirror to Dual-Supabase 24h archive (non-blocking fail-safe)
    this.supabase.archiveCompletedMatchResult({ ...matchDoc, ...canonical }).catch(() => {});

    // 5. Real-time Socket.IO notification across all matching IDs
    if (io) {
      for (const id of allAffectedIds) {
        io.emit('match_settled', {
          matchId: id,
          teamA: canonical.teamA,
          teamB: canonical.teamB,
          league: canonical.league,
          status: 'completed',
          isCompleted: true,
          winner: canonical.winner,
          completedAt: canonical.completedAt,
          expiresAt: canonical.expiresAt,
          score: canonical.score,
        });
        io.emit('match_updated', { ...canonical, matchId: id });
        io.emit('match_result', { ...canonical, matchId: id });
        io.emit('live_score_update', {
          ...canonical.score,
          matchId: id,
          status: 'completed',
          winner: canonical.winner,
          overs: 'Final',
        });
      }
      if (broadcastCatalog) {
        const { broadcastActiveCatalog } = require('./matchCatalogService');
        broadcastActiveCatalog(io).catch(() => {});
      }
    }

    return canonical;
  }

  /**
   * Read active completed results (<24h) instantaneously from L1/Redis, falling back to
   * MongoDB + Dual-Supabase if Redis is cold, and auto-filtering any expired entries.
   */
  async getCachedResultsList({ limit = 40 } = {}) {
    const nowMs = Date.now();
    const cached = await this.redis.get(RESULTS_LIST_KEY).catch(() => null);
    if (Array.isArray(cached) && cached.length > 0) {
      const valid = cached.filter((item) => !isResultExpired(item, nowMs));
      if (valid.length !== cached.length) {
        if (valid.length > 0) {
          await this.redis.set(RESULTS_LIST_KEY, valid, ONE_DAY_MS).catch(() => {});
        } else {
          await this.redis.del(RESULTS_LIST_KEY).catch(() => {});
        }
      }
      if (valid.length > 0) {
        return valid.slice(0, limit);
      }
    }

    const oneDayAgo = new Date(nowMs - ONE_DAY_MS);
    const [mongoCompleted, supaCompleted] = await Promise.all([
      this.MatchModel?.db?.readyState === 1
        ? this.MatchModel.find({
            $and: [
              { status: { $ne: 'live' } },
              { $or: [{ status: 'completed' }, { status: 'resulted' }, { winner: { $ne: null } }] },
              {
                $or: [
                  { completedAt: { $gte: oneDayAgo } },
                  { completedAt: null, lastUpdated: { $gte: oneDayAgo } },
                ],
              },
            ],
          }).sort({ completedAt: -1, lastUpdated: -1 }).limit(limit).lean()
        : Promise.resolve([]),
      this.supabase.getActiveMatchResults({ limit }).catch(() => []),
    ]);

    const mergedMap = new Map();
    for (const raw of [...supaCompleted, ...mongoCompleted]) {
      const canonical = buildCanonicalResult(raw);
      if (!canonical || isResultExpired(canonical, nowMs)) continue;
      const key = cleanId(canonical.matchId);
      if (!key) continue;
      const prev = mergedMap.get(key);
      if (!prev || new Date(canonical.lastUpdated) >= new Date(prev.lastUpdated)) {
        mergedMap.set(key, canonical);
      }
    }

    const validList = Array.from(mergedMap.values())
      .sort((a, b) => new Date(b.completedAt) - new Date(a.completedAt))
      .slice(0, limit);

    if (validList.length > 0) {
      await this.redis.set(RESULTS_LIST_KEY, validList, ONE_DAY_MS).catch(() => {});
      await Promise.all(
        validList.map((r) => {
          const ttlMs = Math.max(0, new Date(r.expiresAt).getTime() - nowMs);
          if (ttlMs <= 0) return Promise.resolve();
          return Promise.all([
            this.redis.set(`bpx:result:${r.matchId}`, r, ttlMs),
            this.redis.set(`bpx:result:${cleanId(r.matchId)}`, r, ttlMs),
          ]);
        })
      ).catch(() => {});
    }

    return validList;
  }

  /**
   * Lookup a single non-expired (<24h) completed match result from Redis or Supabase.
   * Returns null immediately after 24h expiry.
   */
  async getCachedResultById(lookupId) {
    if (!lookupId) return null;
    const raw = String(lookupId).trim();
    const base = cleanId(raw);
    const variants = Array.from(new Set([raw, base, `id${base}`]));
    const nowMs = Date.now();

    for (const id of variants) {
      const hit = await this.redis.get(`bpx:result:${id}`).catch(() => null);
      if (hit) {
        if (!isResultExpired(hit, nowMs)) {
          return hit;
        }
        await this.redis.del(`bpx:result:${id}`).catch(() => {});
      }
    }

    const fromSupa = await this.supabase.getMatchResultById(raw).catch(() => null);
    if (fromSupa && !isResultExpired(fromSupa, nowMs)) {
      const canonical = buildCanonicalResult(fromSupa);
      const ttlMs = canonical ? Math.max(0, new Date(canonical.expiresAt).getTime() - nowMs) : 0;
      if (canonical && ttlMs > 0) {
        await Promise.all(variants.map((id) => this.redis.set(`bpx:result:${id}`, canonical, ttlMs))).catch(() => {});
        return canonical;
      }
    }

    return null;
  }

  /**
   * Evict expired (>24h) or reopened match result entries from Redis and (optionally) Supabase.
   */
  async evictMatchIds(ids = [], { purgeSupabase = false } = {}) {
    const cleanSet = new Set();
    for (const id of ids) {
      if (!id) continue;
      const raw = String(id).trim();
      const base = cleanId(raw);
      cleanSet.add(raw);
      if (base) {
        cleanSet.add(base);
        cleanSet.add(`id${base}`);
      }
    }

    for (const id of cleanSet) {
      await Promise.all([
        this.redis.del(`bpx:result:${id}`),
        this.redis.del(`bpx:match:${id}`),
        this.redis.del(`bpx:score:${id}`),
        this.redis.del(`bpx:odds:${id}`),
      ]).catch(() => {});
    }

    if (purgeSupabase && cleanSet.size > 0 && typeof this.supabase?.deleteMatchResultsByIds === 'function') {
      await this.supabase.deleteMatchResultsByIds(Array.from(cleanSet)).catch(() => {});
    }

    // Prune expired or explicitly evicted items from bpx:matches:results
    const nowMs = Date.now();
    const existingList = await this.redis.get(RESULTS_LIST_KEY).catch(() => null);
    if (Array.isArray(existingList)) {
      const baseSet = new Set(Array.from(cleanSet).map(cleanId));
      const remaining = existingList.filter((item) => {
        if (!item || isResultExpired(item, nowMs)) return false;
        return !baseSet.has(cleanId(item.matchId));
      });
      if (remaining.length > 0) {
        await this.redis.set(RESULTS_LIST_KEY, remaining, ONE_DAY_MS).catch(() => {});
      } else {
        await this.redis.del(RESULTS_LIST_KEY).catch(() => {});
      }
    }

    await this.redis.invalidateMatchCatalogs().catch(() => {});
  }
}

module.exports = new ResultCacheService();
module.exports.ResultCacheService = ResultCacheService;
module.exports.buildCanonicalResult = buildCanonicalResult;
module.exports.isResultExpired = isResultExpired;
module.exports.ONE_DAY_MS = ONE_DAY_MS;
