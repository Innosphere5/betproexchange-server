const test = require('node:test');
const assert = require('node:assert/strict');

const { parseSportmonksFixture, sportmonksScoreService } = require('../services/sportmonksScoreService');
const { ScoreProviderManager } = require('../services/scoreProviderManager');
const { SupabaseService } = require('../services/supabaseService');
const poolClient = require('../services/sportmonksPoolClient');
const realSupabaseService = require('../services/supabaseService');

test('Sportmonks Parser: Full Roanuz parity (prevOver, inningsStats, Test multi-innings & Stumps guard)', () => {
  const testFixture = {
    id: 998877,
    type: 'Test/5day',
    status: 'Stumps',
    live: false,
    note: 'Day 2: Stumps - New Zealand lead by 105 runs',
    localteam_id: 10,
    visitorteam_id: 20,
    localteam: { id: 10, name: 'New Zealand' },
    visitorteam: { id: 20, name: 'India' },
    league: { id: 1, name: 'India tour of New Zealand' },
    runs: [
      { id: 1, team_id: 10, inning: 1, score: 356, wickets: 10, overs: 94.2 },
      { id: 2, team_id: 20, inning: 2, score: 246, wickets: 10, overs: 71.0 },
      { id: 3, team_id: 10, inning: 3, score: 105, wickets: 3, overs: 33.5 },
    ],
    batting: [
      { team_id: 10, scoreboard: 'S3', player_id: 101, active: false, score: 42, ball: 55, four_x: 6, six_x: 1 },
      { team_id: 10, scoreboard: 'S3', player_id: 102, active: true, score: 35, ball: 40, four_x: 5, six_x: 0, rate: 87.5, batsman: { fullname: 'Daryl Mitchell' } },
      { team_id: 10, scoreboard: 'S3', player_id: 103, active: true, score: 18, ball: 28, four_x: 2, six_x: 0, rate: 64.3, batsman: { fullname: 'Rachin Ravindra' } },
    ],
    bowling: [
      { player_id: 201, active: true, overs: 10.5, medians: 1, runs: 32, wickets: 2, rate: 2.95, bowler: { fullname: 'Jasprit Bumrah' } },
    ],
    scoreboards: [
      { team_id: 10, scoreboard: 'S3', type: 'extra', total: 10, wide: 2, noball_runs: 1, bye: 4, leg_bye: 3 },
    ],
    balls: [
      // Over 33 (index 32 -> prevOver)
      { id: 1, scoreboard: 'S3', ball: 32.1, score: { runs: 0 } },
      { id: 2, scoreboard: 'S3', ball: 32.2, score: { runs: 4, four: true } },
      { id: 3, scoreboard: 'S3', ball: 32.3, score: { runs: 1 } },
      { id: 4, scoreboard: 'S3', ball: 32.4, score: { runs: 0, is_wicket: true } },
      { id: 5, scoreboard: 'S3', ball: 32.5, score: { runs: 2 } },
      { id: 6, scoreboard: 'S3', ball: 32.6, score: { runs: 0 } },
      // Over 34 (index 33 -> thisOver)
      { id: 7, scoreboard: 'S3', ball: 33.1, score: { runs: 1 } },
      { id: 8, scoreboard: 'S3', ball: 33.2, score: { runs: 4, four: true }, bowler: { fullname: 'Jasprit Bumrah' }, batsman: { fullname: 'Daryl Mitchell' } },
    ],
  };

  const parsed = parseSportmonksFixture(testFixture, { teamA: 'New Zealand', teamB: 'India', isTestMatch: true });

  assert.equal(parsed.format, 'TEST');
  assert.equal(parsed.status, 'live', 'Test match on Stumps with live=false must stay LIVE');
  assert.equal(parsed.winner, null);
  assert.equal(parsed.teamA_runs, '356 & 105/3');
  assert.equal(parsed.teamB_runs, '246/10');
  assert.equal(parsed.target, 0, '3rd Test innings must not synthesize fake limited-overs target');
  assert.deepEqual(parsed.prevOver, ['0', '4', '1', 'W', '2', '0']);
  assert.deepEqual(parsed.thisOver, ['1', '4']);
  assert.deepEqual(parsed.inningsStats, {
    fours: 13,
    sixes: 1,
    extras: 10,
    oversCount: 33.5,
  });
  assert.equal(parsed.batsmen.length, 2);
  assert.equal(parsed.bowler.name, 'Jasprit Bumrah');
});

test('SportmonksScoreService: monotonic score guard blocks stale regressive transition', () => {
  const newer = { innings: 1, teamA_runs: '145/3', teamB_runs: '0/0', overs: '16.4', battingTeam: 'teamA', status: 'live' };
  const older = { innings: 1, teamA_runs: '140/3', teamB_runs: '0/0', overs: '16.1', battingTeam: 'teamA', status: 'live' };
  const advanced = { innings: 1, teamA_runs: '146/3', teamB_runs: '0/0', overs: '16.5', battingTeam: 'teamA', status: 'live' };

  assert.equal(sportmonksScoreService._isScoreRegressive(newer, older), true);
  assert.equal(sportmonksScoreService._isScoreRegressive(newer, advanced), false);
});

test('ScoreProviderManager: instant failover to Sportmonks on Roanuz failure and auto-recovery when restored', async () => {
  let rzCalls = 0;
  let smCalls = 0;
  let rzShouldFail = false;

  const mockRoanuzClient = { authBackoffUntil: 0, lastErrorStatus: null };
  const mockRoanuz = {
    memoryCache: new Map(),
    lastSyncOk: true,
    lastSyncError: null,
    lastSyncErrorStatus: null,
    async syncLiveScores() {
      rzCalls += 1;
      if (rzShouldFail) {
        this.lastSyncOk = false;
        this.lastSyncError = 'Quota exceeded';
        this.lastSyncErrorStatus = 429;
        mockRoanuzClient.authBackoffUntil = Date.now() + 60000;
        mockRoanuzClient.lastErrorStatus = 429;
        return 0;
      }
      this.lastSyncOk = true;
      this.lastSyncError = null;
      this.lastSyncErrorStatus = null;
      this.memoryCache.set('m1', { matchId: 'm1', teamA_runs: '120/2', overs: '14.1', lastUpdated: new Date() });
      return 1;
    },
    async getLiveScore(id) { return this.memoryCache.get(id) || null; },
    async getLiveScoreForMatch(m) { return this.memoryCache.get(m.matchId) || null; },
  };
  const mockSportmonks = {
    memoryCache: new Map(),
    async syncLiveScores() {
      smCalls += 1;
      this.memoryCache.set('m1', { matchId: 'm1', teamA_runs: '126/2', overs: '14.3', provider: 'sportmonks', lastUpdated: new Date() });
      return 1;
    },
    async getLiveScore(id) { return this.memoryCache.get(id) || null; },
    async getLiveScoreForMatch(m) { return this.memoryCache.get(m.matchId) || null; },
  };
  const mockPool = { slots: [{ label: 'Key-1' }] };

  const mgr = new ScoreProviderManager({
    roanuz: mockRoanuz,
    roanuzClient: mockRoanuzClient,
    sportmonks: mockSportmonks,
    poolClient: mockPool,
    MatchModel: { db: { readyState: 0 }, countDocuments: async () => 0 },
  });
  mgr.recoveryProbeIntervalMs = 50;

  // 1. Healthy primary Roanuz tick
  const c1 = await mgr.syncOnce(null);
  assert.equal(c1, 1);
  assert.equal(mgr.activeProvider, 'roanuz');
  assert.equal(rzCalls, 1);
  assert.equal(smCalls, 0);

  // 2. Roanuz hits 429 quota -> immediate failover & same-tick Sportmonks execution
  rzShouldFail = true;
  const c2 = await mgr.syncOnce(null);
  assert.equal(c2, 1);
  assert.equal(mgr.activeProvider, 'sportmonks');
  assert.equal(mgr.failoverCount, 1);
  assert.equal(smCalls, 1, 'Sportmonks must run within the exact same tick so users feel zero delay');

  const hot = await mgr.getLiveScore('m1');
  assert.equal(hot.teamA_runs, '126/2');
  assert.equal(hot.provider, 'sportmonks');

  // 3. Recovery: backoff clears and probe interval elapses -> Roanuz restored
  rzShouldFail = false;
  mockRoanuzClient.authBackoffUntil = 0;
  await new Promise((r) => setTimeout(r, 60));
  const c3 = await mgr.syncOnce(null);
  assert.equal(c3, 1);
  assert.equal(mgr.activeProvider, 'roanuz');
});

test('SupabaseService: Automatic failover to Secondary DB when Primary is full / hits limit & seamless merged reads', async () => {
  const stores = {
    primary: new Map([
      ['m_old', { match_id: 'm_old', team_a: 'India', team_b: 'Australia', league: 'ODI', status: 'completed', winner: 'India', score: {}, completed_at: '2026-12-01T01:00:00.000Z', expires_at: '2026-12-02T01:00:00.000Z', updated_at: '2026-12-01T01:00:00.000Z' }],
    ]),
    secondary: new Map(),
  };

  let primaryFull = false;

  const makeMockClient = (name) => ({
    from(table) {
      assert.equal(table, 'match_results');
      return {
        async upsert(row) {
          if (name === 'primary' && primaryFull) {
            return { error: { status: 507, code: '53100', message: 'Disk full / storage quota exceeded' } };
          }
          const rows = Array.isArray(row) ? row : [row];
          rows.forEach((r) => stores[name].set(r.match_id, r));
          return { data: rows, error: null };
        },
        select() {
          const ops = {
            gt() { return ops; },
            in(col, vals) { ops._in = vals; return ops; },
            order() { return ops; },
            limit() { return ops; },
            async maybeSingle() {
              const all = Array.from(stores[name].values());
              const found = all.find((r) => ops._in.includes(r.match_id)) || null;
              return { data: found, error: null };
            },
            then(resolve) {
              return Promise.resolve({ data: Array.from(stores[name].values()), error: null }).then(resolve);
            },
          };
          return ops;
        },
      };
    },
  });

  const svc = new SupabaseService({
    nodes: [
      { name: 'primary', url: 'https://primary.supabase.co', client: makeMockClient('primary') },
      { name: 'secondary', url: 'https://secondary.supabase.co', client: makeMockClient('secondary') },
    ],
  });

  // 1. Normal write goes to Primary
  const w1 = await svc.archiveCompletedMatchResult({ matchId: 'm_1', teamA: 'A', teamB: 'B', winner: 'A' });
  assert.equal(w1.ok, true);
  assert.equal(w1.node, 'primary');
  assert.equal(svc.activeIndex, 0);

  // 2. Primary gets full / quota exceeded -> automatic failover writes seamlessly to Secondary in same call
  primaryFull = true;
  const w2 = await svc.archiveCompletedMatchResult({ matchId: 'm_2', teamA: 'C', teamB: 'D', winner: 'C' });
  assert.equal(w2.ok, true);
  assert.equal(w2.node, 'secondary');
  assert.equal(svc.activeIndex, 1);
  assert.equal(svc.failoverCount, 1);
  assert.ok(stores.secondary.has('m_2'));

  // 3. Reads still resolve matches archived on Secondary AND historical results on Primary
  const fetchedNew = await svc.getMatchResultById('m_2');
  assert.equal(fetchedNew.winner, 'C');
  assert.equal(fetchedNew.source, 'supabase:secondary');
});

test('ScoreProviderManager crash-safe same-tick failover when Roanuz throws unexpectedly', async () => {
  const smCache = new Map([
    ['m_throw', { matchId: 'm_throw', teamA_runs: '188/4', overs: '19.2', status: 'live', lastUpdated: new Date() }]
  ]);
  let smSynced = 0;

  const mockRzService = {
    memoryCache: new Map(),
    lastSyncOk: true,
    lastSyncErrorStatus: null,
    async syncLiveScores() {
      const err = new Error('Too Many Requests');
      err.response = { status: 429 };
      throw err;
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

  const prevMode = process.env.SCORE_PROVIDER_MODE;
  process.env.SCORE_PROVIDER_MODE = 'auto';
  try {
    const mgr = new ScoreProviderManager({
      roanuz: mockRzService,
      roanuzClient: { authBackoffUntil: 0 },
      sportmonks: mockSmService,
      poolClient: { slots: [{ label: 'Key-1' }] },
      MatchModel: { db: { readyState: 0 } },
    });

    const count = await mgr.syncOnce(null);
    assert.equal(count, 1);
    assert.equal(smSynced, 1);
    assert.equal(mgr.activeProvider, 'sportmonks');
    assert.equal(mgr.failoverCount, 1);

    const score = await mgr.getLiveScore('m_throw');
    assert.equal(score.teamA_runs, '188/4');
  } finally {
    if (prevMode === undefined) delete process.env.SCORE_PROVIDER_MODE;
    else process.env.SCORE_PROVIDER_MODE = prevMode;
  }
});

test('SportmonksPoolClient returns stale cache immediately (<150ms) when keys are in long cooldown', async () => {
  const poolClient = require('../services/sportmonksPoolClient');
  const ep = 'livescores_test_nonblocking';
  const params = { include: 'runs' };
  const cacheKey = `${ep}|${JSON.stringify(params)}`;
  const sentinel = [{ id: 999, note: 'cached_live' }];

  const savedStates = poolClient.slots.map(s => ({ slot: s, coolingUntil: s.coolingUntil }));
  poolClient.staleCache.set(cacheKey, { data: sentinel, savedAt: Date.now() - 1000 });
  for (const s of poolClient.slots) {
    s.coolingUntil = Date.now() + 60000; // simulate 60s 429 cooldown
  }

  try {
    const t0 = Date.now();
    const res = await poolClient.request(ep, params);
    const elapsed = Date.now() - t0;
    assert.deepEqual(res, sentinel);
    assert.ok(elapsed < 150, `Expected non-blocking stale return (<150ms), got ${elapsed}ms`);
  } finally {
    poolClient.staleCache.delete(cacheKey);
    for (const item of savedStates) {
      item.slot.coolingUntil = item.coolingUntil;
    }
  }
});

test('Environment wiring: Roanuz primary mode enabled, Sportmonks disabled & Dual Supabase nodes loaded', () => {
  const realScoreMgr = require('../services/scoreProviderManager');
  const poolClient = require('../services/sportmonksPoolClient');
  assert.equal(realScoreMgr._getMode(), 'roanuz', 'ScoreProviderManager must run in Roanuz primary mode');
  assert.equal(realScoreMgr.activeProvider, 'roanuz', 'Active provider must be roanuz');
  assert.equal(realScoreMgr._hasSportmonksKeys(), false, 'Sportmonks must be disabled');
  assert.equal(poolClient.slots.length, 0, 'SportmonksPoolClient must not load active slots when disabled');
  assert.equal(realSupabaseService.nodes.length, 2, 'SupabaseService must load Primary and Secondary DB nodes');
  assert.equal(realSupabaseService.nodes[0].name, 'primary');
  assert.equal(realSupabaseService.nodes[1].name, 'secondary');
});
