const test = require('node:test');
const assert = require('node:assert/strict');
const { RoanuzClient, cleanCred } = require('../services/roanuzClient');

test('cleanCred strips quotes, whitespace, and accidental KEY= prefixes', () => {
  assert.equal(
    cleanCred('  "ROANUZ_PROJECT_KEY=RS_P_12345"  ', 'fallback', 'ROANUZ_PROJECT_KEY'),
    'RS_P_12345'
  );
  assert.equal(
    cleanCred("  ROANUZ_API_KEY='RS5:abc def' ", 'fallback', 'ROANUZ_API_KEY'),
    'RS5:abcdef'
  );
  assert.equal(cleanCred('', 'fallback', 'ROANUZ_PROJECT_KEY'), 'fallback');
});

test('RoanuzClient automatically falls back to verified credentials on 400 A-400-2 without entering backoff', async () => {
  const redisStore = new Map();
  const mockRedis = {
    async get(k) { return redisStore.get(k) || null; },
    async set(k, v) { redisStore.set(k, v); },
    async del(k) { redisStore.delete(k); },
  };

  const authCalls = [];
  const mockAxios = async (cfg) => ({ data: { data: { ok: true, url: cfg.url, token: cfg.headers['rs-token'] } } });
  mockAxios.post = async (url, body) => {
    authCalls.push({ url, body });
    if (url.includes('RS_P_BAD_KEY')) {
      const err = new Error('Invalid Project Key provided');
      err.response = {
        status: 400,
        data: { error: { code: 'A-400-2', msg: 'Invalid Project Key provided' } }
      };
      throw err;
    }
    return {
      data: {
        data: {
          token: 'verified-token-123',
          expires: Math.floor(Date.now() / 1000) + 86400
        }
      }
    };
  };

  const client = new RoanuzClient({
    projectKey: 'RS_P_BAD_KEY',
    apiKey: 'RS5:bad',
    axios: mockAxios,
    redis: mockRedis,
  });

  const res = await client.request('fixtures/');
  assert.equal(res.data.ok, true);
  assert.equal(client.usingFallbackCredentials, true);
  assert.equal(client.projectKey, 'RS_P_2116179427653193740');
  assert.equal(client.authBackoffUntil, 0);
  assert.equal(authCalls.length, 2);
  assert.ok(redisStore.has('bpx:roanuz:auth_token:RS_P_2116179427653193740'));
});

test('RoanuzClient reuses shared Redis auth token and preserves root error details during terminal backoff', async () => {
  const redisStore = new Map();
  const futureExp = Date.now() + 12 * 3600 * 1000;
  redisStore.set('bpx:roanuz:auth_token:RS_P_SHARED', { token: 'redis-cached-token', expiresAt: futureExp });

  const mockRedis = {
    async get(k) { return redisStore.get(k) || null; },
    async set(k, v) { redisStore.set(k, v); },
    async del(k) { redisStore.delete(k); },
  };

  let postCalls = 0;
  const mockAxios = async (cfg) => ({ data: { data: { usedToken: cfg.headers['rs-token'] } } });
  mockAxios.post = async () => {
    postCalls += 1;
    const err = new Error('Unauthorized');
    err.response = { status: 401, data: { error: { code: 'A-401-1', msg: 'Invalid API key' } } };
    throw err;
  };

  const cachedClient = new RoanuzClient({
    projectKey: 'RS_P_SHARED',
    apiKey: 'RS5:shared',
    axios: mockAxios,
    redis: mockRedis,
  });
  const data = await cachedClient.request('fixtures/');
  assert.equal(data.data.usedToken, 'redis-cached-token');
  assert.equal(postCalls, 0, 'Should reuse Redis token without hitting /auth/');

  // Terminal failure on both primary & verified credentials preserves root status/code across backoff throws
  const brokenClient = new RoanuzClient({
    projectKey: 'RS_P_2116179427653193740',
    apiKey: 'RS5:ce5d8bd1983f35ecf5f87a416378e75f',
    axios: mockAxios,
    redis: { async get() { return null; }, async set() {}, async del() {} },
  });

  await assert.rejects(() => brokenClient.request('fixtures/'), /Unauthorized|Invalid API key/);
  assert.equal(brokenClient.lastErrorStatus, 401);
  assert.equal(brokenClient.lastErrorCode, 'A-401-1');

  await assert.rejects(() => brokenClient.request('fixtures/'), (err) => {
    assert.equal(err.isBackoff, true);
    assert.match(err.message, /HTTP 401 A-401-1/);
    return true;
  });
  // Root error status/code must NOT be wiped to null during backoff!
  assert.equal(brokenClient.lastErrorStatus, 401);
  assert.equal(brokenClient.lastErrorCode, 'A-401-1');
});
