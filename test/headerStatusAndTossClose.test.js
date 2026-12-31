'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function loadFrontendHelpers() {
  const headerUrl = pathToFileURL(path.resolve(__dirname, '../../betproexchange/lib/headerStatus.js')).href;
  const tossUrl = pathToFileURL(path.resolve(__dirname, '../../betproexchange/lib/tossFormat.js')).href;
  const calloutUrl = pathToFileURL(path.resolve(__dirname, '../../betproexchange/lib/ballCallout.js')).href;
  const [headerMod, tossMod, calloutMod] = await Promise.all([
    import(headerUrl),
    import(tossUrl),
    import(calloutUrl),
  ]);
  return { ...headerMod, ...tossMod, ...calloutMod };
}

test('Dynamic header status: pre-match shows OPEN, toss decision shows DECIDED TO BAT/BOWL', async () => {
  const { resolveMatchHeaderStatus, formatTossBannerText } = await loadFrontendHelpers();

  assert.equal(formatTossBannerText('Adelaide Strikers', 'bowl'), 'ADELAIDE STRIKERS DECIDED TO BOWL');
  assert.equal(formatTossBannerText('Melbourne Stars', 'field'), 'MELBOURNE STARS DECIDED TO BOWL');
  assert.equal(formatTossBannerText('Adelaide Strikers', 'bat'), 'ADELAIDE STRIKERS DECIDED TO BAT');
  assert.equal(formatTossBannerText('Melbourne Stars', null), 'MELBOURNE STARS WON THE TOSS');

  const preToss = resolveMatchHeaderStatus({
    match: { status: 'upcoming', score: { overs: '0.0' } },
    isCompleted: false,
    isInningsBreak: false,
    isLive: false,
    isMatchStarted: false,
  });
  assert.equal(preToss.label, 'OPEN');

  const afterToss = resolveMatchHeaderStatus({
    match: {
      status: 'upcoming',
      tossWinner: 'Adelaide Strikers',
      tossDecision: 'bowl',
      tossMarketStatus: 'CLOSED',
      score: { overs: '0.0' },
    },
    isCompleted: false,
    isInningsBreak: false,
    isLive: false,
    isMatchStarted: false,
  });
  assert.equal(afterToss.label, 'ADELAIDE STRIKERS DECIDED TO BOWL');
  assert.equal(afterToss.kind, 'toss');
});

test('Dynamic header status: BALL CHALOO and every live delivery event update cleanly', async () => {
  const { resolveMatchHeaderStatus, resolveCalloutFromToken, BALL_CHALOO_CALLOUT } = await loadFrontendHelpers();

  const chaloo = resolveMatchHeaderStatus({
    match: { status: 'live', score: { overs: '1.2' } },
    isCompleted: false,
    isInningsBreak: false,
    isLive: true,
    isMatchStarted: true,
    effectiveBallChaloo: true,
    displayedCallout: BALL_CHALOO_CALLOUT,
  });
  assert.equal(chaloo.label, 'BALL CHALOO');
  assert.equal(chaloo.kind, 'ball_chaloo');

  const cases = [
    ['0', 'NO RUN'],
    ['1', 'SINGLE'],
    ['2', 'DOUBLE'],
    ['3', 'TRIPLE'],
    ['4', 'FOUR'],
    ['6', 'SIX'],
    ['Wd', 'WIDE'],
    ['Nb', 'NO BALL'],
    ['Lb', 'LEG BYE'],
    ['B', 'BYE'],
    ['W', 'WICKET'],
  ];

  for (const [token, expected] of cases) {
    const callout = resolveCalloutFromToken(token);
    const status = resolveMatchHeaderStatus({
      match: { status: 'live', score: { overs: '2.3' } },
      isCompleted: false,
      isInningsBreak: false,
      isLive: true,
      isMatchStarted: true,
      effectiveBallChaloo: false,
      displayedCallout: callout,
    });
    assert.equal(status.label, expected, `Token ${token} should render ${expected} in header`);
    assert.equal(status.kind, 'ball_event');
  }
});

test('Dynamic header status: INNINGS BREAK overrides delivery & never shows CLOSED; CLOSED only when finished', async () => {
  const { resolveMatchHeaderStatus, resolveCalloutFromToken } = await loadFrontendHelpers();

  const brk = resolveMatchHeaderStatus({
    match: { status: 'live', score: { overs: '20.0', target: 185, isInningsBreak: true } },
    isCompleted: false,
    isInningsBreak: true,
    isLive: true,
    isMatchStarted: true,
    effectiveBallChaloo: true,
    displayedCallout: resolveCalloutFromToken('6'),
  });
  assert.equal(brk.label, 'INNINGS BREAK');
  assert.equal(brk.kind, 'innings_break');

  const done = resolveMatchHeaderStatus({
    match: { status: 'completed', winner: 'Adelaide Strikers' },
    isCompleted: true,
    isInningsBreak: false,
    isLive: false,
    isMatchStarted: true,
    effectiveBallChaloo: false,
    displayedCallout: resolveCalloutFromToken('1'),
  });
  assert.equal(done.label, 'CLOSED');
  assert.equal(done.kind, 'closed');
});
