const test = require('node:test');
const assert = require('node:assert/strict');
const { ResultCacheService, buildCanonicalResult, isResultExpired, ONE_DAY_MS } = require('../services/resultCacheService');
const { ScoreProviderManager } = require('../services/scoreProviderManager');
const roanuzClient = require('../services/roanuzClient');

test('ScoreProviderManager fails over immediately on Roanuz 400 (A-400-2 Invalid Project Key)', async () => {
  const smCache = new Map([['m_nz', { matchId: 'm_nz', teamA_runs: '356 & 105/3', status: 'live', lastUpdated: new Date() }]]);
  let smSynced = 0;

  const mockRzClient = { authBackoffUntil: 0, lastErrorStatus: 400, lastErrorCode: 'A-400-2', lastErrorMessage: 'Invalid Project Key provided' };
  const mockRzService = {
    memoryCache: new Map(),
    lastSyncOk: false,
    lastSyncError: 'Invalid Project Key provided',
    lastSyncErrorStatus: 400,
    async syncLiveScores() {
      this.lastSyncOk = false;
      this.lastSyncErrorStatus = 400;
      this.lastSyncError = 'Invalid Project Key provided';
      mockRzClient.authBackoffUntil = Date.now() + 300000;
      return 0;
    },
    async getLiveScore() { return null; },
    async getLiveScoreForMatch() { return null; },
  };
  const mockSmService = {
    memoryCache: smCache,
    async syncLiveScores() { smSynced += 1; return 1; },
    async getLiveScore(id) { return smCache.get(id) || null; },
    async getLiveScoreForMatch(m) { return smCache.get(m.matchId) || null; },
  };

  assert.ok(!/['"\s]/.test(roanuzClient.projectKey), 'Roanuz projectKey must be sanitized without quotes/spaces');

  const prevMode = process.env.SCORE_PROVIDER_MODE;
  process.env.SCORE_PROVIDER_MODE = 'auto';
  try {
    const mgr = new ScoreProviderManager({
      roanuz: mockRzService,
      roanuzClient: mockRzClient,
      sportmonks: mockSmService,
      poolClient: { slots: [{ label: 'Key-1' }] },
      MatchModel: { db: { readyState: 0 } },
    });

    const count = await mgr.syncOnce(null);
    assert.equal(count, 1);
    assert.equal(mgr.activeProvider, 'sportmonks');
    assert.equal(mgr.failoverCount, 1);
    assert.equal(smSynced, 1, 'Sportmonks must run immediately in same tick when Roanuz auth returns 400 A-400-2');
  } finally {
    if (prevMode === undefined) delete process.env.SCORE_PROVIDER_MODE;
    else process.env.SCORE_PROVIDER_MODE = prevMode;
  }
});

test('ResultCacheService: write-through caches completed result with 24h TTL and expires strictly after 1 day', async () => {
  const store = new Map();
  const mockRedis = {
    async set(k, v, ttlMs) { store.set(k, { v, exp: Date.now() + ttlMs, ttlMs }); },
    async get(k) {
      const e = store.get(k);
      if (!e || Date.now() >= e.exp) { store.delete(k); return null; }
      return e.v;
    },
    async del(k) { store.delete(k); },
    async setScore(id, v, ttlMs) { store.set(`bpx:score:${id}`, { v, exp: Date.now() + ttlMs, ttlMs }); },
    async invalidateMatchCatalogs() { store.delete('bpx:matches:live'); store.delete('bpx:matches:all'); },
  };

  const archived = [];
  const mockSupabase = {
    async archiveCompletedMatchResult(doc) { archived.push(doc); return { ok: true }; },
    async getActiveMatchResults() { return []; },
    async getMatchResultById() { return null; },
  };

  const events = [];
  const mockIo = { emit: (name, payload) => events.push({ name, payload }) };

  const svc = new ResultCacheService({
    redis: mockRedis,
    supabase: mockSupabase,
    MatchModel: { db: { readyState: 0 } },
  });

  // Pre-seed stale live cache entry to verify write-through overwrites it cleanly
  await mockRedis.set('bpx:match:id2703194973528276', { matchId: 'id2703194973528276', status: 'live' }, 60000);
  await mockRedis.set('bpx:matches:live', [{ matchId: 'id2703194973528276', status: 'live' }], 60000);

  const completedAt = new Date();
  const published = await svc.publishCompletedMatchResult({
    matchId: 'id2703194973528276',
    teamA: 'New Zealand',
    teamB: 'India',
    league: 'Test Series',
    winner: 'New Zealand',
    completedAt,
    score: { teamA_runs: '356 & 307/4', teamB_runs: '246 & 150/10' },
  }, mockIo, { broadcastCatalog: false });

  assert.equal(published.status, 'completed');
  assert.equal(published.winner, 'New Zealand');
  assert.equal(published.score.overs, 'Final');
  assert.equal(archived.length, 1);

  // Instant <1ms read returns completed result (both single lookup & results list)
  const list = await svc.getCachedResultsList();
  assert.equal(list.length, 1);
  assert.equal(list[0].matchId, 'id2703194973528276');

  const single = await svc.getCachedResultById('2703194973528276');
  assert.equal(single.status, 'completed');
  assert.equal(single.winner, 'New Zealand');

  // Verify stale live cache keys were overwritten/invalidated and WebSockets emitted
  assert.equal((await mockRedis.get('bpx:match:id2703194973528276')).status, 'completed');
  assert.equal(await mockRedis.get('bpx:matches:live'), null);
  assert.ok(events.some(e => e.name === 'match_settled' && e.payload.winner === 'New Zealand'));
  assert.ok(events.some(e => e.name === 'match_result' && e.payload.status === 'completed'));
  assert.ok(events.some(e => e.name === 'live_score_update' && e.payload.status === 'completed'));

  // 24h expiration check: result completed 24h + 1s ago MUST be expired and auto-evicted
  const oldTime = new Date(Date.now() - ONE_DAY_MS - 1000);
  const expiredCanonical = buildCanonicalResult({
    matchId: 'id999',
    teamA: 'A',
    teamB: 'B',
    winner: 'A',
    completedAt: oldTime,
  });
  assert.equal(isResultExpired(expiredCanonical), true);

  const expiredPublish = await svc.publishCompletedMatchResult({
    matchId: 'id999',
    teamA: 'A',
    teamB: 'B',
    winner: 'A',
    completedAt: oldTime,
  });
  assert.equal(expiredPublish, null);

  // Explicit eviction clears Redis cache completely
  await svc.evictMatchIds(['id2703194973528276']);
  assert.equal(await svc.getCachedResultById('id2703194973528276'), null);
  assert.equal((await svc.getCachedResultsList()).length, 0);
});
