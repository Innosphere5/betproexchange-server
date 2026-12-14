const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { classifyBallEvent, getAudioClipForLabel } = require('../utils/ballEventClassifier');
const { parseRoanuzMatch } = require('../services/roanuzScoreService');

test('classifyBallEvent accurately classifies dot, single, double, triple, four, six, wicket, extras, and breaks', () => {
  const cases = [
    { badge: '0', label: 'NO RUN', speak: 'No run' },
    { badge: '•', label: 'NO RUN', speak: 'No run' },
    { badge: '1', label: 'SINGLE', speak: 'Single' },
    { badge: '2', label: 'DOUBLE', speak: 'Double' },
    { badge: '3', label: '3 RUNS', speak: 'Three runs' },
    { badge: '4', label: 'FOUR RUN', speak: 'Four runs' },
    { badge: '6', label: 'SIX', speak: 'Six' },
    { badge: 'W', label: 'WICKET', speak: 'Wicket' },
    { badge: 'Wd', label: 'WIDE', speak: 'Wide ball' },
    { badge: '2Wd', label: 'WIDE + 1', speak: 'Wide ball, 2 runs' },
    { badge: 'Nb', label: 'NO BALL', speak: 'No ball' },
    { badge: 'Lb', label: 'LEG BYE', speak: 'Leg bye' },
    { badge: 'B', label: 'BYE', speak: 'Bye' },
  ];

  for (const tc of cases) {
    const res = classifyBallEvent({
      badge: tc.badge,
      thisOver: [tc.badge],
      currentRuns: 36,
      currentWickets: 0,
      currentOvers: '3.3',
      innings: 1,
    });
    assert.equal(res.label, tc.label);
    assert.equal(res.speakText, tc.speak);
    assert.ok(res.ballKey.includes('balls:21'));
  }

  // Canonical key treats "8" and "8.0" identically so completed overs never double-fire
  const k1 = classifyBallEvent({ badge: '0', thisOver: ['1', '1', '1', '4', '0', '0'], currentRuns: 81, currentWickets: 0, currentOvers: '8', innings: 1 });
  const k2 = classifyBallEvent({ badge: '0', thisOver: ['1', '1', '1', '4', '0', '0'], currentRuns: 81, currentWickets: 0, currentOvers: '8.0', innings: 1 });
  assert.equal(k1.ballKey, k2.ballKey);

  // Score-delta fallback when thisOver hasn't arrived yet
  const deltaFour = classifyBallEvent({
    prevRuns: 36,
    prevWickets: 0,
    prevOvers: '3.3',
    currentRuns: 40,
    currentWickets: 0,
    currentOvers: '3.4',
    innings: 1,
  });
  assert.equal(deltaFour.label, 'FOUR RUN');
  assert.equal(deltaFour.speakText, 'Four runs');

  const deltaOut = classifyBallEvent({
    prevRuns: 40,
    prevWickets: 0,
    prevOvers: '3.4',
    currentRuns: 40,
    currentWickets: 1,
    currentOvers: '3.5',
    innings: 1,
  });
  assert.equal(deltaOut.label, 'WICKET');

  const brk = classifyBallEvent({
    statusText: 'Innings Break',
    innings: 1,
  });
  assert.equal(brk.label, 'INNINGS BREAK');
  assert.equal(brk.speakText, 'Innings break');
});

test('parseRoanuzMatch prefers fresher recent_overs_repr when ballByBall lags and keeps This Over chronological', () => {
  const baseMatchData = {
    key: 'rz_ball_test_1',
    format: 't20',
    status: 'started',
    play_status: 'in_play',
    teams: {
      a: { name: 'Abu Dhabi Knight Riders', code: 'ADKR' },
      b: { name: 'Dubai Capitals', code: 'DC' },
    },
    tournament: { name: 'ILT20' },
    play: {
      innings_order: ['a_1'],
      innings: {
        a_1: { score: { runs: 81 }, wickets: 0, overs: [8, 0] },
      },
      live: {
        batting_team: 'a',
        innings: 'a_1',
        score: { runs: 81, wickets: 0, overs: [8, 0], run_rate: 10.12 },
        recent_overs_repr: [
          { overnumber: 7, ball_repr: ['r1', 'r1', 'r1', 'b4', 'r0', 'r0'] },
        ],
      },
    },
  };

  // Fallback when ballByBall has only 5 balls while recent_overs_repr already has all 6 balls
  const laggedBbb = {
    data: {
      over: {
        index: { innings: 'a_1', over_number: 8 },
        balls: [
          { key: 'b5', overs: [7, 5], repr: 'r0', batsman: { runs: 0 }, team_score: { runs: 0 } },
          { key: 'b1', overs: [7, 1], repr: 'r1', batsman: { runs: 1 }, team_score: { runs: 1 } },
          { key: 'b4', overs: [7, 4], repr: 'b4', batsman: { runs: 4, is_four: true }, team_score: { runs: 4 } },
          { key: 'b2', overs: [7, 2], repr: 'r1', batsman: { runs: 1 }, team_score: { runs: 1 } },
          { key: 'b3', overs: [7, 3], repr: 'r1', batsman: { runs: 1 }, team_score: { runs: 1 } },
        ],
      },
    },
  };

  const parsedReprAhead = parseRoanuzMatch(baseMatchData, laggedBbb);
  assert.deepEqual(parsedReprAhead.thisOver, ['1', '1', '1', '4', '0', '0']);
  assert.equal(parsedReprAhead.lastBallEvent, 'NO RUN');
  assert.equal(parsedReprAhead.lastBallSpeakText, 'No run');

  // Primary via ballByBall (8.1 -> 4 -> FOUR RUN), shuffled input sorted chronologically
  const nextMatchData = {
    ...baseMatchData,
    play: {
      ...baseMatchData.play,
      innings: { a_1: { score: { runs: 85 }, wickets: 0, overs: [8, 1] } },
      live: {
        ...baseMatchData.play.live,
        score: { runs: 85, wickets: 0, overs: [8, 1], run_rate: 10.41 },
        recent_overs_repr: [{ overnumber: 8, ball_repr: ['b4'] }],
      },
    },
  };
  const bbb = {
    data: {
      over: {
        index: { innings: 'a_1', over_number: 9 },
        balls: [
          { key: '90', overs: [8, 1], repr: 'b4', batsman: { runs: 4, is_four: true }, team_score: { runs: 4 }, comment: 'Four runs through covers' },
        ],
      },
    },
  };
  const parsedBbb = parseRoanuzMatch(nextMatchData, bbb);
  assert.deepEqual(parsedBbb.thisOver, ['4']);
  assert.equal(parsedBbb.lastBallEvent, 'FOUR RUN');
  assert.equal(parsedBbb.lastBallSpeakText, 'Four runs');
  assert.notEqual(parsedBbb.lastBallKey, parsedReprAhead.lastBallKey);
});

test('getAudioClipForLabel and pre-generated human male MP3 clips cover every ball event including BALL CHALOO!!', () => {
  const audioDir = path.join(__dirname, '..', 'public', 'audio', 'commentary');
  const expected = [
    ['BALL CHALOO!!', 'ball-chaloo'],
    ['NO RUN', 'no-run'],
    ['SINGLE', 'single'],
    ['DOUBLE', 'double'],
    ['3 RUNS', 'three-runs'],
    ['FOUR RUN', 'four-run'],
    ['5 RUNS', 'five-runs'],
    ['SIX', 'six'],
    ['WICKET', 'wicket'],
    ['WIDE', 'wide'],
    ['WIDE + 1', 'wide'],
    ['NO BALL', 'no-ball'],
    ['LEG BYE', 'leg-bye'],
    ['BYE', 'bye'],
    ['OVER', 'over'],
    ['INNINGS BREAK', 'innings-break'],
  ];

  for (const [label, clip] of expected) {
    assert.equal(getAudioClipForLabel(label), clip);
    const mp3Path = path.join(audioDir, `${clip}.mp3`);
    assert.ok(fs.existsSync(mp3Path), `Missing MP3 clip: ${mp3Path}`);
    assert.ok(fs.statSync(mp3Path).size > 1000, `Empty MP3 clip: ${mp3Path}`);
  }
});
