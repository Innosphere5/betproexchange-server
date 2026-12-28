'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateMatchCompletion } = require('../services/statusService');
const { parseRoanuzMatch } = require('../services/roanuzScoreService');

test('evaluateMatchCompletion NEVER marks a T20 match completed during 1st-to-2nd innings break', () => {
  const now = new Date('2026-12-26T08:42:04.000Z');
  const match = {
    matchId: 'id2700247874770674',
    teamA: 'Sydney Sixers',
    teamB: 'Brisbane Heat',
    league: 'Big Bash League',
    format: 'T20',
    status: 'live',
    marketStatus: 'OPEN',
    backOddsA: 2.0,
    backOddsB: 1.98,
    startTime: new Date('2026-12-26T07:05:00.000Z'),
    score: {
      teamA_runs: '169/7',
      teamB_runs: '0/0',
      teamA_wickets: 7,
      teamB_wickets: 0,
      overs: 'Final',
      target: 170,
      remRuns: 1,
      remBalls: 0,
      innings: 1,
      battingTeam: 'teamA',
      statusText: 'Target 170 runs',
    },
  };

  const res = evaluateMatchCompletion(match, now);
  assert.equal(res.isCompleted, false, 'Innings break with teamB=0/0 must stay LIVE');
});

test('evaluateMatchCompletion NEVER marks Sydney Thunder v Melbourne Renegades completed at innings break even when statusText says Finished', () => {
  const now = new Date('2026-12-27T10:00:00.000Z');
  const match = {
    matchId: 'id_st_mr_break',
    teamA: 'Sydney Thunder',
    teamB: 'Melbourne Renegades',
    league: 'Big Bash League',
    format: 'T20',
    status: 'live',
    marketStatus: 'CLOSED',
    startTime: new Date('2026-12-27T08:15:00.000Z'), // 105 mins elapsed
    score: {
      teamA_runs: '176/6',
      teamB_runs: '0/0',
      teamA_wickets: 6,
      teamB_wickets: 0,
      overs: 'Final',
      target: 177,
      remRuns: 177,
      remBalls: 120,
      innings: 2,
      battingTeam: 'teamB',
      statusText: 'Finished',
    },
  };

  const res = evaluateMatchCompletion(match, now);
  assert.equal(res.isCompleted, false, 'One-sided target=177 innings break must NEVER be completed');
});

test('parseRoanuzMatch keeps innings_break LIVE with INNINGS BREAK statusText even if upstream flags status=completed without winner', () => {
  const rawMatch = {
    key: 'a-rz--cricket--st_mr_break',
    name: 'Sydney Thunder v Melbourne Renegades',
    format: 't20',
    status: 'completed',
    play_status: 'innings_break',
    tournament: { name: 'Big Bash League' },
    teams: {
      a: { key: 'st', name: 'Sydney Thunder', code: 'THU' },
      b: { key: 'mr', name: 'Melbourne Renegades', code: 'REN' },
    },
    play: {
      first_batting: 'a',
      innings_order: ['a_1', 'b_1'],
      target: { runs: 177 },
      innings: {
        a_1: { index: 'a_1', wickets: 6, is_completed: true, score: { runs: 176, balls: 120 }, overs: [20, 0] },
        b_1: { index: 'b_1', wickets: 0, is_completed: false, score: { runs: 0, balls: 0 }, overs: [0, 0] },
      },
      live: {
        innings: 'a_1',
        batting_team: 'a',
        bowling_team: 'b',
        score: { runs: 176, balls: 120, overs: [20, 0], run_rate: 8.8 },
      },
    },
  };

  const parsed = parseRoanuzMatch(rawMatch, null, null, null);
  assert.equal(parsed.status, 'live');
  assert.equal(parsed.winner, null);
  assert.equal(parsed.statusText, 'INNINGS BREAK');
  assert.equal(parsed.battingTeam, 'teamB');
  assert.equal(parsed.target, 177);
});

test('evaluateMatchCompletion marks a T20 match completed once 2nd innings chase finishes', () => {
  const now = new Date('2026-12-26T10:30:00.000Z');
  const chased = {
    matchId: 'id_t20_done',
    teamA: 'Sydney Sixers',
    teamB: 'Brisbane Heat',
    league: 'Big Bash League',
    format: 'T20',
    status: 'live',
    marketStatus: 'CLOSED',
    startTime: new Date('2026-12-26T07:05:00.000Z'),
    score: {
      teamA_runs: '169/7',
      teamB_runs: '170/4',
      teamA_wickets: 7,
      teamB_wickets: 4,
      overs: '19.2',
      target: 170,
      remRuns: 0,
      remBalls: 4,
      innings: 2,
      battingTeam: 'teamB',
      statusText: 'Live',
    },
  };

  const res = evaluateMatchCompletion(chased, now);
  assert.equal(res.isCompleted, true);
  assert.equal(res.winner, 'Brisbane Heat');
});

test('evaluateMatchCompletion NEVER marks India v Sri Lanka completed at 1st-innings break (259/6 vs 0/0, remBalls=0)', () => {
  const now = new Date('2026-12-27T15:18:00.000Z');
  const match = {
    matchId: 'id2702168471136062',
    teamA: 'India',
    teamB: 'Sri Lanka',
    league: 'T20I',
    format: 'T20',
    status: 'live',
    marketStatus: 'CLOSED',
    startTime: new Date('2026-12-27T13:30:00.000Z'),
    score: {
      teamA_runs: '259/6',
      teamB_runs: '0/0',
      teamA_wickets: 6,
      teamB_wickets: 0,
      overs: 'Final',
      target: 260,
      remRuns: 1,
      remBalls: 0,
      innings: 1,
      battingTeam: 'teamA',
      statusText: 'Target 260 runs',
    },
  };

  const res = evaluateMatchCompletion(match, now);
  assert.equal(res.isCompleted, false, 'India v Sri Lanka 1st-innings break must NEVER be completed');
});

test('parseRoanuzMatch keeps generic break/interval play_status LIVE even if upstream sends status=completed', () => {
  const rawMatch = {
    key: 'a-rz--cricket--ind_sl_break',
    name: 'India v Sri Lanka',
    format: 't20',
    status: 'completed',
    play_status: 'interval',
    tournament: { name: 'T20 International' },
    teams: {
      a: { key: 'ind', name: 'India', code: 'IND' },
      b: { key: 'sl', name: 'Sri Lanka', code: 'SL' },
    },
    play: {
      first_batting: 'a',
      innings_order: ['a_1', 'b_1'],
      target: { runs: 260 },
      innings: {
        a_1: { index: 'a_1', wickets: 6, is_completed: true, score: { runs: 259, balls: 120 }, overs: [20, 0] },
        b_1: { index: 'b_1', wickets: 0, is_completed: false, score: { runs: 0, balls: 0 }, overs: [0, 0] },
      },
      live: {
        innings: 'a_1',
        batting_team: 'a',
        bowling_team: 'b',
        score: { runs: 259, balls: 120, overs: [20, 0], run_rate: 12.95 },
      },
    },
  };

  const parsed = parseRoanuzMatch(rawMatch, null, null, null);
  assert.equal(parsed.status, 'live');
  assert.equal(parsed.winner, null);
  assert.equal(parsed.statusText, 'INNINGS BREAK');
  assert.equal(parsed.battingTeam, 'teamB');
  assert.equal(parsed.target, 260);
});

test('calculateMatchExposureBooks excludes OPEN, open, unmatched, and pending bets from P/L', () => {
  const { calculateMatchExposureBooks } = require('../services/matchBetsHelper');
  const calc = calculateMatchExposureBooks({
    betList: [
      { runner: 'India', stake: 4000, odds: 1.09, type: 'back', marketType: 'match_odds', status: 'MATCHED' },
      { runner: 'India', stake: 3000, odds: 1.10, type: 'back', marketType: 'match_odds', status: 'OPEN' },
      { runner: 'India', stake: 2000, odds: 1.12, type: 'back', marketType: 'match_odds', status: 'open' },
      { runner: 'India', stake: 1500, odds: 1.15, type: 'back', marketType: 'match_odds', status: 'unmatched' },
      { runner: 'India', stake: 1000, odds: 1.20, type: 'back', marketType: 'match_odds', status: 'pending' },
    ],
    teamA: 'India',
    teamB: 'Sri Lanka',
    isTestMatch: false,
    isAdminPerspective: false,
  });

  assert.equal(calc.expMap['India'], 360);
  assert.equal(calc.expMap['Sri Lanka'], -4000);
});

test('Universal innings break works for T10, ODI, T20, and TEST — and clears once next innings starts', () => {
  const { isMatchInInningsBreak } = require('../services/statusService');

  // 1. T10 1st-innings break (even without explicit play_status)
  const t10Break = parseRoanuzMatch({
    key: 'a-rz--t10-break',
    name: 'Team A v Team B',
    format: 't10',
    status: 'completed',
    play_status: 'in_play',
    teams: { a: { key: 'a', name: 'Team A' }, b: { key: 'b', name: 'Team B' } },
    play: {
      first_batting: 'a',
      innings_order: ['a_1', 'b_1'],
      target: { runs: 112 },
      innings: {
        a_1: { index: 'a_1', wickets: 4, is_completed: true, score: { runs: 111, balls: 60 }, overs: [10, 0] },
        b_1: { index: 'b_1', wickets: 0, is_completed: false, score: { runs: 0, balls: 0 }, overs: [0, 0] },
      },
      live: { innings: 'a_1', batting_team: 'a', bowling_team: 'b', score: { runs: 111, balls: 60, overs: [10, 0] } },
    },
  }, null, null, null);
  assert.equal(t10Break.status, 'live');
  assert.equal(t10Break.winner, null);
  assert.equal(t10Break.isInningsBreak, true);
  assert.equal(t10Break.statusText, 'INNINGS BREAK');
  assert.equal(isMatchInInningsBreak({ status: 'completed', winner: 'Team A', score: t10Break }), true);

  // 2. ODI 1st-innings break -> 2nd innings starts -> clears automatically
  const odiBreak = parseRoanuzMatch({
    key: 'a-rz--odi-break',
    name: 'India v Australia',
    format: 'oneday',
    status: 'live',
    play_status: 'innings_break',
    teams: { a: { key: 'a', name: 'India' }, b: { key: 'b', name: 'Australia' } },
    play: {
      first_batting: 'a',
      innings_order: ['a_1', 'b_1'],
      target: { runs: 301 },
      innings: {
        a_1: { index: 'a_1', wickets: 8, is_completed: true, score: { runs: 300, balls: 300 }, overs: [50, 0] },
        b_1: { index: 'b_1', wickets: 0, is_completed: false, score: { runs: 0, balls: 0 }, overs: [0, 0] },
      },
      live: { innings: 'a_1', batting_team: 'a', bowling_team: 'b', score: { runs: 300, balls: 300, overs: [50, 0] } },
    },
  }, null, null, null);
  assert.equal(odiBreak.isInningsBreak, true);
  assert.equal(odiBreak.statusText, 'INNINGS BREAK');
  assert.equal(odiBreak.status, 'live');

  const odiSecondStarted = parseRoanuzMatch({
    key: 'a-rz--odi-break',
    name: 'India v Australia',
    format: 'oneday',
    status: 'live',
    play_status: 'in_play',
    teams: { a: { key: 'a', name: 'India' }, b: { key: 'b', name: 'Australia' } },
    play: {
      first_batting: 'a',
      innings_order: ['a_1', 'b_1'],
      target: { runs: 301 },
      innings: {
        a_1: { index: 'a_1', wickets: 8, is_completed: true, score: { runs: 300, balls: 300 }, overs: [50, 0] },
        b_1: { index: 'b_1', wickets: 0, is_completed: false, score: { runs: 4, balls: 1 }, overs: [0, 1] },
      },
      live: { innings: 'b_1', batting_team: 'b', bowling_team: 'a', score: { runs: 4, balls: 1, overs: [0, 1] } },
    },
  }, null, null, null);
  assert.equal(odiSecondStarted.isInningsBreak, false);
  assert.equal(odiSecondStarted.statusText, 'Live');
  assert.equal(odiSecondStarted.battingTeam, 'teamB');

  // 3. Test match 1st-innings break (no target yet, innings 2 hasn't started)
  const testBreak = parseRoanuzMatch({
    key: 'a-rz--test-break',
    name: 'England v India',
    format: 'test',
    status: 'live',
    play_status: 'in_play',
    teams: { a: { key: 'a', name: 'England' }, b: { key: 'b', name: 'India' } },
    play: {
      first_batting: 'a',
      innings_order: ['a_1', 'b_1', 'a_2', 'b_2'],
      innings: {
        a_1: { index: 'a_1', wickets: 10, is_completed: true, score: { runs: 345, balls: 540 }, overs: [90, 0] },
      },
      live: { innings: 'a_1', batting_team: 'a', bowling_team: 'b', score: { runs: 345, balls: 540, overs: [90, 0] } },
    },
  }, null, null, null);
  assert.equal(testBreak.format, 'TEST');
  assert.equal(testBreak.status, 'live');
  assert.equal(testBreak.winner, null);
  assert.equal(testBreak.isInningsBreak, true);
  assert.equal(testBreak.statusText, 'INNINGS BREAK');

  // 4. Test match 2nd innings starts -> clears break automatically
  const testResumed = parseRoanuzMatch({
    key: 'a-rz--test-break',
    name: 'England v India',
    format: 'test',
    status: 'live',
    play_status: 'in_play',
    teams: { a: { key: 'a', name: 'England' }, b: { key: 'b', name: 'India' } },
    play: {
      first_batting: 'a',
      innings_order: ['a_1', 'b_1', 'a_2', 'b_2'],
      innings: {
        a_1: { index: 'a_1', wickets: 10, is_completed: true, score: { runs: 345, balls: 540 }, overs: [90, 0] },
        b_1: { index: 'b_1', wickets: 0, is_completed: false, score: { runs: 2, balls: 6 }, overs: [1, 0] },
      },
      live: { innings: 'b_1', batting_team: 'b', bowling_team: 'a', score: { runs: 2, balls: 6, overs: [1, 0] } },
    },
  }, null, null, null);
  assert.equal(testResumed.isInningsBreak, false);
  assert.equal(testResumed.statusText, 'Live');

  // 5. Real finished match (both teams batted, winner set) is NOT an innings break
  assert.equal(isMatchInInningsBreak({
    status: 'completed',
    winner: 'India',
    score: { teamA_runs: '259/6', teamB_runs: '180/10', target: 260, overs: 'Final', isInningsBreak: false, statusText: 'India won by 79 runs' },
  }), false);
});
