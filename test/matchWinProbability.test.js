const test = require('node:test');
const assert = require('node:assert/strict');
const { computeLimitedOversWinProb, snapToBetfairTick } = require('../services/matchWinProbability');
const { parseRoanuzMatch } = require('../services/roanuzScoreService');

test('parseRoanuzMatch detects innings=2 during a limited-overs second-innings chase (a_1 after b_1)', () => {
  const mockMatch = {
    key: 'a-rz--cricket--test',
    format: 't20',
    status: 'started',
    play_status: 'in_play',
    teams: {
      a: { name: 'Sharjah Warriors' },
      b: { name: 'Gulf Giants' },
    },
    play: {
      overs_per_innings: 20,
      target: { runs: 204 },
      live: {
        innings: 'a_1',
        batting_team: 'a',
        bowling_team: 'b',
        score: { runs: 111, balls: 95, wickets: 7, run_rate: 7.01, overs: [15, 5] },
      },
      innings: {
        b_1: { score: { runs: 203, balls: 120 }, wickets: 6, is_completed: true },
        a_1: { score: { runs: 111, balls: 95 }, wickets: 7, is_completed: false },
      },
    },
  };

  const parsed = parseRoanuzMatch(mockMatch);
  assert.equal(parsed.innings, 2);
  assert.equal(parsed.target, 204);
  assert.equal(parsed.battingTeam, 'teamA');
  assert.equal(parsed.wickets, 7);
});

test('computeLimitedOversWinProb prices impossible/collapsed 2nd-innings T20 chases like Betfair Exchange (~1000 vs 1.01)', () => {
  // bpexch.org screenshot state: SW 89/7 (13.0) chasing 204 (115 needed off 42 balls)
  const r1 = computeLimitedOversWinProb(
    { teamA_runs: '89/7', teamB_runs: '203/6', overs: '13', wickets: 7, target: 204, remRuns: 115, remBalls: 42, battingTeam: 'teamA', innings: 2 },
    { format: 'T20', teamA: 'Sharjah Warriors', teamB: 'Gulf Giants' }
  );
  assert.ok(snapToBetfairTick(1 / r1.probA) >= 500, `Expected Sharjah odds >= 500 at 89/7 chasing 204, got ${snapToBetfairTick(1 / r1.probA)}`);
  assert.equal(snapToBetfairTick(1 / r1.probB), 1.01);

  // betproexchange screenshot state: SHA 111/7 (15.5) chasing 204 (93 needed off 25 balls)
  const r2 = computeLimitedOversWinProb(
    { teamA_runs: '111/7', teamB_runs: '203/6', overs: '15.5', wickets: 7, target: 204, remRuns: 93, remBalls: 25, battingTeam: 'teamA', innings: 2 },
    { format: 'T20', teamA: 'Sharjah Warriors', teamB: 'Gulf Giants' }
  );
  assert.equal(snapToBetfairTick(1 / r2.probA), 1000);
  assert.equal(snapToBetfairTick(1 / r2.probB), 1.01);

  // Near-completed state: SHA 131/8 (17.3) chasing 204 (73 needed off 15 balls)
  const r3 = computeLimitedOversWinProb(
    { teamA_runs: '131/8', teamB_runs: '203/6', overs: '17.3', wickets: 8, target: 204, remRuns: 73, remBalls: 15, battingTeam: 'teamA', innings: 2 },
    { format: 'T20', teamA: 'Sharjah Warriors', teamB: 'Gulf Giants' }
  );
  assert.equal(snapToBetfairTick(1 / r3.probA), 1000);
  assert.equal(snapToBetfairTick(1 / r3.probB), 1.01);
});

test('computeLimitedOversWinProb prices competitive chases and 1st innings realistically', () => {
  const tight = computeLimitedOversWinProb(
    { teamA_runs: '145/3', teamB_runs: '184/5', overs: '15', wickets: 3, target: 185, remRuns: 40, remBalls: 30, battingTeam: 'teamA', innings: 2 },
    { format: 'T20', teamA: 'Team A', teamB: 'Team B' }
  );
  const backA = snapToBetfairTick(1 / tight.probA);
  const backB = snapToBetfairTick(1 / tight.probB);
  assert.ok(backA > 1.05 && backA < 1.65, `Expected chasing fav 1.05..1.65, got ${backA}`);
  assert.ok(backB > 2.5 && backB < 8.0, `Expected bowling underdog 2.5..8.0, got ${backB}`);
});
