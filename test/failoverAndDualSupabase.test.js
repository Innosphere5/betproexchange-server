const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSportmonksFixture } = require('../services/sportmonksScoreService');
const { ScoreProviderManager } = require('../services/scoreProviderManager');
const { SupabaseService } = require('../services/supabaseService');

test('Sportmonks parser preserves BroadcastScorecard parity (prevOver, thisOver, inningsStats) & Test Stumps guard', () => {
  const testFixtureAtStumps = {
    id: 998877,
    type: 'Test',
    status: 'Stumps',
    note: 'Day 2: Stumps - New Zealand lead by 105 runs',
    live: false,
    localteam_id: 1,
    visitorteam_id: 2,
    localteam: { id: 1, name: 'New Zealand' },
    visitorteam: { id: 2, name: 'India' },
    league: { name: 'India tour of New Zealand Test Series' },
    tosswon: { name: 'New Zealand' },
    elected: 'bat',
    runs: [
      { id: 10, team_id: 1, inning: 1, score: 356, wickets: 10, overs: 98.4 },
      { id: 11, team_id: 2, inning: 2, score: 246, wickets: 10, overs: 72.0 },
      { id: 12, team_id: 1, inning: 3, score: 105, wickets: 3, overs: 34.0 },
    ],
    batting: [
      { player_id: 101, team_id: 1, scoreboard: 'S3', active: true, score: 44, ball: 60, four_x: 5, six_x: 1, rate: 73.3, batsman: { fullname: 'Daryl Mitchell' } },
      { player_id: 102, team_id: 1, scoreboard: 'S3', active: true, score: 22, ball: 40, four_x: 3, six_x: 0, rate: 55.0, batsman: { fullname: 'Tom Blundell' } },
      { player_id: 100, team_id: 1, scoreboard: 'S3', active: false, score: 30, ball: 50, four_x: 4, six_x: 1 },
    ],
    scoreboards: [
      { type: 'extra', team_id: 1, scoreboard: 'S3', wide: 2, noball_runs: 1, bye: 4, leg_bye: 2, total: 9 }
    ],
    balls: [
      // Previous over (33.x -> math.floor = 32 -> Wait: Sportmonks 32.1..32.6 = over 33, 33.1..33.6 = over 34)
      { id: 1, scoreboard: 'S3', ball: 32.1, score: { runs: 1, name: '1 Run' }, bowler: { fullname: 'Bumrah' }, batsman: { fullname: 'Mitchell' } },
      { id: 2, scoreboard: 'S3', ball: 32.2, score: { runs: 4, four: true, name: 'Four' }, bowler: { fullname: 'Bumrah' }, batsman: { fullname: 'Mitchell' } },
      { id: 3, scoreboard: 'S3', ball: 32.6, score: { runs: 0, name: 'No Run' }, bowler: { fullname: 'Bumrah' }, batsman: { fullname: 'Blundell' } },
      // Current over (33.x)
      { id: 4, scoreboard: 'S3', ball: 33.1, score: { runs: 0, is_wicket: true, name: 'Wicket' }, bowler: { fullname: 'Siraj' }, batsman: { fullname: 'Young' } },
      { id: 5, scoreboard: 'S3', ball: 33.2, score: { runs: 6, six: true, name: 'Six' }, bowler: { fullname: 'Siraj' }, batsman: { fullname: 'Mitchell' } },
    ]
  };

  const parsed = parseSportmonksFixture(testFixtureAtStumps, { teamA: 'New Zealand', teamB: 'India', isTestMatch: true });
  assert.equal(parsed.format, 'TEST');
  assert.equal(parsed.status, 'live', 'Test match at Stumps with live=false MUST stay live');
  assert.equal(parsed.winner, null);
  assert.equal(parsed.teamA_runs, '356 & 105/3', 'Test 1st + 2nd innings must be formatted cleanly');
  assert.equal(parsed.teamB_runs, '246/10');
  assert.deepEqual(parsed.prevOver, ['1', '4', '0']);
  assert.deepEqual(parsed.thisOver, ['W', '6']);
  assert.equal(parsed.inningsStats.fours, 12);
  assert.equal(parsed.inningsStats.sixes, 2);
  assert.equal(parsed.inningsStats.extras, 9);
  assert.equal(parsed.target, 0, '3rd Test innings must not inject fake chase target');
});

test('ScoreProviderManager seamlessly fails over Roanuz -> Sportmonks on primary error and promotes back on recovery', async () => {
  let roanuzHealthy = true;
  let sportmonksSyncCalls = 0;

  const roanuzCache = new Map();
  const sportmonksCache = new Map();

  const mockRoanuzClient = { authBackoffUntil: 0, lastErrorStatus: null };
  const mockRoanuzService = {
    memoryCache: roanuzCache,
    lastSyncOk: true,
    lastSyncError: null,
    lastSyncErrorStatus: null,
    async syncLiveScores() {
      if (!roanuzHealthy) {
        this.lastSyncOk = false;
        this.lastSyncError = 'Quota limit 429 exceeded';
        this.lastSyncErrorStatus = 429;
        mockRoanuzClient.lastErrorStatus = 429;
        mockRoanuzClient.authBackoffUntil = Date.now() + 60000;
        return 0;
      }
      this.lastSyncOk = true;
      this.lastSyncError = null;
      this.lastSyncErrorStatus = null;
      roanuzCache.set('m1', { matchId: 'm1', teamA_runs: '120/2', lastUpdated: new Date() });
      return 1;
    },
    async getLiveScore(id) { return roanuzCache.get(String(id)) || null; },
    async getLiveScoreForMatch(m) { return roanuzCache.get(String(m.matchId)) || null; },
  };

  const mockSportmonksService = {
    memoryCache: sportmonksCache,
    lastSyncError: null,
    async syncLiveScores() {
      sportmonksSyncCalls += 1;
      sportmonksCache.set('m1', { matchId: 'm1', teamA_runs: '126/2', provider: 'sportmonks', lastUpdated: new Date() });
      return 1;
    },
    async getLiveScore(id) { return sportmonksCache.get(String(id)) || null; },
    async getLiveScoreForMatch(m) { return sportmonksCache.get(String(m.matchId)) || null; },
  };

  const emitted = [];
  const mockIo = { emit: (ev, data) => emitted.push({ ev, data }) };

  const manager = new ScoreProviderManager({
    roanuz: mockRoanuzService,
    roanuzClient: mockRoanuzClient,
    sportmonks: mockSportmonksService,
    poolClient: { slots: [{ label: 'key-1' }] },
    MatchModel: { db: { readyState: 0 } }
  });
  manager.recoveryProbeIntervalMs = 10;

  // 1. Primary healthy tick -> stays on Roanuz
  const c1 = await manager.syncOnce(mockIo);
  assert.equal(c1, 1);
  assert.equal(manager.activeProvider, 'roanuz');
  assert.equal(sportmonksSyncCalls, 0);

  // 2. Primary fails with 429 -> instant zero-gap Sportmonks failover in the SAME tick
  roanuzHealthy = false;
  const c2 = await manager.syncOnce(mockIo);
  assert.equal(c2, 1);
  assert.equal(manager.activeProvider, 'sportmonks');
  assert.equal(sportmonksSyncCalls, 1);
  assert.equal(manager.failoverCount, 1);

  const hotScore = await manager.getLiveScore('m1');
  assert.equal(hotScore.teamA_runs, '126/2');
  assert.equal(hotScore.provider, 'sportmonks');

  // 3. Roanuz backoff clears and becomes healthy -> recovery probe promotes Roanuz back
  mockRoanuzClient.authBackoffUntil = 0;
  roanuzHealthy = true;
  await new Promise(r => setTimeout(r, 20));
  const c3 = await manager.syncOnce(mockIo);
  assert.equal(c3, 1);
  assert.equal(manager.activeProvider, 'roanuz');
  assert.ok(emitted.some(e => e.ev === 'score_provider_status'));
});

test('SupabaseService automatically fails over Primary -> Secondary when Primary is full or hits quota limit', async () => {
  let primaryWrites = 0;
  let secondaryWrites = 0;

  const makeMockClient = (store, shouldFailFn) => ({
    from(table) {
      return {
        upsert(rows) {
          const err = shouldFailFn(table, rows);
          if (err) return Promise.resolve({ error: err });
          const list = Array.isArray(rows) ? rows : [rows];
          for (const r of list) store.set(r.match_id || r.bet_id || r.mongo_tx_id, r);
          return Promise.resolve({ data: list, error: null });
        },
        select() {
          const chain = {
            gt() { return chain; },
            order() { return chain; },
            limit() { return Promise.resolve({ data: Array.from(store.values()), error: null }); },
            in() { return chain; },
            maybeSingle() {
              const first = Array.from(store.values())[0] || null;
              return Promise.resolve({ data: first, error: null });
            }
          };
          return chain;
        }
      };
    }
  });

  const db1Store = new Map([
    ['m_old', {
      match_id: 'm_old', team_a: 'PAK', team_b: 'IND', league: 'T20', status: 'completed',
      winner: 'PAK', score: {}, completed_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600000).toISOString(), updated_at: new Date().toISOString()
    }]
  ]);
  const db2Store = new Map();

  let primaryFull = false;
  const dualSb = new SupabaseService({
    nodes: [
      {
        name: 'primary',
        url: 'https://primary.supabase.co',
        secretKey: 's1',
        client: makeMockClient(db1Store, () => {
          primaryWrites += 1;
          return primaryFull ? { status: 507, code: '53100', message: 'disk full: storage quota exceeded' } : null;
        }),
      },
      {
        name: 'secondary',
        url: 'https://secondary.supabase.co',
        secretKey: 's2',
        client: makeMockClient(db2Store, () => {
          secondaryWrites += 1;
          return null;
        }),
      },
    ]
  });

  // 1. Primary healthy -> writes to Primary
  const r1 = await dualSb.archiveCompletedMatchResult({
    matchId: 'm_1', teamA: 'AUS', teamB: 'ENG', league: 'ODI', winner: 'AUS'
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.node, 'primary');
  assert.equal(primaryWrites, 1);
  assert.equal(secondaryWrites, 0);

  // 2. Primary hits disk/storage quota full -> fails over to Secondary in the SAME call with zero data loss
  primaryFull = true;
  const r2 = await dualSb.archiveCompletedMatchResult({
    matchId: 'm_2', teamA: 'NZ', teamB: 'SA', league: 'T20', winner: 'NZ'
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.node, 'secondary');
  assert.equal(dualSb.activeIndex, 1);
  assert.equal(dualSb.failoverCount, 1);
  assert.equal(secondaryWrites, 1);

  // 3. Subsequent writes go straight to Secondary without wasting a round-trip on full Primary
  const r3 = await dualSb.archiveSettledBets({
    _id: 'bet_99', userId: 'u1', matchId: 'm_2', matchName: 'NZ v SA',
    runner: 'NZ', type: 'back', stake: 500, odds: 1.9, payout: 950, status: 'won'
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.node, 'secondary');
  assert.equal(primaryWrites, 2); // did not increase after failover cooldown
  assert.equal(secondaryWrites, 2);

  // 4. Merged read continuity returns results stored across BOTH Primary & Secondary
  const results = await dualSb.getActiveMatchResults();
  const ids = results.map(x => x.matchId);
  assert.ok(ids.includes('m_old'));
  assert.ok(ids.includes('m_2'));

  // 5. Health check reflects Secondary active & failover metadata
  const health = await dualSb.healthCheck();
  assert.equal(health.activeNode, 'secondary');
  assert.equal(health.failoverActive, true);
  assert.equal(health.nodes.length, 2);
});
