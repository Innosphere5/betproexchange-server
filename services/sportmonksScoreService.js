const Match = require('../models/Match');
const sportmonksClient = require('./sportmonksClient');
const poolClient = require('./sportmonksPoolClient');
const redisCache = require('./upstashRedisCache');
const { classifyBallEvent, getAudioClipForLabel } = require('../utils/ballEventClassifier');

const lastEmittedSportmonksBallKeys = new Map();

/**
 * Normalizes team names for fuzzy matching between odds providers and Sportmonks.
 * Strips gender suffixes (W, Women) so "Perth Scorchers W" matches "Perth Scorchers".
 */
const normalizeTeamName = (name) => {
  if (!name) return '';
  let n = name.toLowerCase().trim();
  n = n.replace(/\bwomen\b/g, '');
  n = n.replace(/\bw\b/g, '');  // strips trailing "W" gender suffix
  n = n.replace(/\bteam\b/g, '');
  n = n.replace(/\bcricket\b/g, '');
  n = n.replace(/\bnational\b/g, '');
  n = n.replace(/\bmen\b/g, '');
  n = n.replace(/\bxi\b/g, '');
  n = n.replace(/[^a-z0-9]/g, '');

  const aliases = {
    australia: 'aus', england: 'eng', southafrica: 'sa', bangladesh: 'ban',
    pakistan: 'pak', srilanka: 'sl', india: 'ind', newzealand: 'nz',
    westindies: 'wi', afghanistan: 'afg', zimbabwe: 'zim', ireland: 'ire',
    netherlands: 'ned', scotland: 'sco',
    royalchallengers: 'rcb', bengaluru: 'rcb', bangalore: 'rcb',
    lucknow: 'lsg', sunrisers: 'srh', hyderabad: 'srh',
    mumbaiindians: 'mi', mumbai: 'mi', chennaisuperkings: 'csk',
    chennai: 'csk', delhicapitals: 'dc', delhi: 'dc',
    rajasthanroyals: 'rr', rajasthan: 'rr', gujarattitans: 'gt',
    gujarat: 'gt', kolkataknightriders: 'kkr', kolkata: 'kkr',
    punjabkings: 'pbks', kingsxi: 'pbks', punjab: 'pbks',
    // WBBL team aliases — Perth Scorchers W → perthscorchers
    perthscorchers: 'perthscorchers',
    sydneythunder: 'sydneythunder',
    sydneysixers: 'sydneysixers',
    melbournereneg: 'melbournerenegades',
    melbournerenegades: 'melbournerenegades',
    melbournestars: 'melbournestars',
    brisbaneheat: 'brisbaneheat',
    brisbanefire: 'brisbaneheat',
    hobarthurricanes: 'hobarthurricanes',
    adelaidestrikers: 'adelaidestrikers'
  };

  for (const [key, value] of Object.entries(aliases)) {
    if (n.includes(key)) return value;
  }
  return n;
};

/**
 * Format a ball object into standard cricket notation
 */
function formatBallBadge(ball) {
  if (!ball || !ball.score) return '0';
  const sc = ball.score;
  if (sc.is_wicket || sc.out) return 'W';
  if (sc.six) return '6';
  if (sc.four) return '4';
  if (sc.noball || (sc.name && sc.name.toLowerCase().includes('no ball'))) {
    return sc.runs > 1 ? `${sc.runs}Nb` : 'Nb';
  }
  if (sc.noball_runs > 0) return `${sc.noball_runs}Nb`;
  if (sc.bye > 0) return String(sc.bye);
  if (sc.leg_bye > 0) return `${sc.leg_bye}Lb`;
  if (sc.name && sc.name.toLowerCase().includes('wide')) {
    return sc.runs > 1 ? `${sc.runs}Wd` : 'Wd';
  }
  return String(sc.runs ?? 0);
}

/**
 * Comprehensive parser for Sportmonks Cricket v2.0 fixture.
 * Produces full payload parity with Roanuz (prevOver, inningsStats, Test multi-innings,
 * format, and strict Test-match Stumps / break protection).
 */
function parseSportmonksFixture(fixture, matchInDb = null) {
  if (!fixture) return null;

  const localTeamId = fixture.localteam_id;
  const visitorTeamId = fixture.visitorteam_id;
  const localTeamName = fixture.localteam?.name || 'Team 1';
  const visitorTeamName = fixture.visitorteam?.name || 'Team 2';

  // Determine correct mapping of teamA / teamB against matchInDb if provided
  let teamA_id = localTeamId;
  let teamB_id = visitorTeamId;
  let teamAName = localTeamName;
  let teamBName = visitorTeamName;

  if (matchInDb && matchInDb.teamA && matchInDb.teamB) {
    const normCandA = normalizeTeamName(matchInDb.teamA);
    const normCandB = normalizeTeamName(matchInDb.teamB);
    const normLocal = normalizeTeamName(localTeamName);
    const normVisitor = normalizeTeamName(visitorTeamName);

    if ((normCandA === normVisitor || normCandB === normLocal) && normCandA !== normLocal) {
      teamA_id = visitorTeamId;
      teamB_id = localTeamId;
      teamAName = visitorTeamName;
      teamBName = localTeamName;
    }
  }

  const runsList = [...(fixture.runs || [])].sort(
    (a, b) => ((Number(a.inning) || 0) - (Number(b.inning) || 0)) || ((Number(a.id) || 0) - (Number(b.id) || 0))
  );
  // Separate runs by team ID
  const runsA = runsList.filter(r => r.team_id === teamA_id);
  const runsB = runsList.filter(r => r.team_id === teamB_id);

  const runsA_1 = runsA[0] || null;
  const runsA_2 = runsA[1] || null;
  const runsB_1 = runsB[0] || null;
  const runsB_2 = runsB[1] || null;

  const runsA_latest = runsA.length > 0 ? runsA[runsA.length - 1] : null;
  const runsB_latest = runsB.length > 0 ? runsB[runsB.length - 1] : null;

  const teamA_score = runsA_latest ? (runsA_latest.score ?? 0) : 0;
  const teamA_wickets = runsA_latest ? (runsA_latest.wickets ?? 0) : 0;
  const teamA_overs = runsA_latest ? Number(runsA_latest.overs ?? 0) : 0.0;

  const teamB_score = runsB_latest ? (runsB_latest.score ?? 0) : 0;
  const teamB_wickets = runsB_latest ? (runsB_latest.wickets ?? 0) : 0;
  const teamB_overs = runsB_latest ? Number(runsB_latest.overs ?? 0) : 0.0;

  // Format multi-innings Test scores cleanly as "356 & 105/3" when 2nd innings exists
  const teamA_runs = runsA_2
    ? `${runsA_1.score ?? 0} & ${runsA_2.score ?? 0}/${runsA_2.wickets ?? 0}`
    : (runsA_1 ? `${runsA_1.score ?? 0}/${runsA_1.wickets ?? 0}` : '0/0');
  const teamB_runs = runsB_2
    ? `${runsB_1.score ?? 0} & ${runsB_2.score ?? 0}/${runsB_2.wickets ?? 0}`
    : (runsB_1 ? `${runsB_1.score ?? 0}/${runsB_1.wickets ?? 0}` : '0/0');

  // Detect format cleanly (TEST / ODI / T10 / T20)
  const rawType = String(fixture.type || '').toLowerCase();
  const leagueStr = String(fixture.league?.name || matchInDb?.league || '').toLowerCase();
  const ballsList = fixture.balls || [];
  const hasTestInnings =
    runsA.length > 1 ||
    runsB.length > 1 ||
    runsList.length > 2 ||
    ballsList.some(b => b.scoreboard === 'S3' || b.scoreboard === 'S4');
  const isTestFmt =
    Boolean(matchInDb?.isTestMatch) ||
    String(matchInDb?.format || '').toUpperCase() === 'TEST' ||
    hasTestInnings ||
    /\btest\b|first[- ]?class|ranji|sheffield|county\s+championship|plunket|4[- ]?day/i.test(`${rawType} ${leagueStr}`);

  const detectedFormat = isTestFmt
    ? 'TEST'
    : (rawType.includes('odi') || rawType.includes('one day') || rawType.includes('list a') || /\bodi\b/i.test(leagueStr))
      ? 'ODI'
      : (rawType.includes('t10') || /\bt10\b/i.test(leagueStr))
        ? 'T10'
        : 'T20';

  // Determine current active batting team from active batsmen or latest inning state
  const battingList = fixture.batting || [];
  const activeBatsman = battingList.find(b => b.active === true);
  const totalInningsCount = runsList.length || 1;

  let currentInnings = 1;
  let battingTeam = 'teamA';
  let battingTeamName = teamAName;
  let bowlingTeamName = teamBName;
  let currentOvers = teamA_overs;
  let currentWickets = teamA_wickets;
  let currentScore = teamA_score;

  if (activeBatsman) {
    if (activeBatsman.team_id === teamB_id) {
      battingTeam = 'teamB';
      battingTeamName = teamBName;
      bowlingTeamName = teamAName;
      currentOvers = teamB_overs;
      currentWickets = teamB_wickets;
      currentScore = teamB_score;
    } else {
      battingTeam = 'teamA';
      battingTeamName = teamAName;
      bowlingTeamName = teamBName;
      currentOvers = teamA_overs;
      currentWickets = teamA_wickets;
      currentScore = teamA_score;
    }
    currentInnings = Math.max(1, totalInningsCount);
  } else if (runsList.length > 0) {
    const lastRun = runsList[runsList.length - 1];
    if (lastRun && lastRun.team_id === teamB_id) {
      battingTeam = 'teamB';
      battingTeamName = teamBName;
      bowlingTeamName = teamAName;
      currentOvers = teamB_overs;
      currentWickets = teamB_wickets;
      currentScore = teamB_score;
    }
    currentInnings = Math.max(1, totalInningsCount);
  }

  const activeTeamId = battingTeam === 'teamB' ? teamB_id : teamA_id;

  // Target calculation (guard against fake targets during Test 1st/2nd/3rd innings)
  let target = 0;
  if (fixture.rpc_target && Number(fixture.rpc_target) > 0) {
    target = Number(fixture.rpc_target);
  } else if (fixture.note && /target\s+(\d+)/i.test(fixture.note)) {
    target = parseInt(fixture.note.match(/target\s+(\d+)/i)[1], 10);
  } else if (detectedFormat !== 'TEST' && (currentInnings === 2 || fixture.status === 'Innings Break' || fixture.status === '2nd Innings')) {
    const firstInnScore = battingTeam === 'teamB' ? teamA_score : teamB_score;
    if (firstInnScore > 0) {
      target = firstInnScore + 1;
    }
  } else if (detectedFormat === 'TEST' && currentInnings >= 4) {
    const teamTotalA = (runsA_1?.score || 0) + (runsA_2?.score || 0);
    const teamTotalB = (runsB_1?.score || 0) + (runsB_2?.score || 0);
    const otherBeforeCurrent = battingTeam === 'teamB'
      ? teamTotalA - (runsB_1?.score || 0)
      : teamTotalB - (runsA_1?.score || 0);
    if (otherBeforeCurrent >= 0) {
      target = otherBeforeCurrent + 1;
    }
  }

  // Format determination (max overs)
  const oversPerInnings = detectedFormat === 'ODI' ? 50 : detectedFormat === 'T10' ? 10 : detectedFormat === 'TEST' ? 90 : 20;
  const totalOversMax = detectedFormat === 'TEST'
    ? 90
    : (fixture.total_overs_played || oversPerInnings);
  const totalBallsMax = totalOversMax * 6;

  // CRR
  const oversWhole = Math.floor(currentOvers);
  const oversBalls = Math.round((currentOvers % 1) * 10);
  const oversFraction = oversWhole + (oversBalls / 6);

  let runRate = "0.00";
  if (oversFraction > 0) {
    runRate = (currentScore / oversFraction).toFixed(2);
  }

  // RRR and remaining balls/runs
  let remRuns = 0;
  let remBalls = 0;
  let reqRunRate = "0.00";

  if (target > 0) {
    remRuns = Math.max(0, target - currentScore);
    if (detectedFormat !== 'TEST') {
      const innBalls = Math.floor(currentOvers) * 6 + Math.round((currentOvers % 1) * 10);
      remBalls = Math.max(0, totalBallsMax - innBalls);
      if (remBalls > 0 && remRuns > 0) {
        reqRunRate = ((remRuns / remBalls) * 6).toFixed(2);
      }
    }
  }

  // Ball-by-ball thisOver & prevOver calculation (full BroadcastScorecard parity)
  let thisOver = [];
  let prevOver = [];
  let lastBallText = '';
  let newestBallObj = null;
  let activeBalls = [];

  if (ballsList.length > 0) {
    const inferredBoard = `S${Math.min(4, Math.max(1, currentInnings))}`;
    const sortedAllBalls = [...ballsList].sort(
      (a, b) => ((Number(a.ball) || 0) - (Number(b.ball) || 0)) || ((Number(a.id) || 0) - (Number(b.id) || 0))
    );
    const innBalls = sortedAllBalls.filter(b => !b.scoreboard || b.scoreboard === inferredBoard);
    activeBalls = innBalls.length > 0 ? innBalls : sortedAllBalls;

    const latestBallObj = activeBalls[activeBalls.length - 1];
    if (latestBallObj) {
      const currentOverIndex = Math.floor(Number(latestBallObj.ball) || 0);

      const ballsInOver = activeBalls
        .filter(b => Math.floor(Number(b.ball) || 0) === currentOverIndex)
        .sort((a, b) => (Number(a.ball) - Number(b.ball)) || ((Number(a.id) || 0) - (Number(b.id) || 0)));
      thisOver = ballsInOver.map(formatBallBadge).slice(-6);

      if (currentOverIndex > 0) {
        const prevBallsInOver = activeBalls
          .filter(b => Math.floor(Number(b.ball) || 0) === currentOverIndex - 1)
          .sort((a, b) => (Number(a.ball) - Number(b.ball)) || ((Number(a.id) || 0) - (Number(b.id) || 0)));
        prevOver = prevBallsInOver.map(formatBallBadge).slice(-6);
      }

      const newestBall = ballsInOver[ballsInOver.length - 1] || latestBallObj;
      newestBallObj = newestBall;
      const bowlerName = newestBall.bowler?.fullname || newestBall.bowler?.lastname || 'Bowler';
      const batsmanName = newestBall.batsman?.fullname || newestBall.batsman?.lastname || 'Batsman';
      const actionName = newestBall.score?.name || `${newestBall.score?.runs || 0} Runs`;
      lastBallText = `${newestBall.ball}: ${actionName} (${bowlerName} to ${batsmanName})`;
    }
  }

  // Active batsmen
  const batsmen = battingList.filter(b => b.active === true).map(b => ({
    id: b.player_id,
    name: b.batsman?.fullname || 'Batsman',
    runs: b.score ?? 0,
    balls: b.ball ?? 0,
    fours: b.four_x ?? 0,
    sixes: b.six_x ?? 0,
    strikeRate: b.rate ?? (b.ball > 0 ? Number(((b.score / b.ball) * 100).toFixed(1)) : 0)
  }));

  // Full innings boundary & extra totals for BroadcastScorecard parity
  const teamBattingRows = battingList.filter(b =>
    (!b.team_id || b.team_id === activeTeamId) &&
    (!b.scoreboard || b.scoreboard === `S${Math.min(4, Math.max(1, currentInnings))}`)
  );
  const battingRowsFours = teamBattingRows.reduce((s, b) => s + (Number(b.four_x) || 0), 0);
  const battingRowsSixes = teamBattingRows.reduce((s, b) => s + (Number(b.six_x) || 0), 0);
  const ballCountFours = activeBalls.reduce((s, b) => s + (b.score?.four ? 1 : 0), 0);
  const ballCountSixes = activeBalls.reduce((s, b) => s + (b.score?.six ? 1 : 0), 0);

  const scoreboardsList = Array.isArray(fixture.scoreboards) ? fixture.scoreboards : [];
  const activeExtraBoard = scoreboardsList.find(sb =>
    (sb.type === 'extra' || sb.type === 'extras') &&
    (!sb.team_id || sb.team_id === activeTeamId) &&
    (!sb.scoreboard || sb.scoreboard === `S${Math.min(4, Math.max(1, currentInnings))}`)
  );
  const extrasFromBoard = activeExtraBoard
    ? Number(activeExtraBoard.total ?? ((Number(activeExtraBoard.wide || 0) + Number(activeExtraBoard.noball_runs || 0) + Number(activeExtraBoard.bye || 0) + Number(activeExtraBoard.leg_bye || 0) + Number(activeExtraBoard.penalty || 0))))
    : null;
  const extrasFromBalls = activeBalls.reduce((s, b) => {
    const sc = b.score || {};
    if (sc.bye || sc.leg_bye || sc.noball_runs) {
      return s + Number(sc.bye || 0) + Number(sc.leg_bye || 0) + Number(sc.noball_runs || 0);
    }
    if (sc.name && /wide/i.test(sc.name)) return s + Math.max(1, Number(sc.runs || 1));
    return s;
  }, 0);

  // Real per-over cumulative run rates & exact wicket overs from Sportmonks ball-by-ball feed
  const smOverRateMap = new Map();
  const smWicketOvers = [];
  let cumRunsSm = 0;
  let cumLegalBallsSm = 0;
  for (const b of activeBalls) {
    const sc = b.score || {};
    cumRunsSm += Number(sc.runs || 0);
    const isLegal = b.ball != null && !sc.is_wide && !(sc.name && /wide|no\s*ball/i.test(sc.name));
    if (isLegal) cumLegalBallsSm += 1;
    const bOv = Number(b.ball);
    if (Number.isFinite(bOv) && cumLegalBallsSm > 0) {
      const crrAtBall = Number(((cumRunsSm * 6) / cumLegalBallsSm).toFixed(2));
      if (sc.is_wicket) {
        smWicketOvers.push({ over: bOv, crr: crrAtBall });
      }
      if (cumLegalBallsSm % 6 === 0 || b === activeBalls[activeBalls.length - 1]) {
        smOverRateMap.set(bOv, { over: bOv, crr: crrAtBall, runs: cumRunsSm });
      }
    }
  }

  const inningsStats = {
    fours: Math.max(battingRowsFours, ballCountFours),
    sixes: Math.max(battingRowsSixes, ballCountSixes),
    extras: extrasFromBoard !== null ? extrasFromBoard : extrasFromBalls,
    oversCount: currentOvers,
    overRates: Array.from(smOverRateMap.values()).sort((a, b) => a.over - b.over).slice(-60),
    wicketOvers: smWicketOvers.slice(-10),
  };

  // Active bowler
  const bowlingList = fixture.bowling || [];
  let activeBowlerObj = bowlingList.find(b => b.active === true);
  if (!activeBowlerObj && bowlingList.length > 0) {
    activeBowlerObj = bowlingList[bowlingList.length - 1];
  }

  let bowler = null;
  if (activeBowlerObj) {
    bowler = {
      id: activeBowlerObj.player_id,
      name: activeBowlerObj.bowler?.fullname || 'Bowler',
      overs: activeBowlerObj.overs ?? 0,
      maidens: activeBowlerObj.medians ?? 0,
      runs: activeBowlerObj.runs ?? 0,
      wickets: activeBowlerObj.wickets ?? 0,
      economy: activeBowlerObj.rate ?? 0
    };
  }

  // Strict Status Mapping with Test-Match Stumps / Tea / Lunch Protection
  const fixtureStatusNorm = String(fixture.status || '').toLowerCase().trim();
  const noteNorm = String(fixture.note || '').toLowerCase().trim();
  const isBreakOrPausedStatus =
    fixtureStatusNorm === 'stumps' ||
    fixtureStatusNorm === 'lunch' ||
    fixtureStatusNorm === 'tea' ||
    fixtureStatusNorm === 'dinner' ||
    fixtureStatusNorm === 'drinks' ||
    fixtureStatusNorm === 'rain' ||
    fixtureStatusNorm === 'bad light' ||
    fixtureStatusNorm === 'delayed' ||
    fixtureStatusNorm === 'int.' ||
    fixtureStatusNorm === 'innings break' ||
    /stumps|day\s*\d+\s*stumps|lunch|tea break|rain|bad light/i.test(noteNorm);

  const hasTerminalStatus =
    fixtureStatusNorm === 'finished' ||
    fixtureStatusNorm === 'completed' ||
    fixtureStatusNorm === 'ended' ||
    fixtureStatusNorm === 'aband.' ||
    fixtureStatusNorm === 'abandoned' ||
    fixtureStatusNorm === 'postp.' ||
    fixtureStatusNorm === 'result' ||
    fixtureStatusNorm === 'no result' ||
    fixtureStatusNorm === 'draw' ||
    fixtureStatusNorm === 'drawn';

  const hasTerminalResultNote = /\bwon\s+by\b|\bmatch\s+(?:drawn|tied|abandoned)\b|\bno\s+result\b/i.test(noteNorm);

  // For Test matches, fixture.live === false during Stumps / breaks must NEVER end the match
  const isApiFinished = detectedFormat === 'TEST'
    ? (Boolean(fixture.winner_team_id) || hasTerminalStatus || (hasTerminalResultNote && !isBreakOrPausedStatus))
    : (hasTerminalStatus || (fixture.live === false && !isBreakOrPausedStatus && fixtureStatusNorm !== 'ns' && fixtureStatusNorm !== '1st innings' && fixtureStatusNorm !== '2nd innings'));

  const isTargetChased = target > 0 && (detectedFormat !== 'TEST' || currentInnings >= 4) && (
    (battingTeam === 'teamB' && currentScore >= target) ||
    (battingTeam === 'teamA' && currentScore >= target)
  );

  const isAllOutInChase = target > 0 && (detectedFormat !== 'TEST' || currentInnings >= 4) && currentWickets >= 10;
  const isChaseBallsExhausted = detectedFormat !== 'TEST' && target > 0 && remBalls === 0 && remRuns > 0;

  const isFinished = isApiFinished || isTargetChased || isAllOutInChase || isChaseBallsExhausted;
  const isNotStarted = fixtureStatusNorm === 'ns' || fixtureStatusNorm === 'not started';

  const status = isFinished ? 'completed' : (isNotStarted ? 'upcoming' : 'live');
  const oversDisplay = isFinished ? 'Final' : String(currentOvers);

  let winner = null;
  if (isFinished) {
    if (fixture.winner_team_id === teamA_id) winner = teamAName;
    else if (fixture.winner_team_id === teamB_id) winner = teamBName;
    else if (fixture.draw_noresult === 'draw' || /\bdraw(?:n)?\b/i.test(noteNorm) || fixtureStatusNorm === 'draw' || fixtureStatusNorm === 'drawn') {
      winner = 'DRAW';
    } else if (fixture.draw_noresult === 'tie' || /\btie(?:d)?\b/i.test(noteNorm)) {
      winner = 'TIE';
    } else if (fixture.note && fixture.note.toLowerCase().includes('won')) {
      if (fixture.note.toLowerCase().includes(teamAName.toLowerCase())) winner = teamAName;
      else if (fixture.note.toLowerCase().includes(teamBName.toLowerCase())) winner = teamBName;
    }

    if (!winner) {
      if (isTargetChased) {
        winner = battingTeamName;
      } else if (detectedFormat === 'TEST') {
        winner = 'DRAW';
      } else if (teamA_score > teamB_score) {
        winner = teamAName;
      } else if (teamB_score > teamA_score) {
        winner = teamBName;
      } else if (teamA_score > 0 && teamA_score === teamB_score) {
        winner = 'TIE';
      } else {
        winner = 'VOID';
      }
    }
  }

  // Standard period breakdowns
  const periods = {
    "0": {
      participant1Score: runsA_1?.score ?? teamA_score,
      participant2Score: runsB_1?.score ?? teamB_score,
      updatedAt: new Date().toISOString()
    }
  };
  if (runsA_1) {
    periods["1"] = {
      participant1Score: runsA_1.score ?? 0,
      participant2Score: 0,
      updatedAt: runsA_1.updated_at || new Date().toISOString()
    };
  }
  if (runsB_1) {
    periods["2"] = {
      participant1Score: 0,
      participant2Score: runsB_1.score ?? 0,
      updatedAt: runsB_1.updated_at || new Date().toISOString()
    };
  }

  const smStatusText = isFinished ? (fixture.note || fixture.status || 'Finished') : (fixture.status || 'Live');
  const ballEvent = classifyBallEvent({
    badge: thisOver.length > 0 ? thisOver[thisOver.length - 1] : null,
    thisOver,
    comment: lastBallText,
    lastBallObj: newestBallObj ? { is_wicket: Boolean(newestBallObj.score?.is_wicket), batsman: { is_four: Boolean(newestBallObj.score?.four), is_six: Boolean(newestBallObj.score?.six) } } : null,
    currentRuns: currentScore,
    currentWickets,
    currentOvers: oversDisplay,
    innings: currentInnings,
    statusText: smStatusText,
    isCompleted: isFinished,
  });

  return {
    matchId: String(fixture.id),
    fixtureId: fixture.id,
    teamA: matchInDb ? matchInDb.teamA : teamAName,
    teamB: matchInDb ? matchInDb.teamB : teamBName,
    league: fixture.league?.name || 'Cricket',
    format: detectedFormat,
    oversPerInnings,
    teamA_runs,
    teamB_runs,
    teamA_wickets,
    teamB_wickets,
    overs: oversDisplay,
    wickets: currentWickets,
    target,
    runRate,
    reqRunRate,
    thisOver,
    prevOver,
    inningsStats,
    remRuns,
    remBalls,
    battingTeam,
    battingTeamName,
    bowlingTeamName,
    innings: currentInnings,
    statusText: smStatusText,
    status,
    winner,
    batsmen,
    bowler,
    lastBall: lastBallText,
    lastBallEvent: ballEvent.label,
    lastBallKey: ballEvent.ballKey,
    lastBallSpeakText: ballEvent.speakText,
    tossWinner: fixture.tosswon?.name || null,
    tossDecision: fixture.elected || null,
    periods,
    provider: 'sportmonks',
    lastUpdated: new Date()
  };
}

class SportmonksScoreService {
  constructor() {
    this.memoryCache = new Map(); // matchId -> parsedScore (in-process, sub-ms)
    this.isSyncing = false;
    this.syncStartedAt = 0;       // Timestamp when sync started — for deadlock detection
    this.timer = null;
    this.io = null;
    this.pollIntervalLive = 1500;    // 1.5 seconds during active live in-play matches (sub-2s parity with Roanuz)
    this.pollIntervalIdle = 6000;    // 6 seconds when idle / waiting
    this.SYNC_TIMEOUT_MS = 15000;    // Safety: auto-release mutex after 15s to prevent deadlock

    // DB write debounce matched to Roanuz (1.2s) so hard page reloads never feel stale
    this.dbWritePending = new Map();  // matchId -> { payload, timer }
    this.DB_WRITE_DEBOUNCE_MS = 1200;
    this.lastPreTossCheck = new Map(); // matchId -> timestampMs
    this.lastSyncError = null;
    this.lastSuccessAt = 0;
  }

  /**
   * Schedule a debounced MongoDB write.
   */
  _scheduledDbWrite(matchId, payload) {
    if (Match.db?.readyState !== 1) return;
    const existing = this.dbWritePending.get(matchId);
    if (existing) {
      existing.payload = { ...existing.payload, ...payload };
      return;
    }
    const timer = setTimeout(async () => {
      this.dbWritePending.delete(matchId);
      if (Match.db?.readyState !== 1) return;
      try {
        await Match.updateOne({ matchId }, { $set: payload });
      } catch (err) {
        console.error(`[Sportmonks] DB write error for ${matchId}:`, err.message);
      }
    }, this.DB_WRITE_DEBOUNCE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    this.dbWritePending.set(matchId, { payload, timer });
  }

  /**
   * Force-flush a pending DB write immediately (used on match completion).
   */
  async _flushDbWrite(matchId, payload) {
    const existing = this.dbWritePending.get(matchId);
    if (existing) {
      clearTimeout(existing.timer);
      this.dbWritePending.delete(matchId);
    }
    if (Match.db?.readyState !== 1) return;
    await Match.updateOne({ matchId }, { $set: payload });
  }

  /**
   * Find ALL matching DB Match documents for a Sportmonks fixture
   * (supports reissued Oddspapi fixtures & cross-provider linking + false-completion reopening).
   */
  async findMatchesInDb(fixture) {
    if (Match.db?.readyState !== 1) return [];
    const fixtureIdNum = fixture.id;
    const fixtureIdStr = String(fixture.id);
    const seenIds = new Set();
    const matched = [];

    const directMatches = await Match.find({
      $or: [
        { sportmonksFixtureId: fixtureIdNum },
        { matchId: fixtureIdStr },
        { matchId: 'id' + fixtureIdStr },
        { oddsApiEventId: fixtureIdStr },
        { oddsApiEventId: 'id' + fixtureIdStr }
      ]
    });
    for (const m of directMatches) {
      if (!seenIds.has(m.matchId)) {
        seenIds.add(m.matchId);
        matched.push(m);
      }
    }

    const normHome = normalizeTeamName(fixture.localteam?.name);
    const normAway = normalizeTeamName(fixture.visitorteam?.name);

    if (normHome && normAway) {
      const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
      const smStartMs = fixture.starting_at ? new Date(fixture.starting_at).getTime() : null;
      const smType = String(fixture.type || fixture.league?.name || '').toLowerCase();
      const isTest = /\btest\b|first[- ]?class|ranji|sheffield|county\s+championship/i.test(smType);

      const candidates = await Match.find({
        $or: [
          { status: { $in: ['live', 'upcoming'] } },
          { status: 'completed', lastUpdated: { $gte: threeHoursAgo } }
        ]
      });

      for (const cand of candidates) {
        if (seenIds.has(cand.matchId)) continue;
        const candA = normalizeTeamName(cand.teamA);
        const candB = normalizeTeamName(cand.teamB);

        const homeMatchesA = candA === normHome || candA.includes(normHome) || normHome.includes(candA);
        const awayMatchesB = candB === normAway || candB.includes(normAway) || normAway.includes(candB);
        const homeMatchesB = candB === normHome || candB.includes(normHome) || normHome.includes(candB);
        const awayMatchesA = candA === normAway || candA.includes(normAway) || normAway.includes(candA);

        const matchFound = (homeMatchesA && awayMatchesB) || (homeMatchesB && awayMatchesA);
        if (!matchFound) continue;

        if (smStartMs && cand.startTime) {
          const maxWindowMs = isTest ? (6 * 24 * 3600 * 1000) : (36 * 3600 * 1000);
          if (Math.abs(new Date(cand.startTime).getTime() - smStartMs) > maxWindowMs) continue;
        }

        const updatePatch = { sportmonksFixtureId: fixtureIdNum };
        const prelim = parseSportmonksFixture(fixture, cand);
        if (cand.status === 'completed' && prelim && prelim.status === 'live') {
          updatePatch.status = 'live';
          updatePatch.winner = null;
          if (cand.marketStatus === 'CLOSED') updatePatch.marketStatus = 'OPEN';
          console.warn(`[Sportmonks] ♻️ Reopening falsely-completed match ${cand.teamA} v ${cand.teamB} (${cand.matchId})`);
        }

        await Match.updateOne({ matchId: cand.matchId }, { $set: updatePatch }).catch(() => {});
        cand.sportmonksFixtureId = fixtureIdNum;
        if (updatePatch.status) cand.status = updatePatch.status;
        if (updatePatch.winner !== undefined) cand.winner = updatePatch.winner;
        seenIds.add(cand.matchId);
        matched.push(cand);
        console.log(`[Sportmonks] 🔗 Linked ${cand.teamA} v ${cand.teamB} (DB matchId: ${cand.matchId}) → Sportmonks ${fixtureIdNum}`);
      }
    }

    return matched;
  }

  /** Backward-compatible single match lookup */
  async findMatchInDb(fixture) {
    const all = await this.findMatchesInDb(fixture);
    return all[0] || null;
  }

  /** Check pre-match toss declarations (15s cadence within +-45m of startTime) */
  async _checkPreMatchToss(getTodayFixtures) {
    try {
      if (Match.db?.readyState !== 1) return;
      const nowMs = Date.now();
      const windowStart = new Date(nowMs - 45 * 60 * 1000);
      const windowEnd = new Date(nowMs + 45 * 60 * 1000);
      const upcomingTossCandidates = await Match.find({
        status: 'upcoming',
        startTime: { $gte: windowStart, $lte: windowEnd },
        $or: [{ tossWinner: null }, { tossWinner: { $exists: false } }]
      }).limit(10);

      if (!upcomingTossCandidates.length) return;

      for (const dbM of upcomingTossCandidates) {
        const lastChk = this.lastPreTossCheck.get(dbM.matchId) || 0;
        if (nowMs - lastChk < 15000) continue;
        this.lastPreTossCheck.set(dbM.matchId, nowMs);

        let fId = dbM.sportmonksFixtureId;
        if (!fId) {
          const todayList = await getTodayFixtures();
          const normA = normalizeTeamName(dbM.teamA);
          const normB = normalizeTeamName(dbM.teamB);
          const found = todayList.find(f => {
            const fH = normalizeTeamName(f?.localteam?.name || '');
            const fA = normalizeTeamName(f?.visitorteam?.name || '');
            return (fH === normA && fA === normB) || (fH === normB && fA === normA);
          });
          if (found?.id) {
            fId = found.id;
            await Match.updateOne({ matchId: dbM.matchId }, { $set: { sportmonksFixtureId: fId } }).catch(() => {});
          }
        }
        if (!fId) continue;

        const detail = await poolClient.getFixtureById(fId).catch(() => null);
        if (!detail?.tosswon?.name) continue;
        const parsedPre = parseSportmonksFixture(detail, dbM);
        if (!parsedPre?.tossWinner) continue;

        await Match.updateOne(
          { matchId: dbM.matchId },
          {
            $set: {
              tossWinner: parsedPre.tossWinner,
              tossDecision: parsedPre.tossDecision || null,
              tossMarketStatus: 'CLOSED',
              tossBackA: null,
              tossLayA: null,
              tossBackB: null,
              tossLayB: null,
              lastUpdated: new Date()
            }
          }
        ).catch(() => {});

        if (this.io) {
          const altId = String(dbM.matchId).startsWith('id') ? String(dbM.matchId).replace(/^id/, '') : ('id' + String(dbM.matchId));
          for (const tid of [dbM.matchId, altId]) {
            this.io.emit('toss_odds_update', {
              matchId: tid,
              tossMarketStatus: 'CLOSED',
              tossWinner: parsedPre.tossWinner,
              tossDecision: parsedPre.tossDecision || null,
              tossBackA: null,
              tossLayA: null,
              tossBackB: null,
              tossLayB: null
            });
            this.io.emit('live_score_update', {
              matchId: tid,
              status: dbM.status,
              tossWinner: parsedPre.tossWinner,
              tossDecision: parsedPre.tossDecision || null
            });
          }
        }
      }
    } catch (_) {}
  }

  /**
   * Prevent monotonic score regression when failing over from Roanuz <-> Sportmonks
   */
  _isScoreRegressive(prevCached, nextParsed) {
    if (!prevCached || !nextParsed) return false;
    if (nextParsed.status === 'completed') return false;
    if (prevCached.innings && nextParsed.innings && prevCached.innings > nextParsed.innings) return true;
    if (prevCached.innings === nextParsed.innings) {
      const prevA = parseInt(String(prevCached.teamA_runs || '0').split('/')[0].split('&').pop().trim(), 10) || 0;
      const nextA = parseInt(String(nextParsed.teamA_runs || '0').split('/')[0].split('&').pop().trim(), 10) || 0;
      const prevB = parseInt(String(prevCached.teamB_runs || '0').split('/')[0].split('&').pop().trim(), 10) || 0;
      const nextB = parseInt(String(nextParsed.teamB_runs || '0').split('/')[0].split('&').pop().trim(), 10) || 0;
      if ((prevA > 0 && nextA > 0 && nextA < prevA) || (prevB > 0 && nextB > 0 && nextB < prevB)) {
        return true;
      }
      const prevOv = parseFloat(prevCached.overs) || 0;
      const nextOv = parseFloat(nextParsed.overs) || 0;
      if (prevOv > 0 && nextOv > 0 && nextOv + 0.1 < prevOv && prevCached.battingTeam === nextParsed.battingTeam) {
        return true;
      }
    }
    return false;
  }

  /**
   * Fetch and sync all live scores from Sportmonks with full Roanuz parity.
   */
  async syncLiveScores(io = null) {
    if (this.isSyncing) {
      const lockAge = Date.now() - this.syncStartedAt;
      if (lockAge < this.SYNC_TIMEOUT_MS) {
        return 0;
      }
      console.warn(`[SportmonksScoreService] ⚠️ Mutex deadlock detected! Lock held for ${lockAge}ms. Force-releasing...`);
      this.isSyncing = false;
    }
    this.isSyncing = true;
    this.syncStartedAt = Date.now();
    if (io && !this.io) this.io = io;

    try {
      let liveFixtures = [];
      const liveIds = new Set();

      const addFixtures = (arr) => {
        if (!Array.isArray(arr)) return;
        for (const f of arr) {
          if (f && f.id && !liveIds.has(f.id)) {
            liveIds.add(f.id);
            liveFixtures.push(f);
          }
        }
      };

      const cached = await redisCache.get('bpx:livescores:all').catch(() => null);
      if (cached && Array.isArray(cached)) {
        addFixtures(cached);
      } else {
        const [mainRes, inplayRes] = await Promise.allSettled([
          poolClient.getLiveScores(),
          poolClient.getInplayFixtures()
        ]);

        if (mainRes.status === 'fulfilled') addFixtures(mainRes.value);
        if (inplayRes.status === 'fulfilled') addFixtures(inplayRes.value);

        if (mainRes.status === 'rejected' && inplayRes.status === 'rejected') {
          this.lastSyncError = mainRes.reason?.message || 'Sportmonks livescores fetch failed';
          throw mainRes.reason;
        }

        if (liveFixtures.length > 0) {
          await redisCache.set('bpx:livescores:all', liveFixtures, 500).catch(() => {});
        }
      }

      const yesterdayStr = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const tomorrowStr = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const todayStr = new Date().toISOString().slice(0, 10);
      let todayFixtures = null;
      const getTodayFixtures = async () => {
        if (todayFixtures !== null) return todayFixtures;
        try {
          const cacheKey = `bpx:sportmonks:window:${todayStr}`;
          const cachedDay = await redisCache.get(cacheKey);
          if (cachedDay) { todayFixtures = cachedDay; return todayFixtures; }
          const res = await poolClient.getFixturesByDateRange(yesterdayStr, tomorrowStr);
          todayFixtures = Array.isArray(res) ? res : [];
          if (todayFixtures.length > 0) {
            await redisCache.set(cacheKey, todayFixtures, 10000);
          }
        } catch (e) {
          todayFixtures = [];
        }
        return todayFixtures;
      };

      // Pre-match toss auto-detection (mirrors Roanuz 15s pre-toss monitor)
      const dbReady = Match.db?.readyState === 1;
      if (dbReady) {
        await this._checkPreMatchToss(getTodayFixtures);
      }

      const liveDbMatches = dbReady ? await Match.find({ status: 'live' }) : [];

      for (const dbM of liveDbMatches) {
        let fId = dbM.sportmonksFixtureId;

        if (!fId) {
          try {
            const todayList = await getTodayFixtures();
            const normA = normalizeTeamName(dbM.teamA);
            const normB = normalizeTeamName(dbM.teamB);

            for (const f of todayList) {
              if (!f || !f.id) continue;
              const fNormHome = normalizeTeamName(f.localteam?.name || '');
              const fNormAway = normalizeTeamName(f.visitorteam?.name || '');
              const matched = (fNormHome === normA && fNormAway === normB) ||
                              (fNormHome === normB && fNormAway === normA) ||
                              (normA && fNormHome.includes(normA) && normB && fNormAway.includes(normB)) ||
                              (normA && fNormAway.includes(normA) && normB && fNormHome.includes(normB));
              if (matched) {
                fId = f.id;
                await Match.updateOne({ matchId: dbM.matchId }, { $set: { sportmonksFixtureId: fId } });
                console.log(`[Sportmonks] 🔗 Auto-linked ${dbM.teamA} v ${dbM.teamB} → Sportmonks fixture ${fId}`);
                if (f.runs) addFixtures([f]);
                break;
              }
            }
          } catch (_) {}
        }

        if (fId && !liveIds.has(fId)) {
          try {
            const fixtureKey = `bpx:fixture:${fId}`;
            let single = await redisCache.get(fixtureKey);
            if (!single) {
              single = await poolClient.getFixtureById(fId);
              if (single && single.id) {
                await redisCache.set(fixtureKey, single, 1000);
              }
            }
            if (single && single.id) {
              addFixtures([single]);
            }
          } catch (_) {}
        }
      }

      this.lastSuccessAt = Date.now();
      this.lastSyncError = null;

      if (liveFixtures.length === 0) {
        return 0;
      }

      for (const fixture of liveFixtures) {
        let targetMatches = await this.findMatchesInDb(fixture);

        if (targetMatches.length === 0) {
          const baseParsed = parseSportmonksFixture(fixture, null);
          if (!baseParsed) continue;
          if (!dbReady) {
            targetMatches = [null];
          } else {
            try {
              const created = await Match.create({
                matchId: String(fixture.id),
                sportmonksFixtureId: fixture.id,
                teamA: baseParsed.teamA,
                teamB: baseParsed.teamB,
                league: baseParsed.league,
                format: baseParsed.format,
                isTestMatch: baseParsed.format === 'TEST',
                startTime: new Date(fixture.starting_at || Date.now()),
                status: baseParsed.status,
                sportKey: 'cricket_international',
                tossMarketStatus: 'CLOSED',
                lastUpdated: new Date()
              });
              targetMatches = [created];
              console.log(`[Sportmonks] 🏏 Auto-created LIVE match: ${created.teamA} v ${created.teamB} (ID: ${created.matchId})`);
            } catch (createErr) {
              const existing = await Match.findOne({ matchId: String(fixture.id) }).catch(() => null);
              targetMatches = existing ? [existing] : [null];
            }
          }
        }

        for (const matchInDb of targetMatches) {
          const parsed = parseSportmonksFixture(fixture, matchInDb);
          if (!parsed) continue;
          const matchDbId = matchInDb ? matchInDb.matchId : String(fixture.id);

          // Check memory + Redis + cross-provider monotonic guard
          const prevCached = this.memoryCache.get(matchDbId) || await redisCache.getScore(matchDbId).catch(() => null);
          if (this._isScoreRegressive(prevCached, parsed)) {
            continue;
          }

          const hasScoreChanged = !prevCached ||
            prevCached.teamA_runs !== parsed.teamA_runs ||
            prevCached.teamB_runs !== parsed.teamB_runs ||
            prevCached.teamA_wickets !== parsed.teamA_wickets ||
            prevCached.teamB_wickets !== parsed.teamB_wickets ||
            prevCached.overs !== parsed.overs ||
            prevCached.wickets !== parsed.wickets ||
            prevCached.target !== parsed.target ||
            prevCached.status !== parsed.status ||
            prevCached.statusText !== parsed.statusText ||
            (prevCached.thisOver || []).join(',') !== (parsed.thisOver || []).join(',') ||
            (prevCached.prevOver || []).join(',') !== (parsed.prevOver || []).join(',') ||
            prevCached.lastBall !== parsed.lastBall ||
            prevCached.lastBallEvent !== parsed.lastBallEvent ||
            prevCached.lastBallKey !== parsed.lastBallKey;

          const shouldCloseToss = matchInDb && (matchInDb.tossMarketStatus !== 'CLOSED' || matchInDb.tossBackA !== null);

          if (hasScoreChanged || shouldCloseToss) {
            const updatePayload = {
              status: parsed.status,
              winner: parsed.winner,
              format: parsed.format,
              score: {
                teamA_runs: parsed.teamA_runs,
                teamB_runs: parsed.teamB_runs,
                teamA_wickets: parsed.teamA_wickets,
                teamB_wickets: parsed.teamB_wickets,
                overs: parsed.overs,
                wickets: parsed.wickets,
                target: parsed.target,
                runRate: parsed.runRate,
                reqRunRate: parsed.reqRunRate,
                thisOver: parsed.thisOver,
                prevOver: parsed.prevOver,
                inningsStats: parsed.inningsStats,
                remRuns: parsed.remRuns,
                remBalls: parsed.remBalls,
                battingTeam: parsed.battingTeam,
                battingTeamName: parsed.battingTeamName,
                bowlingTeamName: parsed.bowlingTeamName,
                innings: parsed.innings,
                statusText: parsed.statusText,
                batsmen: parsed.batsmen,
                bowler: parsed.bowler,
                lastBall: parsed.lastBall,
                lastBallEvent: parsed.lastBallEvent,
                lastBallKey: parsed.lastBallKey,
                lastBallSpeakText: parsed.lastBallSpeakText,
                tossWinner: parsed.tossWinner,
                tossDecision: parsed.tossDecision,
                periods: parsed.periods,
                format: parsed.format,
                oversPerInnings: parsed.oversPerInnings,
                provider: 'sportmonks',
                lastUpdated: new Date()
              },
              lastUpdated: new Date()
            };

            if (parsed.format === 'TEST') updatePayload.isTestMatch = true;
            if (parsed.tossWinner && !matchInDb?.tossWinner) updatePayload.tossWinner = parsed.tossWinner;
            if (parsed.tossDecision && !matchInDb?.tossDecision) updatePayload.tossDecision = parsed.tossDecision;

            if (shouldCloseToss) {
              updatePayload.tossMarketStatus = 'CLOSED';
              updatePayload.tossBackA = null;
              updatePayload.tossLayA = null;
              updatePayload.tossBackB = null;
              updatePayload.tossLayB = null;
              updatePayload.tossDepthBackA = '0';
              updatePayload.tossDepthLayA = '0';
              updatePayload.tossDepthBackB = '0';
              updatePayload.tossDepthLayB = '0';
            }

            const isCompleted = parsed.status === 'completed';
            if (isCompleted) {
              updatePayload.completedAt = matchInDb?.completedAt || new Date();
              updatePayload.marketStatus = 'CLOSED';
              updatePayload.bookmakerMarketStatus = 'CLOSED';
              updatePayload.tossMarketStatus = 'CLOSED';
              updatePayload.backOddsA = null;
              updatePayload.layOddsA = null;
              updatePayload.backOddsB = null;
              updatePayload.layOddsB = null;
              updatePayload.bookmakerBackA = null;
              updatePayload.bookmakerLayA = null;
              updatePayload.bookmakerBackB = null;
              updatePayload.bookmakerLayB = null;
              updatePayload.tossBackA = null;
              updatePayload.tossLayA = null;
              updatePayload.tossBackB = null;
              updatePayload.tossLayB = null;
            }

            const altId = String(matchDbId).startsWith('id') ? String(matchDbId).replace(/^id/, '') : ('id' + String(matchDbId));
            this.memoryCache.set(matchDbId, parsed);
            this.memoryCache.set(altId, parsed);
            this.memoryCache.set(String(fixture.id), parsed);

            const redisTTL = isCompleted ? 30000 : 2000;
            await redisCache.setScore(matchDbId, parsed, redisTTL);
            if (altId !== matchDbId) await redisCache.setScore(altId, parsed, redisTTL);
            if (String(fixture.id) !== matchDbId) await redisCache.setScore(String(fixture.id), parsed, redisTTL);

            if (isCompleted) {
              await this._flushDbWrite(matchDbId, updatePayload);
            } else {
              this._scheduledDbWrite(matchDbId, updatePayload);
            }

            if (isCompleted) {
              const { settleMatch } = require('./settlementService');
              const resultCacheService = require('./resultCacheService');
              const updatedDoc = matchInDb?.toObject ? matchInDb.toObject() : matchInDb;
              await resultCacheService.publishCompletedMatchResult(
                { ...updatedDoc, ...updatePayload, matchId: matchDbId },
                this.io,
                { broadcastCatalog: true }
              ).catch(() => {});
              settleMatch(matchDbId, parsed.winner || 'VOID', this.io).catch(err => {
                console.error('[Sportmonks] Settlement error:', err.message);
              });
            }

            if (this.io) {
              const socketPayload = {
                matchId: matchDbId,
                score: parsed.battingTeam === 'teamB'
                  ? (parseInt(String(parsed.teamB_runs).split('/')[0].split('&').pop().trim(), 10) || 0)
                  : (parseInt(String(parsed.teamA_runs).split('/')[0].split('&').pop().trim(), 10) || 0),
                overs: parsed.overs,
                wickets: parsed.wickets,
                teamA_wickets: parsed.teamA_wickets,
                teamB_wickets: parsed.teamB_wickets,
                status: parsed.status,
                teamA_runs: parsed.teamA_runs,
                teamB_runs: parsed.teamB_runs,
                target: parsed.target,
                runRate: parsed.runRate,
                reqRunRate: parsed.reqRunRate,
                thisOver: parsed.thisOver,
                prevOver: parsed.prevOver,
                inningsStats: parsed.inningsStats,
                remRuns: parsed.remRuns,
                remBalls: parsed.remBalls,
                battingTeam: parsed.battingTeam,
                battingTeamName: parsed.battingTeamName,
                bowlingTeamName: parsed.bowlingTeamName,
                innings: parsed.innings,
                statusText: parsed.statusText,
                batsmen: parsed.batsmen,
                bowler: parsed.bowler,
                lastBall: parsed.lastBall,
                lastBallEvent: parsed.lastBallEvent,
                lastBallKey: parsed.lastBallKey,
                lastBallSpeakText: parsed.lastBallSpeakText,
                lastBallAudioClip: getAudioClipForLabel(parsed.lastBallEvent),
                tossWinner: parsed.tossWinner,
                tossDecision: parsed.tossDecision,
                periods: parsed.periods,
                format: parsed.format,
                oversPerInnings: parsed.oversPerInnings,
                provider: 'sportmonks'
              };

              this.io.emit('live_score_update', socketPayload);
              this.io.emit('live_score_update', { ...socketPayload, matchId: altId });

              if (parsed.lastBallKey && lastEmittedSportmonksBallKeys.get(String(matchDbId)) !== parsed.lastBallKey) {
                lastEmittedSportmonksBallKeys.set(String(matchDbId), parsed.lastBallKey);
                if (lastEmittedSportmonksBallKeys.size > 500) {
                  const oldest = lastEmittedSportmonksBallKeys.keys().next().value;
                  lastEmittedSportmonksBallKeys.delete(oldest);
                }
                try {
                  const oddsApiLiveService = require('./oddsApiLiveService');
                  oddsApiLiveService.clearBallChaloo(matchDbId, { emit: false, reason: 'sportmonks_delivery' });
                } catch (_) {}
                const ballPayload = {
                  matchId: String(matchDbId),
                  altMatchId: altId,
                  event: parsed.lastBallEvent || '',
                  speakText: parsed.lastBallSpeakText || '',
                  audioClip: getAudioClipForLabel(parsed.lastBallEvent),
                  ballChaloo: false,
                  ballKey: parsed.lastBallKey,
                  overs: parsed.overs,
                  thisOver: parsed.thisOver,
                  lastBall: parsed.lastBall,
                  innings: parsed.innings,
                  teamA_runs: parsed.teamA_runs,
                  teamB_runs: parsed.teamB_runs,
                  teamA_wickets: parsed.teamA_wickets,
                  teamB_wickets: parsed.teamB_wickets,
                  wickets: parsed.wickets,
                  emittedAt: Date.now(),
                };
                this.io.emit('ball_event_update', ballPayload);
                if (this.io.to) {
                  this.io.to(`match:${matchDbId}`).emit('ball_event_update', ballPayload);
                }
              }

              if (matchInDb && matchInDb.oddsApiEventId && String(matchInDb.oddsApiEventId) !== matchDbId && String(matchInDb.oddsApiEventId) !== altId) {
                this.io.emit('live_score_update', { ...socketPayload, matchId: String(matchInDb.oddsApiEventId) });
              }
              if (String(fixture.id) !== matchDbId && String(fixture.id) !== altId) {
                this.io.emit('live_score_update', { ...socketPayload, matchId: String(fixture.id) });
              }

              if (shouldCloseToss) {
                const declaredTossWinner = parsed.tossWinner || matchInDb.tossWinner || null;
                this.io.emit('toss_odds_update', {
                  matchId: matchDbId,
                  tossMarketStatus: 'CLOSED',
                  tossWinner: declaredTossWinner,
                  tossDecision: parsed.tossDecision || matchInDb.tossDecision || null,
                  tossSettled: Boolean(matchInDb.tossSettled || declaredTossWinner),
                  tossSettledAt: matchInDb.tossSettledAt ? new Date(matchInDb.tossSettledAt).toISOString() : new Date().toISOString(),
                  isLive: true,
                  updatedAt: new Date()
                });
              }

              try {
                const fancyMarketsService = require('./fancyMarketsService');
                fancyMarketsService.handleLiveMatchOdds(matchDbId, this.io);
                const oddsApiLiveService = require('./oddsApiLiveService');
                if (
                  parsed.status === 'live' &&
                  (
                    !matchInDb?.backOddsA ||
                    !matchInDb?.backOddsB ||
                    matchInDb?.bookmaker === 'synthetic-implied' ||
                    (parsed.format === 'TEST' && !matchInDb?.backOddsDraw) ||
                    !oddsApiLiveService.hasFreshExchangeQuotes(matchDbId)
                  )
                ) {
                  oddsApiLiveService.syncSyntheticOddsForMatch(matchDbId, this.io).catch(() => {});
                }
              } catch (_) {}
            }
          }
        }
      }

      return liveFixtures.length;
    } catch (err) {
      this.lastSyncError = err.message;
      console.error('[SportmonksScoreService] ❌ Sync Error:', err.message);
      throw err;
    } finally {
      this.isSyncing = false;
    }
  }

  /**
   * Start adaptive real-time live score sync loop (used when Sportmonks runs standalone)
   */
  startLiveScoreEngine(io) {
    this.io = io;
    console.log('⚡ [Sportmonks] Real-Time Live Score Engine initialized (1.5s live / 6s idle adaptive loop)');

    const scheduleNext = (delayMs) => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(async () => {
        try {
          const liveCount = await this.syncLiveScores(this.io);
          const nextInterval = (liveCount > 0) ? this.pollIntervalLive : this.pollIntervalIdle;
          scheduleNext(nextInterval);
        } catch (e) {
          scheduleNext(this.pollIntervalIdle);
        }
      }, delayMs);
    };

    this.syncLiveScores(io).then((count) => {
      const interval = (count > 0) ? this.pollIntervalLive : this.pollIntervalIdle;
      scheduleNext(interval);
    }).catch(() => {
      scheduleNext(this.pollIntervalIdle);
    });
  }

  /** Align swapped team order if a score comes from a sibling match doc */
  alignScoreToMatchTeams(scoreObj, targetMatch) {
    if (!scoreObj || !targetMatch?.teamA || !targetMatch?.teamB) return scoreObj;
    const tA = normalizeTeamName(targetMatch.teamA);
    const tB = normalizeTeamName(targetMatch.teamB);
    const sA = normalizeTeamName(scoreObj.teamA);
    const sB = normalizeTeamName(scoreObj.teamB);
    if (!sA || !sB || (sA === tA && sB === tB)) return scoreObj;
    if (sA !== tB || sB !== tA) return scoreObj;

    return {
      ...scoreObj,
      teamA: targetMatch.teamA,
      teamB: targetMatch.teamB,
      teamA_runs: scoreObj.teamB_runs,
      teamB_runs: scoreObj.teamA_runs,
      teamA_wickets: scoreObj.teamB_wickets,
      teamB_wickets: scoreObj.teamA_wickets,
      battingTeam: scoreObj.battingTeam === 'teamA' ? 'teamB' : (scoreObj.battingTeam === 'teamB' ? 'teamA' : scoreObj.battingTeam),
    };
  }

  /** Get latest cached or DB score for a matchId (with Redis tier) */
  async getLiveScore(matchId) {
    if (!matchId) return null;
    const cleanId = String(matchId);
    const altId = cleanId.startsWith('id') ? cleanId.replace(/^id/, '') : ('id' + cleanId);

    if (this.memoryCache.has(cleanId)) return this.memoryCache.get(cleanId);
    if (this.memoryCache.has(altId)) return this.memoryCache.get(altId);

    const cached = await redisCache.getScore(cleanId).catch(() => null) ||
                   await redisCache.getScore(altId).catch(() => null);
    if (cached) {
      this.memoryCache.set(cleanId, cached);
      this.memoryCache.set(altId, cached);
      return cached;
    }

    if (Match.db?.readyState === 1) {
      const match = await Match.findOne({
        $or: [
          { matchId: cleanId },
          { matchId: altId },
          { sportmonksFixtureId: Number(cleanId) || 0 }
        ]
      }).lean();
      if (match && match.score) {
        return {
          matchId: match.matchId,
          teamA: match.teamA,
          teamB: match.teamB,
          league: match.league,
          status: match.status,
          ...match.score
        };
      }
    }
    return null;
  }

  /** Resolves freshest live score with sibling fallback (parity with RoanuzScoreService) */
  async getLiveScoreForMatch(match) {
    if (!match) return null;
    const hasProgress = (s) => Boolean(
      s && ((s.overs && s.overs !== '0' && s.overs !== '0.0') ||
      (parseInt(String(s.teamA_runs || '0').split('/')[0], 10) || 0) > 0 ||
      (parseInt(String(s.teamB_runs || '0').split('/')[0], 10) || 0) > 0)
    );

    const direct = await this.getLiveScore(match.matchId) ||
      (match.sportmonksFixtureId ? await this.getLiveScore(match.sportmonksFixtureId) : null);
    if (hasProgress(direct)) return direct;

    const tA = normalizeTeamName(match.teamA);
    const tB = normalizeTeamName(match.teamB);
    if (tA && tB) {
      for (const cached of this.memoryCache.values()) {
        const cA = normalizeTeamName(cached?.teamA);
        const cB = normalizeTeamName(cached?.teamB);
        if (hasProgress(cached) && ((cA === tA && cB === tB) || (cA === tB && cB === tA))) {
          return this.alignScoreToMatchTeams(cached, match);
        }
      }
    }
    return direct;
  }
}

const serviceInstance = new SportmonksScoreService();

module.exports = {
  sportmonksScoreService: serviceInstance,
  parseSportmonksFixture,
  formatBallBadge
};
