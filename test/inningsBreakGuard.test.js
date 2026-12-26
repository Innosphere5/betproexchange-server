'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateMatchCompletion } = require('../services/statusService');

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
