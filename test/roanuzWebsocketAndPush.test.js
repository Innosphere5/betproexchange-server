'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const zlib = require('zlib');

const {
  RoanuzWebsocketService,
  decodeRoanuzPayload,
  unwrapRoanuzMatchData,
  parseSocketIOPacket,
} = require('../services/roanuzWebsocketService');
const { roanuzScoreService } = require('../services/roanuzScoreService');
const Match = require('../models/Match');

class FakeWebSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  send(frame) {
    this.sent.push(frame);
  }
  close() {
    this.readyState = 3;
    this.emit('close', 1000);
  }
  terminate() {
    this.readyState = 3;
    this.emit('close', 1006);
  }
}
FakeWebSocket.instances = [];

function buildSampleRoanuzMatch(runs, wickets, oversStr, ballCode) {
  return {
    key: 'a-rz--cricket--ws_test_1',
    name: 'Perth Scorchers v Melbourne Stars',
    format: 't20',
    status: 'started',
    play_status: 'in_play',
    tournament: { name: 'Big Bash League' },
    teams: {
      a: { key: 'ps', name: 'Perth Scorchers', code: 'PER' },
      b: { key: 'ms', name: 'Melbourne Stars', code: 'STA' },
    },
    play: {
      first_batting: 'b',
      innings_order: ['b_1', 'a_1'],
      target: { runs: 180 },
      innings: {
        b_1: {
          index: 'b_1',
          wickets: 5,
          is_completed: true,
          score: { runs: 179, balls: 120 },
          overs: [20, 0],
          score_str: '179/5 in 20.0 overs',
        },
        a_1: {
          index: 'a_1',
          wickets,
          score: { runs, balls: oversStr.split('.').reduce((acc, n, i) => acc + (parseInt(n, 10) || 0) * (i === 0 ? 6 : 1), 0) },
          overs: oversStr.split('.').map((n) => parseInt(n, 10) || 0),
          score_str: `${runs}/${wickets} in ${oversStr} overs`,
        },
      },
      live: {
        innings: 'a_1',
        batting_team: 'a',
        bowling_team: 'b',
        last_ball_key: ballCode,
        recent_overs: [{ overnumber: 2, ball_repr: ['w0', 'r1', 'r1', 'w', 'r0', 'r2'] }],
        score: {
          runs,
          wickets,
          overs: oversStr.split('.').map((n) => parseInt(n, 10) || 0),
          run_rate: 4.91,
        },
      },
    },
  };
}

test('decodeRoanuzPayload supports object, JSON string, raw gzip Buffer, and base64 gzip', () => {
  const sample = { data: { key: 'm1', status: 'started' } };
  const json = JSON.stringify(sample);
  const gz = zlib.gzipSync(Buffer.from(json, 'utf8'));
  const gzB64 = gz.toString('base64');

  assert.deepEqual(decodeRoanuzPayload(sample), sample);
  assert.deepEqual(decodeRoanuzPayload(json), sample);
  assert.deepEqual(decodeRoanuzPayload(gz), sample);
  assert.deepEqual(decodeRoanuzPayload(gzB64), sample);
  assert.deepEqual(decodeRoanuzPayload(Buffer.from(json, 'utf8')), sample);
  assert.equal(decodeRoanuzPayload(''), null);
});

test('unwrapRoanuzMatchData extracts match object from all Roanuz envelopes', () => {
  const match = { key: 'k1', teams: { a: {}, b: {} }, status: 'started' };
  assert.deepEqual(unwrapRoanuzMatchData({ data: match }), match);
  assert.deepEqual(unwrapRoanuzMatchData({ data: { match } }), match);
  assert.deepEqual(unwrapRoanuzMatchData({ match }), match);
  assert.deepEqual(unwrapRoanuzMatchData(match), match);
  assert.equal(unwrapRoanuzMatchData({ foo: 'bar' }), null);
});

test('parseSocketIOPacket parses namespace connect, event, and binary event frames', () => {
  const conn = parseSocketIOPacket('0/cricket,{"sid":"abc"}');
  assert.equal(conn.sioType, '0');
  assert.equal(conn.namespace, '/cricket');

  const evt = parseSocketIOPacket('2/cricket,["on_match_joined",{"key":"m1"}]');
  assert.equal(evt.sioType, '2');
  assert.equal(evt.namespace, '/cricket');
  assert.equal(evt.data[0], 'on_match_joined');

  const bin = parseSocketIOPacket('51-/cricket,["on_match_update",{"_placeholder":true,"num":0}]');
  assert.equal(bin.sioType, '5');
  assert.equal(bin.attachments, 1);
  assert.equal(bin.namespace, '/cricket');
  assert.equal(bin.data[0], 'on_match_update');
});

test('RoanuzWebsocketService negotiates EIO=4, joins room, decodes binary gzip updates, and marks match fresh', async () => {
  FakeWebSocket.instances = [];
  const restSubscribed = [];
  const receivedUpdates = [];

  const mockClient = {
    getAuthToken: async () => 'tok_live_123',
    subscribeMatch: async (key, method) => {
      restSubscribed.push({ key, method });
      return { ok: true };
    },
  };

  const svc = new RoanuzWebsocketService({
    WebSocket: FakeWebSocket,
    roanuzClient: mockClient,
    baseUrl: 'wss://socket.sports.roanuz.com/v5/websocket/',
  });
  svc.setMatchUpdateHandler(async (matchData, source) => {
    receivedUpdates.push({ matchData, source });
  });

  svc.syncSubscriptions(['a-rz--cricket--ws_test_1']);
  assert.equal(FakeWebSocket.instances.length, 1);
  const ws = FakeWebSocket.instances[0];
  assert.ok(ws.url.includes('EIO=4'));

  // Open + Engine.IO OPEN packet
  ws.readyState = 1;
  ws.emit('open');
  ws.emit('message', '0{"sid":"s1","pingInterval":25000,"pingTimeout":20000}', false);
  assert.ok(ws.sent.includes('40/cricket'));

  // Namespace CONNECT ACK -> triggers REST subscribe + connect_to_match
  ws.emit('message', '40/cricket,{"sid":"ns1"}', false);
  await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(restSubscribed, [
    { key: 'a-rz--cricket--ws_test_1', method: 'web_hook' },
    { key: 'a-rz--cricket--ws_test_1', method: 'web_socket' },
  ]);
  assert.ok(ws.sent.some((f) => f.includes('connect_to_match') && f.includes('tok_live_123')));

  // Server confirms room joined
  ws.emit('message', '42/cricket,["on_match_joined",{"key":"a-rz--cricket--ws_test_1"}]', false);
  assert.equal(svc.joinedMatches.has('a-rz--cricket--ws_test_1'), true);

  // Server pushes Engine.IO ping -> must reply pong '3'
  ws.emit('message', '2', false);
  assert.ok(ws.sent.includes('3'));

  // Server sends binary gzipped on_match_update frame
  const matchObj = buildSampleRoanuzMatch(9, 1, '1.5', 'a_1_2_5');
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ data: matchObj }), 'utf8'));
  ws.emit('message', '451-/cricket,["on_match_update",{"_placeholder":true,"num":0}]', false);
  ws.emit('message', Buffer.concat([Buffer.from([0x04]), gz]), true);
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(receivedUpdates.length, 1);
  assert.equal(receivedUpdates[0].source, 'websocket');
  assert.equal(receivedUpdates[0].matchData.key, 'a-rz--cricket--ws_test_1');
  assert.equal(svc.isMatchFresh('a-rz--cricket--ws_test_1', 15000), true);

  // Once socket closes, isMatchFresh drops to false so REST poller immediately takes over
  ws.close();
  assert.equal(svc.isMatchFresh('a-rz--cricket--ws_test_1', 15000), false);
  svc.stop();
});

test('RoanuzWebsocketService falls back from EIO=4 to EIO=3 on rejected handshake', () => {
  FakeWebSocket.instances = [];
  const svc = new RoanuzWebsocketService({
    WebSocket: FakeWebSocket,
    roanuzClient: { getAuthToken: async () => 'tok' },
    baseUrl: 'wss://socket.sports.roanuz.com/v5/websocket/',
  });
  svc.start();
  const ws1 = FakeWebSocket.instances[0];
  assert.ok(ws1.url.includes('EIO=4'));
  ws1.emit('unexpected-response', {}, { statusCode: 400 });
  assert.equal(svc.eioCandidates[svc.eioIndex], 3);
  svc.stop();
});

test('processMatchSnapshot emits WS score immediately and rejects older delayed REST polls', async () => {
  const matchKey = 'a-rz--cricket--ws_test_1';
  const matchId = 'id_ws_mono_1';
  const emitted = [];
  const origIo = roanuzScoreService.io;
  const origFind = Match.find;
  const origUpdateOne = Match.updateOne;

  Match.updateOne = async () => ({ acknowledged: true });
  const mockDoc = {
    matchId,
    roanuzMatchKey: matchKey,
    teamA: 'Perth Scorchers',
    teamB: 'Melbourne Stars',
    league: 'Big Bash League',
    format: 'T20',
    status: 'live',
  };
  Match.find = () => {
    const arr = [mockDoc];
    arr.select = () => ({ lean: async () => arr });
    return arr;
  };
  roanuzScoreService.io = {
    emit: (ev, payload) => {
      if (ev === 'live_score_update' && payload.matchId === matchId) {
        emitted.push(payload);
      }
    },
    to: () => ({ emit: () => {} }),
  };

  const origTriggerBbb = roanuzScoreService._triggerBallByBallRefresh;
  roanuzScoreService._triggerBallByBallRefresh = () => {};
  try {
    // 1. Fresh WebSocket push: 9/1 (1.5)
    const freshWs = buildSampleRoanuzMatch(9, 1, '1.5', 'a_1_2_5');
    await roanuzScoreService.processMatchSnapshot(freshWs, null, 'websocket');
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].source, 'websocket');
    assert.equal(emitted[0].teamA_runs, '9/1');
    assert.equal(emitted[0].overs, '1.5');

    // 2. Older delayed REST poll: 7/1 (1.4) -> MUST be rejected by server-side monotonic guard
    const stalePoll = buildSampleRoanuzMatch(7, 1, '1.4', 'a_1_2_4');
    await roanuzScoreService.processMatchSnapshot(stalePoll, null, 'poll');
    assert.equal(emitted.length, 1, 'Older poll must not overwrite or re-emit behind fresh WS score');
    assert.equal(roanuzScoreService.memoryCache.get(matchId).teamA_runs, '9/1');
    assert.equal(roanuzScoreService.memoryCache.get(matchId).overs, '1.5');
  } finally {
    roanuzScoreService._triggerBallByBallRefresh = origTriggerBbb;
    roanuzScoreService.io = origIo;
    Match.find = origFind;
    Match.updateOne = origUpdateOne;
    roanuzScoreService.memoryCache.delete(matchId);
    roanuzScoreService.memoryCache.delete(matchId.replace(/^id/, ''));
    roanuzScoreService.memoryCache.delete(matchKey);
    roanuzScoreService.roanuzDbMatchCache.delete(matchKey);
    roanuzScoreService.lastMatchDataCache.delete(matchKey);
    const pending = roanuzScoreService.dbWritePending.get(matchId);
    if (pending) {
      clearTimeout(pending.timer);
      roanuzScoreService.dbWritePending.delete(matchId);
    }
  }
});
