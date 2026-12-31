'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const roanuzClient = require('../services/roanuzClient');
const { roanuzScoreService, parsePinnedMatchKeys } = require('../services/roanuzScoreService');

test('parsePinnedMatchKeys handles plain keys, matchId:roanuzKey pairs, whitespace, and dedup', () => {
  const parsed = parsePinnedMatchKeys(
    'id2700247874770684:a-rz--cricket--eW2089614180889026579, id2700247874770686:a-rz--cricket--uz2089614184949112852; a-rz--cricket--eW2089614180889026579'
  );
  assert.deepEqual(parsed.keys, [
    'a-rz--cricket--eW2089614180889026579',
    'a-rz--cricket--uz2089614184949112852',
  ]);
  assert.equal(parsed.keyToMatchId.get('a-rz--cricket--eW2089614180889026579'), 'id2700247874770684');
  assert.equal(parsed.keyToMatchId.get('a-rz--cricket--uz2089614184949112852'), 'id2700247874770686');
});

test('_refreshFixturesSnapshot falls back to ROANUZ_MATCH_KEYS when /fixtures/ is blocked (403) and subscribes both keys', async () => {
  const prevEnv = process.env.ROANUZ_MATCH_KEYS;
  const origGetFixtures = roanuzClient.getFixtures;
  const origWsService = roanuzScoreService.wsService;
  const synced = [];

  try {
    process.env.ROANUZ_MATCH_KEYS = 'id2700247874770684:a-rz--cricket--eW2089614180889026579,id2700247874770686:a-rz--cricket--uz2089614184949112852';
    roanuzClient.getFixtures = async () => {
      const err = new Error('HTTP 403 fixtures blocked');
      err.status = 403;
      throw err;
    };
    roanuzScoreService.wsService = {
      syncSubscriptions: (keys) => synced.push(...keys),
      getStatus: () => ({ enabled: true, connected: false, subscribedCount: 2 }),
    };
    roanuzScoreService.lastDbPinnedKeysAt = Date.now();
    roanuzScoreService.cachedDbPinnedKeys = [];

    const snap = await roanuzScoreService._refreshFixturesSnapshot();
    assert.deepEqual(
      snap.activeMatches.map((m) => m.key),
      ['a-rz--cricket--eW2089614180889026579', 'a-rz--cricket--uz2089614184949112852']
    );
    assert.deepEqual(synced, [
      'a-rz--cricket--eW2089614180889026579',
      'a-rz--cricket--uz2089614184949112852',
    ]);

    const st = roanuzScoreService.getWebSocketStatus();
    assert.equal(st.pinnedKeyCount, 2);
    assert.deepEqual(st.pinnedMatchKeys, [
      'a-rz--cricket--eW2089614180889026579',
      'a-rz--cricket--uz2089614184949112852',
    ]);
  } finally {
    if (prevEnv === undefined) delete process.env.ROANUZ_MATCH_KEYS;
    else process.env.ROANUZ_MATCH_KEYS = prevEnv;
    roanuzClient.getFixtures = origGetFixtures;
    roanuzScoreService.wsService = origWsService;
  }
});
