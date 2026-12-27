const test = require('node:test');
const assert = require('node:assert/strict');
const { ScoreProviderManager } = require('../services/scoreProviderManager');
const { SupabaseService } = require('../services/supabaseService');

test('ScoreProviderManager operates strictly in Roanuz-only mode', async () => {
  const roanuzCache = new Map();
  const mockRoanuzClient = { authBackoffUntil: 0, lastErrorStatus: null };
  const mockRoanuzService = {
    memoryCache: roanuzCache,
    lastSyncOk: true,
    lastSyncError: null,
    lastSyncErrorStatus: null,
    async syncLiveScores() {
      this.lastSyncOk = true;
      roanuzCache.set('m1', { matchId: 'm1', teamA_runs: '120/2', lastUpdated: new Date() });
      return 1;
    },
    async getLiveScore(id) { return roanuzCache.get(String(id)) || null; },
    async getLiveScoreForMatch(m) { return roanuzCache.get(String(m.matchId)) || null; },
  };

  const manager = new ScoreProviderManager({
    roanuz: mockRoanuzService,
    roanuzClient: mockRoanuzClient,
  });

  const c1 = await manager.syncOnce(null);
  assert.equal(c1, 1);
  assert.equal(manager._getMode(), 'roanuz');
  assert.equal(manager.activeProvider, 'roanuz');
  const hotScore = await manager.getLiveScore('m1');
  assert.equal(hotScore.teamA_runs, '120/2');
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
