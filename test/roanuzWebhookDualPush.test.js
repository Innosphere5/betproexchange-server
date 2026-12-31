'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RoanuzWebsocketService } = require('../services/roanuzWebsocketService');
const { roanuzScoreService } = require('../services/roanuzScoreService');

test('Dual-push syncSubscriptions registers web_hook subscriptions idempotently even before WS connects', async () => {
  const calls = [];
  const mockClient = {
    getAuthToken: async () => 'tok',
    subscribeMatch: async (key, method) => { calls.push({ fn: 'subscribe', key, method }); },
    subscribeMatchUpdates: async (key, method) => { calls.push({ fn: 'updates', key, method }); },
    unsubscribeMatch: async (key, method) => { calls.push({ fn: 'unsubscribe', key, method }); },
  };

  const svc = new RoanuzWebsocketService({ roanuzClient: mockClient, webhookEnabled: true, updatesSubscribeEnabled: true });
  svc.enabled = false; // Simulate WS disabled/disconnected — webhook must still subscribe independently

  svc.syncSubscriptions(['a-rz--cricket--m1', 'a-rz--cricket--m2']);
  await new Promise((r) => setTimeout(r, 20));

  // Idempotent second call must not re-subscribe already-subscribed matches
  svc.syncSubscriptions(['a-rz--cricket--m1', 'a-rz--cricket--m2']);
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(calls.filter((c) => c.fn === 'subscribe' && c.method === 'web_hook').length, 2);
  assert.equal(calls.filter((c) => c.fn === 'updates' && c.method === 'web_hook').length, 2);

  // Removing m1 triggers clean webhook unsubscribe
  svc.syncSubscriptions(['a-rz--cricket--m2']);
  await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(
    calls.filter((c) => c.fn === 'unsubscribe'),
    [{ fn: 'unsubscribe', key: 'a-rz--cricket--m1', method: 'web_hook' }]
  );

  const st = svc.getStatus();
  assert.equal(st.webhookSubscribeEnabled, true);
  assert.equal(st.webhookSubscribedCount, 1);
  assert.deepEqual(st.webhookSubscribedMatches, ['a-rz--cricket--m2']);
});

test('roanuzScoreService records webhook telemetry and exposes counts in getWebSocketStatus', () => {
  const before = roanuzScoreService.getWebSocketStatus();
  const prevReceived = before?.webhook?.received || 0;
  const prevIgnored = before?.webhook?.ignored || 0;
  const prevErrors = before?.webhook?.errors || 0;

  roanuzScoreService.recordWebhookEvent({ received: true, matchKey: 'a-rz--cricket--hook_1' });
  roanuzScoreService.recordWebhookEvent({ ignored: true });
  roanuzScoreService.recordWebhookEvent({ error: 'bad json' });

  const after = roanuzScoreService.getWebSocketStatus();
  assert.equal(after.webhook.received, prevReceived + 1);
  assert.equal(after.webhook.ignored, prevIgnored + 1);
  assert.equal(after.webhook.errors, prevErrors + 1);
  assert.equal(after.webhook.lastWebhookKey, 'a-rz--cricket--hook_1');
  assert.equal(after.webhook.lastWebhookError, 'bad json');
  assert.ok(after.webhook.lastWebhookAt);
});
