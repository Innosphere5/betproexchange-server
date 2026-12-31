const Match = require('../models/Match');
const roanuzClient = require('./roanuzClient');
const roanuzWebsocketService = require('./roanuzWebsocketService');
const redisCache = require('./upstashRedisCache');
const { classifyBallEvent, getAudioClipForLabel } = require('../utils/ballEventClassifier');

function _parseRunsAndWkts(val) {
  if (val === undefined || val === null) return { runs: 0, wickets: 0 };
  const raw = String(val).trim();
  const latest = raw.includes('&') ? raw.split('&').pop().trim() : raw;
  const parts = latest.split(/[\/-]/);
  return {
    runs: parseInt(parts[0], 10) || 0,
    wickets: parts[1] !== undefined && parts[1] !== '' ? parseInt(parts[1], 10) || 0 : 0,
  };
}

function _oversToLegalBalls(oversVal) {
  if (oversVal === undefined || oversVal === null) return 0;
  const raw = String(oversVal).trim().toLowerCase();
  if (!raw || raw === 'final') return 0;
  const [ov, b] = raw.split('.');
  return (parseInt(ov, 10) || 0) * 6 + Math.min(5, Math.max(0, parseInt(b, 10) || 0));
}

function isParsedScoreOlder(incoming, current) {
  if (!current || typeof current !== 'object') return false;
  if (!incoming || typeof incoming !== 'object') return true;
  // Never permanently lock a falsely-completed snapshot that has no official winner
  // (e.g. innings-break glitches). Allow verified live/break updates to reopen it.
  if (current.status === 'completed' && incoming.status !== 'completed') {
    const curHasWinner = Boolean(current.winner);
    const incBreak = /innings\s*break|stumps|lunch|tea|rain|delay/i.test(String(incoming.statusText || ''));
    if (!curHasWinner || incBreak) return false;
    return true;
  }
  if (incoming.status === 'completed' && current.status !== 'completed') return false;
  const incInn = Number(incoming.innings) || 1;
  const curInn = Number(current.innings) || 1;
  if (incInn !== curInn) return incInn < curInn;
  const incBalls = _oversToLegalBalls(incoming.overs);
  const curBalls = _oversToLegalBalls(current.overs);
  if (incBalls !== curBalls) return incBalls < curBalls;
  const isB = (incoming.battingTeam || current.battingTeam) === 'teamB';
  const incScore = _parseRunsAndWkts(isB ? incoming.teamB_runs : incoming.teamA_runs);
  const curScore = _parseRunsAndWkts(isB ? current.teamB_runs : current.teamA_runs);
  if (incScore.runs !== curScore.runs) return incScore.runs < curScore.runs;
  if (incScore.wickets !== curScore.wickets) return incScore.wickets < curScore.wickets;
  return false;
}

// Parse ROANUZ_MATCH_KEYS / ROANUZ_ALLOWED_MATCH_KEYS env var:
// Supports plain keys ("a-rz--cricket--xxx") or mapped pairs ("id2700247874770686:a-rz--cricket--xxx")
function parsePinnedMatchKeys(raw) {
  const keys = [];
  const seen = new Set();
  const keyToMatchId = new Map();
  const parts = String(raw || '')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const part of parts) {
    let matchId = null;
    let roanuzKey = part;
    const colonIdx = part.indexOf(':');
    if (colonIdx > 0) {
      matchId = part.slice(0, colonIdx).trim() || null;
      roanuzKey = part.slice(colonIdx + 1).trim();
    }
    if (!roanuzKey || roanuzKey.length < 6) continue;
    if (matchId) keyToMatchId.set(roanuzKey, matchId);
    if (!seen.has(roanuzKey)) {
      seen.add(roanuzKey);
      keys.push(roanuzKey);
    }
  }
  return { keys, keyToMatchId };
}

// Track last emitted ballKey, score signature & toss signature per match so unchanged polls never spam WebSockets
const lastEmittedBallKeys = new Map();
const lastEmittedScoreSigs = new Map();
const lastEmittedTossSigs = new Map();

function buildScoreSignature(parsed) {
  if (!parsed) return '';
  const batSig = Array.isArray(parsed.batsmen)
    ? parsed.batsmen.map(b => `${b.name}:${b.runs}:${b.balls}`).join(',')
    : '';
  const bowlSig = parsed.bowler
    ? `${parsed.bowler.name}:${parsed.bowler.overs}:${parsed.bowler.runs}:${parsed.bowler.wickets}`
    : '';
  const overSig = Array.isArray(parsed.thisOver) ? parsed.thisOver.join(' ') : '';
  return [
    parsed.status,
    parsed.winner || '',
    parsed.teamA_runs,
    parsed.teamB_runs,
    parsed.overs,
    parsed.wickets,
    parsed.target,
    parsed.innings,
    parsed.lastBallKey || '',
    parsed.statusText || '',
    parsed.isInningsBreak ? '1' : '0',
    parsed.playStatus || '',
    parsed.tossWinner || '',
    parsed.tossDecision || '',
    overSig,
    batSig,
    bowlSig,
  ].join('|');
}

/**
 * Normalizes team names for fuzzy matching between odds providers and Roanuz.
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
    australia: 'aus',
    england: 'eng',
    southafrica: 'sa',
    bangladesh: 'ban',
    pakistan: 'pak',
    srilanka: 'sl',
    india: 'ind',
    newzealand: 'nz',
    westindies: 'wi',
    afghanistan: 'afg',
    zimbabwe: 'zim',
    ireland: 'ire',
    netherlands: 'ned',
    scotland: 'sco',
    royalchallengers: 'rcb', bengaluru: 'rcb', bangalore: 'rcb',
    lucknow: 'lsg', sunrisers: 'srh', hyderabad: 'srh',
    mumbaiindians: 'mi', mumbai: 'mi', chennaisuperkings: 'csk',
    chennai: 'csk', delhicapitals: 'dc', delhi: 'dc',
    rajasthanroyals: 'rr', rajasthan: 'rr', gujarattitans: 'gt',
    gujarat: 'gt', kolkataknightriders: 'kkr', kolkata: 'kkr',
    punjabkings: 'pbks', kingsxi: 'pbks', punjab: 'pbks',
    perthscorchers: 'perthscorchers',
    sydneythunder: 'sydneythunder',
    sydneysixers: 'sydneysixers',
    melbournereneg: 'melbournerenegades',
    melbournerenegades: 'melbournerenegades',
    melbournestars: 'melbournestars',
    brisbaneheat: 'brisbaneheat',
    hobarthurricanes: 'hobarthurricanes',
    adelaidestrikers: 'adelaidestrikers'
  };

  for (const [key, value] of Object.entries(aliases)) {
    if (n.includes(key)) return value;
  }
  return n;
};

/**
 * Format a Roanuz ball object or representation into standard cricket notation badge
 */
function formatRoanuzBallBadge(ball) {
  if (!ball) return '0';
  const repr = String(ball.repr || '').toLowerCase().trim();
  const ballType = String(ball.ball_type || '').toLowerCase().trim();
  const isWicket = Boolean(ball.wicket || ball.is_wicket || ball.team_score?.is_wicket || /\bw\d*\b/.test(repr));
  const runs = Number(ball.team_score?.runs ?? ball.batsman?.runs ?? 0);

  const isWide = ballType === 'wide' || /\bwd\d*\b|\d*wd\b/.test(repr) || repr.includes('wd');
  if (isWide) {
    const base = runs > 1 ? `${runs}Wd` : 'Wd';
    return isWicket ? `${base}+W` : base;
  }

  const isNoBall = ballType === 'no_ball' || ballType === 'noball' || /\bnb\d*\b|\d*nb\b/.test(repr) || repr.includes('nb');
  if (isNoBall) {
    const base = runs > 1 ? `${runs}Nb` : 'Nb';
    return isWicket ? `${base}+W` : base;
  }

  if (isWicket) return 'W';

  const isLegBye = ballType === 'leg_bye' || ballType === 'legbye' || /\blb\d*\b|\d*lb\b/.test(repr) || repr.includes('lb');
  if (isLegBye) {
    return runs > 1 ? `${runs}Lb` : 'Lb';
  }

  // In Roanuz v5, repr "b4" and "b6" denote Boundary 4 / Boundary 6 (not byes!).
  // Batsman hits must display strictly as numeric "4" / "6" without "B".
  const batsmanRuns = Number(ball.batsman?.runs ?? 0);
  const isBoundary = Boolean(
    ballType === 'normal' ||
    ball.batsman?.is_four ||
    ball.batsman?.is_six ||
    /^b(?:4|6)$/.test(repr) ||
    batsmanRuns > 0
  );
  if (isBoundary && ballType !== 'bye' && ballType !== 'byes') {
    const cleanRuns = batsmanRuns > 0 ? batsmanRuns : ( /^b(?:4|6)$/.test(repr) ? Number(repr.slice(1)) : runs );
    return String(Number.isFinite(cleanRuns) ? cleanRuns : 0);
  }

  const isBye = ballType === 'bye' || ballType === 'byes' || (/^b[0-357-9]*$/.test(repr) && ballType !== 'normal');
  if (isBye) {
    return runs > 1 ? `${runs}B` : 'B';
  }

  if (/^r\d+$/.test(repr)) {
    const rVal = ball.team_score?.runs ?? Number(repr.slice(1));
    return String(Number.isFinite(Number(rVal)) ? rVal : 0);
  }

  return String(Number.isFinite(runs) ? runs : 0);
}

/**
 * Format compact Roanuz ball_repr string into standard cricket badge
 */
function formatReprBadge(reprStr) {
  if (!reprStr) return '0';
  const str = String(reprStr).toLowerCase().trim();
  const numMatch = str.match(/(\d+)/);
  const num = numMatch ? Number(numMatch[1]) : 0;
  const hasWicket = /\bw\b|^w\d*$|,w\b|\bw,/.test(str);

  if (str.includes('wd')) {
    const base = num > 1 ? `${num}Wd` : 'Wd';
    return hasWicket ? `${base}+W` : base;
  }
  if (str.includes('nb')) {
    const base = num > 1 ? `${num}Nb` : 'Nb';
    return hasWicket ? `${base}+W` : base;
  }
  if (hasWicket) return 'W';
  if (str.includes('lb')) return num > 1 ? `${num}Lb` : 'Lb';
  // Roanuz boundary notation "b4" / "b6" -> plain "4" / "6" (no B suffix on boundaries)
  if (/^b(?:4|6)$/.test(str)) return String(num);
  if (/^b\d*$|\bb\d*\b/.test(str)) return num > 1 ? `${num}B` : 'B';
  if (/^[re]\d+$/.test(str)) return String(num);
  return str.replace(/^r/, '') || '0';
}

/**
 * Cap over deliveries cleanly at max 6 balls and strip any boundary "4B"/"6B" suffix.
 */
function normalizeThisOverDisplay(balls = []) {
  const cleaned = (Array.isArray(balls) ? balls : [])
    .map(b => String(b ?? '').trim().replace(/^([46])B$/i, '$1'))
    .filter(Boolean);
  return cleaned.length > 6 ? cleaned.slice(-6) : cleaned;
}

/**
 * Chronological comparator for Roanuz ball-by-ball objects (ascending: ball 1 -> ball 6)
 */
function compareRoanuzBalls(a, b) {
  const ovA0 = Number(a?.overs?.[0] ?? 0);
  const ovB0 = Number(b?.overs?.[0] ?? 0);
  if (ovA0 !== ovB0) return ovA0 - ovB0;
  const ovA1 = Number(a?.overs?.[1] ?? 0);
  const ovB1 = Number(b?.overs?.[1] ?? 0);
  if (ovA1 !== ovB1) return ovA1 - ovB1;
  const tA = Number(a?.entry_time ?? a?.updated_at ?? a?.id ?? a?.ball_number);
  const tB = Number(b?.entry_time ?? b?.updated_at ?? b?.id ?? b?.ball_number);
  if (Number.isFinite(tA) && Number.isFinite(tB) && tA !== tB) {
    return tA - tB;
  }
  const keyA = Number(a?.key);
  const keyB = Number(b?.key);
  if (Number.isFinite(keyA) && Number.isFinite(keyB) && keyA !== keyB) {
    return keyA - keyB;
  }
  if (a?.key && b?.key && String(a.key) !== String(b.key)) {
    return String(a.key).localeCompare(String(b.key), undefined, { numeric: true });
  }
  return 0;
}

/**
 * Comprehensive parser for Roanuz Cricket API v5 match
 */
function parseRoanuzMatch(matchData, ballByBallData = null, matchInDb = null, prevParsedScore = null) {
  if (!matchData) return null;

  const rawTeamA = matchData.teams?.a?.name || 'Team 1';
  const rawTeamB = matchData.teams?.b?.name || 'Team 2';

  // Determine correct alignment of teamA / teamB against matchInDb if provided
  let teamAName = rawTeamA;
  let teamBName = rawTeamB;
  let teamAKey = 'a';
  let teamBKey = 'b';

  if (matchInDb && matchInDb.teamA && matchInDb.teamB) {
    const normCandA = normalizeTeamName(matchInDb.teamA);
    const normCandB = normalizeTeamName(matchInDb.teamB);
    const normA = normalizeTeamName(rawTeamA);
    const normB = normalizeTeamName(rawTeamB);

    if ((normCandA === normB || normCandB === normA) && normCandA !== normA) {
      teamAName = rawTeamB;
      teamBName = rawTeamA;
      teamAKey = 'b';
      teamBKey = 'a';
    }
  }

  const play = matchData.play || {};
  const live = play.live || {};
  const innings = play.innings || {};

  // Extract innings scores
  const innA1 = innings[`${teamAKey}_1`];
  const innA2 = innings[`${teamAKey}_2`];
  const innB1 = innings[`${teamBKey}_1`];
  const innB2 = innings[`${teamBKey}_2`];

  const scoreA1 = innA1?.score?.runs ?? 0;
  const wktA1 = innA1?.wickets ?? 0;
  const scoreB1 = innB1?.score?.runs ?? 0;
  const wktB1 = innB1?.wickets ?? 0;

  const scoreA2 = innA2?.score?.runs;
  const wktA2 = innA2?.wickets;
  const scoreB2 = innB2?.score?.runs;
  const wktB2 = innB2?.wickets;

  // Runs display string
  const teamA_runs = scoreA2 !== undefined
    ? `${scoreA1} & ${scoreA2}/${wktA2 ?? 0}`
    : `${scoreA1}/${wktA1}`;

  const teamB_runs = scoreB2 !== undefined
    ? `${scoreB1} & ${scoreB2}/${wktB2 ?? 0}`
    : `${scoreB1}/${wktB1}`;

  const teamA_wickets = scoreA2 !== undefined ? (wktA2 ?? 0) : wktA1;
  const teamB_wickets = scoreB2 !== undefined ? (wktB2 ?? 0) : wktB1;

  const safeNum = (v, fallback = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };

  const roanuzFmtLower = String(matchData.format || '').toLowerCase();
  const isLimitedOvers = roanuzFmtLower !== 'test';
  const rawTarget = safeNum(play.target?.runs, 0);
  const a1Done = Boolean(innA1?.is_completed);
  const b1Done = Boolean(innB1?.is_completed);

  // Active batting and bowling teams (explicitly transition to 2nd innings batting team
  // at innings break or target chase start before 2nd-innings 0.1 ball arrives)
  let liveBattingKey = live.batting_team || (innB1 ? teamBKey : teamAKey);
  if (isLimitedOvers) {
    if (a1Done && !b1Done && (liveBattingKey === teamAKey || matchData.play_status === 'innings_break' || rawTarget > 0)) {
      liveBattingKey = teamBKey;
    } else if (b1Done && !a1Done && (liveBattingKey === teamBKey || matchData.play_status === 'innings_break' || rawTarget > 0)) {
      liveBattingKey = teamAKey;
    }
  }
  const isTeamABatting = liveBattingKey === teamAKey;
  const battingTeam = isTeamABatting ? 'teamA' : 'teamB';
  const battingTeamName = isTeamABatting ? teamAName : teamBName;
  const bowlingTeamName = isTeamABatting ? teamBName : teamAName;

  const expectedLiveInnKey = isLimitedOvers
    ? (isTeamABatting ? `${teamAKey}_1` : `${teamBKey}_1`)
    : live.innings;
  const liveMatchesActiveInn = !live.innings || live.innings === expectedLiveInnKey;
  const activeLimitedInn = isTeamABatting ? innA1 : innB1;

  const currentWickets = liveMatchesActiveInn
    ? (live.score?.wickets ?? (isTeamABatting ? teamA_wickets : teamB_wickets))
    : (activeLimitedInn?.wickets ?? (isTeamABatting ? teamA_wickets : teamB_wickets));
  const currentScore = liveMatchesActiveInn
    ? (live.score?.runs ?? (isTeamABatting ? scoreA1 : scoreB1))
    : (activeLimitedInn?.score?.runs ?? (isTeamABatting ? scoreA1 : scoreB1));

  // Overs
  let currentOvers = 0.0;
  const rawOversSrc = liveMatchesActiveInn ? live.score?.overs : activeLimitedInn?.overs;
  if (Array.isArray(rawOversSrc)) {
    const ovWhole = safeNum(rawOversSrc[0], 0);
    const ovBalls = safeNum(rawOversSrc[1], 0);
    currentOvers = safeNum(`${ovWhole}.${ovBalls}`, 0);
  } else if (rawOversSrc !== undefined && rawOversSrc !== null) {
    currentOvers = safeNum(rawOversSrc, 0);
  }

  // Target and required run rate
  let target = safeNum(play.target?.runs, 0);
  let reqRunRate = "0.00";
  let remRuns = 0;
  let remBalls = 0;

  const maxOvers = safeNum(
    play.overs_per_innings,
    matchData.format === 'test' ? 90 :
      matchData.format === 't20' ? 20 :
        matchData.format === 'oneday' ? 50 :
          matchData.format === 't10' ? 10 : 20
  );
  const totalBallsMax = maxOvers * 6;

  if (target > 0) {
    remRuns = Math.max(0, target - safeNum(currentScore, 0));
    const derivedBalls = Math.floor(currentOvers) * 6 + Math.round((currentOvers % 1) * 10);
    const innBalls = Number.isFinite(Number(live.score?.balls)) ? Number(live.score.balls) : derivedBalls;
    remBalls = Math.max(0, safeNum(totalBallsMax - innBalls, 0));
    if (remBalls > 0 && remRuns > 0) {
      reqRunRate = ((remRuns / remBalls) * 6).toFixed(2);
    }
  }

  // Run Rate
  const runRate = live.score?.run_rate ? Number(live.score.run_rate).toFixed(2) : "0.00";

  // Ball-by-ball thisOver & prevOver calculation (sorted chronologically ascending & over-aligned)
  let thisOver = [];
  let prevOver = [];
  let lastBallText = '';
  let lastBallObj = null;

  const ovWholeLive = Math.floor(currentOvers);
  const ovBallsLive = Array.isArray(live.score?.overs)
    ? safeNum(live.score.overs[1], 0)
    : Math.round((currentOvers % 1) * 10);

  if (ovWholeLive > 0 || ovBallsLive > 0) {
    // When ballsInCurOver > 0 (e.g. [85, 2]), the active over 0-based index is ovWholeLive (85).
    // When ballsInCurOver === 0 (e.g. [85, 0]), the just-completed over 0-based index is ovWholeLive - 1 (84).
    const targetOverZeroIdx = ovBallsLive > 0 ? ovWholeLive : Math.max(0, ovWholeLive - 1);

    const bbbOver = ballByBallData?.data?.over;
    const bbbInnings = bbbOver?.index?.innings;
    const validBbbInnings = !live.innings || !bbbInnings || bbbInnings === live.innings;
    const rawBbbBalls = validBbbInnings && Array.isArray(bbbOver?.balls) ? [...bbbOver.balls] : [];

    // Filter balls belonging to the target over (fallback to all balls in over response only when over_number matches)
    const matchingBbbBalls = rawBbbBalls.filter(
      (b) => Array.isArray(b?.overs) && Number(b.overs[0]) === targetOverZeroIdx
    );
    const overMatchesIndex = Number(bbbOver?.index?.over_number) === targetOverZeroIdx + 1;
    const candidateBbbBalls = matchingBbbBalls.length > 0
      ? matchingBbbBalls
      : (overMatchesIndex ? rawBbbBalls : []);

    candidateBbbBalls.sort(compareRoanuzBalls);

    // Deduplicate identical Roanuz ball keys / legal slots before formatting
    const seenBallKeys = new Set();
    const dedupedBbbBalls = [];
    for (const bObj of candidateBbbBalls) {
      const k = bObj?.key ? `k:${bObj.key}` : (Array.isArray(bObj?.overs) ? `o:${bObj.overs[0]}.${bObj.overs[1]}.${bObj.repr || ''}` : null);
      if (k) {
        if (seenBallKeys.has(k)) continue;
        seenBallKeys.add(k);
      }
      dedupedBbbBalls.push(bObj);
    }

    // Match live.recent_overs_repr entry for the exact same active over + previous over
    const reprList = Array.isArray(live.recent_overs_repr) ? live.recent_overs_repr : [];
    const matchingRepr = reprList.find((o) => Number(o?.overnumber) === targetOverZeroIdx);
    const reprBalls = normalizeThisOverDisplay(
      Array.isArray(matchingRepr?.ball_repr) ? matchingRepr.ball_repr.map(formatReprBadge) : []
    );

    if (targetOverZeroIdx > 0) {
      const prevRepr = reprList.find((o) => Number(o?.overnumber) === targetOverZeroIdx - 1);
      if (Array.isArray(prevRepr?.ball_repr)) {
        prevOver = normalizeThisOverDisplay(prevRepr.ball_repr.map(formatReprBadge));
      }
    }

    // Primary: sorted ballByBall entries for the active over (richer commentary + ball_type + wicket flags).
    // If live.recent_overs_repr is already ahead of ballByBall by >=1 ball, prefer reprBalls so UI & commentary never lag!
    if (dedupedBbbBalls.length > 0 && reprBalls.length <= dedupedBbbBalls.length) {
      thisOver = normalizeThisOverDisplay(dedupedBbbBalls.map(formatRoanuzBallBadge));
      lastBallObj = dedupedBbbBalls[dedupedBbbBalls.length - 1];
      if (lastBallObj) {
        const ovStr = Array.isArray(lastBallObj.overs) ? `${lastBallObj.overs[0]}.${lastBallObj.overs[1]}` : '';
        const rawComment = String(lastBallObj.comment || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
        lastBallText = `${ovStr ? ovStr + ': ' : ''}${rawComment}`;
      }
    } else if (reprBalls.length > 0) {
      thisOver = reprBalls;
      const latestTok = reprBalls[reprBalls.length - 1];
      lastBallText = `${ovWholeLive}.${ovBallsLive}: ${latestTok}`;
    }
  }

  // Active Batsmen
  const striker = live.recent_players?.striker;
  const nonStriker = live.recent_players?.non_striker;
  const batsmen = [];
  if (striker) {
    batsmen.push({
      id: striker.key,
      name: striker.name,
      runs: striker.stats?.runs ?? 0,
      balls: striker.stats?.balls ?? 0,
      fours: striker.stats?.fours ?? 0,
      sixes: striker.stats?.sixes ?? 0,
      strikeRate: striker.stats?.strike_rate ?? (striker.stats?.balls > 0 ? Number(((striker.stats.runs / striker.stats.balls) * 100).toFixed(1)) : 0)
    });
  }
  if (nonStriker) {
    batsmen.push({
      id: nonStriker.key,
      name: nonStriker.name,
      runs: nonStriker.stats?.runs ?? 0,
      balls: nonStriker.stats?.balls ?? 0,
      fours: nonStriker.stats?.fours ?? 0,
      sixes: nonStriker.stats?.sixes ?? 0,
      strikeRate: nonStriker.stats?.strike_rate ?? (nonStriker.stats?.balls > 0 ? Number(((nonStriker.stats.runs / nonStriker.stats.balls) * 100).toFixed(1)) : 0)
    });
  }

  // Active Bowler
  const bowlerObj = live.recent_players?.bowler;
  let bowler = null;
  if (bowlerObj) {
    bowler = {
      id: bowlerObj.key,
      name: bowlerObj.name,
      overs: Array.isArray(bowlerObj.stats?.overs) ? `${bowlerObj.stats.overs[0]}.${bowlerObj.stats.overs[1]}` : (bowlerObj.stats?.overs || 0),
      maidens: bowlerObj.stats?.maiden_overs ?? 0,
      runs: bowlerObj.stats?.runs ?? 0,
      wickets: bowlerObj.stats?.wickets ?? 0,
      economy: bowlerObj.stats?.economy ?? 0
    };
  }

  // Match format
  const roanuzFormat = String(matchData.format || '').toLowerCase();
  const detectedFormat = (roanuzFormat === 'oneday' || roanuzFormat === 'odi' || maxOvers === 50) ? 'ODI' :
    (roanuzFormat === 'test') ? 'TEST' : 'T20';

  // Active Innings count across match (handles limited-overs 2nd innings a_1/b_1 and 4-innings Tests)
  const hasInnStarted = (inn) => Boolean(
    inn && ((inn.score?.runs ?? 0) > 0 || (inn.wickets ?? 0) > 0 || (inn.score?.balls ?? 0) > 0 || inn.is_completed)
  );
  const hasInnPlay = (inn) => Boolean(
    inn && ((inn.score?.runs ?? 0) > 0 || (inn.wickets ?? 0) > 0 || (inn.score?.balls ?? 0) > 0)
  );
  const startedInningsCount = [innA1, innB1, innA2, innB2].filter(hasInnStarted).length;
  const matchInnings = target > 0 && detectedFormat !== 'TEST'
    ? 2
    : Math.max(
        1,
        (live.innings && live.innings.endsWith('2')) ? Math.max(3, startedInningsCount) : startedInningsCount
      );

  // Match status and completion (universal innings-break protection for T10, T20, ODI & TEST)
  const playStatusLower = String(matchData.play_status || '').toLowerCase();
  const BREAK_PLAY_STATUSES = {
    innings_break: 'INNINGS BREAK',
    drinks_break: 'DRINKS BREAK',
    strategic_timeout: 'TIMEOUT',
    tea: 'TEA',
    lunch: 'LUNCH',
    stumps: 'STUMPS',
    rain_delay: 'RAIN DELAY',
    bad_light: 'BAD LIGHT',
    delay: 'DELAYED',
  };
  const NON_INNINGS_BREAK_PAUSES = new Set(['drinks_break', 'strategic_timeout', 'tea', 'lunch', 'stumps', 'rain_delay', 'bad_light', 'delay']);
  const isBreakPlayStatus = Boolean(
    BREAK_PLAY_STATUSES[playStatusLower] ||
    /break|interval|timeout|stump|lunch|tea|rain|light|delay|pause/i.test(playStatusLower)
  );
  const rawWinnerKey = matchData.winner || play.result?.winner;
  const resultTypeLower = String(play.result?.result_type || '').toLowerCase();
  const hasOfficialResult = Boolean(
    rawWinnerKey ||
    ['draw', 'tie', 'no_result', 'abandoned'].includes(resultTypeLower)
  );
  const bothInningsHavePlay = hasInnPlay(innA1) && hasInnPlay(innB1);

  // Determine ordered innings list for universal T10 / T20 / ODI / TEST break detection
  const rawOrder = Array.isArray(play.innings_order) && play.innings_order.length > 0
    ? play.innings_order
    : (detectedFormat === 'TEST' ? [`${teamAKey}_1`, `${teamBKey}_1`, `${teamAKey}_2`, `${teamBKey}_2`] : [`${teamAKey}_1`, `${teamBKey}_1`]);
  const completedCount = rawOrder.filter((k) => Boolean(innings[k]?.is_completed)).length;
  const maxInningsForFmt = detectedFormat === 'TEST' ? 4 : 2;

  const isInferredLimitedBreak = detectedFormat !== 'TEST' && (
    (Boolean(innA1?.is_completed) && !hasInnPlay(innB1)) ||
    (Boolean(innB1?.is_completed) && !hasInnPlay(innA1)) ||
    (target > 0 && ((hasInnPlay(innA1) && !hasInnPlay(innB1)) || (hasInnPlay(innB1) && !hasInnPlay(innA1))))
  );

  // Test match innings break: an innings completed, < 4 innings completed, next innings has zero play yet
  let isInferredTestBreak = false;
  if (detectedFormat === 'TEST' && !hasOfficialResult && !NON_INNINGS_BREAK_PAUSES.has(playStatusLower) && completedCount > 0 && completedCount < maxInningsForFmt) {
    const lastCompletedIdx = rawOrder.reduce((idx, k, i) => (innings[k]?.is_completed ? i : idx), -1);
    const nextInnKey = lastCompletedIdx >= 0 ? rawOrder[lastCompletedIdx + 1] : null;
    const nextInnHasPlay = nextInnKey ? hasInnPlay(innings[nextInnKey]) : false;
    if (!nextInnHasPlay) {
      isInferredTestBreak = true;
    }
  }

  const isExplicitInningsBreak =
    playStatusLower === 'innings_break' ||
    (!NON_INNINGS_BREAK_PAUSES.has(playStatusLower) && /innings[_ ]?break|interval/i.test(playStatusLower));

  const isInningsBreak = !hasOfficialResult && !NON_INNINGS_BREAK_PAUSES.has(playStatusLower) && (
    isExplicitInningsBreak ||
    isInferredLimitedBreak ||
    isInferredTestBreak
  );

  const isFinished =
    !isBreakPlayStatus &&
    !isInningsBreak &&
    (matchData.status === 'completed' || playStatusLower === 'completed') &&
    (hasOfficialResult || (bothInningsHavePlay && detectedFormat !== 'TEST'));
  const status = isFinished ? 'completed' : 'live';
  const oversDisplay = isFinished ? 'Final' : String(currentOvers);

  let winner = null;
  if (isFinished) {
    if (rawWinnerKey === teamAKey) winner = teamAName;
    else if (rawWinnerKey === teamBKey) winner = teamBName;
    else if (resultTypeLower === 'draw') winner = 'DRAW';
    else if (resultTypeLower === 'tie') winner = 'TIE';
    else if (play.result?.msg_winner) {
      if (play.result.msg_winner.toLowerCase().includes(teamAName.toLowerCase())) winner = teamAName;
      else if (play.result.msg_winner.toLowerCase().includes(teamBName.toLowerCase())) winner = teamBName;
    }
  }

  // Toss info
  const tossWinnerKey = matchData.toss?.winner;
  const tossWinner = tossWinnerKey === teamAKey ? teamAName : (tossWinnerKey === teamBKey ? teamBName : null);
  const tossDecision = matchData.toss?.elected || null;

  // Status text
  const statusText = isFinished
    ? (play.result?.msg_winner || 'Finished')
    : (isInningsBreak
      ? 'INNINGS BREAK'
      : (BREAK_PLAY_STATUSES[playStatusLower] ||
        (/break|interval/i.test(playStatusLower) ? 'INNINGS BREAK' : (playStatusLower === 'in_play' ? 'Live' : (matchData.status || 'Live')))));
  const resolvedPlayStatus = isFinished
    ? 'completed'
    : (isInningsBreak ? 'innings_break' : (playStatusLower || 'in_play'));

  // Periods
  const periods = {
    "0": {
      participant1Score: scoreA1,
      participant2Score: scoreB1,
      updatedAt: new Date().toISOString()
    }
  };
  if (innA1) {
    periods["1"] = {
      participant1Score: scoreA1,
      participant2Score: 0,
      updatedAt: new Date().toISOString()
    };
  }
  if (innB1) {
    periods["2"] = {
      participant1Score: 0,
      participant2Score: scoreB1,
      updatedAt: new Date().toISOString()
    };
  }

  // Active Innings Stats (fours, sixes, extras, recentOvers)
  const activeInnObj = innings[live.innings] || (isTeamABatting ? (innA2 || innA1) : (innB2 || innB1)) || {};
  const calcExtraTotal = (ex) => {
    if (!ex) return 0;
    if (typeof ex.total === 'number') return ex.total;
    if (typeof ex === 'number') return ex;
    return (Number(ex.bye || 0) + Number(ex.leg_bye || 0) + Number(ex.wide || 0) + Number(ex.no_ball || 0) + Number(ex.penalty || 0));
  };
  const activePlayersFours = batsmen.reduce((s, b) => s + (Number(b.fours) || 0), 0);
  const activePlayersSixes = batsmen.reduce((s, b) => s + (Number(b.sixes) || 0), 0);

  // Real observed over-by-over run rates & wicket coordinates (never synthetic)
  const prevInnStats = (prevParsedScore?.innings === matchInnings ? prevParsedScore?.inningsStats : null)
    || (matchInDb?.score?.innings === matchInnings ? matchInDb?.score?.inningsStats : null)
    || {};
  const overRateMap = new Map();
  if (Array.isArray(prevInnStats.overRates)) {
    for (const pt of prevInnStats.overRates) {
      if (pt && Number.isFinite(Number(pt.over)) && Number.isFinite(Number(pt.crr))) {
        overRateMap.set(Number(pt.over), { over: Number(pt.over), crr: Number(pt.crr), runs: Number(pt.runs) || 0 });
      }
    }
  }
  const curOversNum = Number(currentOvers) || 0;
  const curBallsTotal = Math.floor(curOversNum) * 6 + Math.round((curOversNum % 1) * 10);
  const curCrrNum = Number(runRate) || (curBallsTotal > 0 ? Number(((safeNum(currentScore, 0) * 6) / curBallsTotal).toFixed(2)) : 0);
  if (curBallsTotal > 0) {
    overRateMap.set(curOversNum, { over: curOversNum, crr: curCrrNum, runs: safeNum(currentScore, 0) });
  }
  const overRates = Array.from(overRateMap.values()).sort((a, b) => a.over - b.over).slice(-60);

  const wicketOverMap = new Map();
  if (Array.isArray(prevInnStats.wicketOvers)) {
    for (const w of prevInnStats.wicketOvers) {
      if (w && Number.isFinite(Number(w.over))) {
        wicketOverMap.set(Number(w.over), { over: Number(w.over), crr: Number(w.crr) || curCrrNum });
      }
    }
  }
  // Extract exact real wicket ball positions from recent_overs_repr / thisOver / prevOver
  const scanOverWickets = (overZeroIdx, tokens = []) => {
    let legalIdx = 0;
    for (const tok of tokens) {
      const upperTok = String(tok || '').toUpperCase();
      const isExtra = upperTok.includes('WD') || upperTok.includes('NB');
      if (!isExtra) legalIdx += 1;
      if (upperTok === 'W' || upperTok.endsWith('+W')) {
        const wOv = Number(`${overZeroIdx}.${Math.min(6, Math.max(1, legalIdx))}`);
        if (!wicketOverMap.has(wOv)) {
          wicketOverMap.set(wOv, { over: wOv, crr: curCrrNum });
        }
      }
    }
  };
  if (Array.isArray(live.recent_overs_repr)) {
    for (const ro of live.recent_overs_repr) {
      if (ro && Number.isFinite(Number(ro.overnumber)) && Array.isArray(ro.ball_repr)) {
        scanOverWickets(Number(ro.overnumber), ro.ball_repr.map(formatReprBadge));
      }
    }
  }
  if (ovWholeLive > 0 || ovBallsLive > 0) {
    const activeOvZero = ovBallsLive > 0 ? ovWholeLive : Math.max(0, ovWholeLive - 1);
    if (thisOver.length > 0) scanOverWickets(activeOvZero, thisOver);
    if (activeOvZero > 0 && prevOver.length > 0) scanOverWickets(activeOvZero - 1, prevOver);
  }
  const wicketOvers = Array.from(wicketOverMap.values()).sort((a, b) => a.over - b.over).slice(-10);

  const buildTeamInnSummary = (innObj) => {
    if (!innObj) return null;
    const r = safeNum(innObj.score?.runs, 0);
    const w = safeNum(innObj.wickets, 0);
    const ovArr = Array.isArray(innObj.overs) ? innObj.overs : null;
    const ov = ovArr ? safeNum(`${ovArr[0]}.${ovArr[1]}`, 0) : safeNum(innObj.overs, 0);
    const balls = ovArr ? (safeNum(ovArr[0], 0) * 6 + safeNum(ovArr[1], 0)) : (Math.floor(ov) * 6 + Math.round((ov % 1) * 10));
    const crr = safeNum(innObj.score?.run_rate, balls > 0 ? Number(((r * 6) / balls).toFixed(2)) : 0);
    return { runs: r, wickets: w, overs: ov, crr };
  };

  const inningsStats = {
    fours: safeNum(activeInnObj.score?.fours ?? activeInnObj.batting_stats?.fours ?? activeInnObj.fours, activePlayersFours),
    sixes: safeNum(activeInnObj.score?.sixes ?? activeInnObj.batting_stats?.sixes ?? activeInnObj.sixes, activePlayersSixes),
    extras: safeNum(activeInnObj.extra_runs?.total ?? calcExtraTotal(activeInnObj.extra_runs ?? activeInnObj.extras ?? activeInnObj.score?.extras), 0),
    oversCount: Array.isArray(activeInnObj.overs) ? Number(`${activeInnObj.overs[0]}.${activeInnObj.overs[1]}`) : currentOvers,
    overRates,
    wicketOvers,
    perInnings: {
      teamA: buildTeamInnSummary(innA2 || innA1),
      teamB: buildTeamInnSummary(innB2 || innB1),
    },
  };

  const prevRunsRaw = prevParsedScore
    ? parseInt(String((isTeamABatting ? prevParsedScore.teamA_runs : prevParsedScore.teamB_runs) || '0').split(/[\/&]/).pop().trim(), 10)
    : null;
  const prevWktsRaw = prevParsedScore
    ? (isTeamABatting ? prevParsedScore.teamA_wickets : prevParsedScore.teamB_wickets)
    : null;
  const ballEvent = classifyBallEvent({
    badge: thisOver.length > 0 ? thisOver[thisOver.length - 1] : null,
    thisOver,
    comment: lastBallText,
    lastBallObj,
    prevRuns: Number.isFinite(prevRunsRaw) ? prevRunsRaw : null,
    prevWickets: Number.isFinite(Number(prevWktsRaw)) ? Number(prevWktsRaw) : null,
    prevOvers: prevParsedScore?.overs ?? matchInDb?.score?.overs ?? null,
    currentRuns: safeNum(currentScore, 0),
    currentWickets: safeNum(currentWickets, 0),
    currentOvers: oversDisplay,
    innings: matchInnings,
    statusText,
    isCompleted: isFinished,
  });

  return {
    matchId: String(matchData.key),
    roanuzMatchKey: matchData.key,
    teamA: matchInDb ? matchInDb.teamA : teamAName,
    teamB: matchInDb ? matchInDb.teamB : teamBName,
    league: matchData.tournament?.name || 'Cricket',
    format: detectedFormat,
    oversPerInnings: maxOvers,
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
    innings: matchInnings,
    statusText,
    playStatus: resolvedPlayStatus,
    isInningsBreak,
    status,
    winner,
    batsmen,
    bowler,
    lastBall: lastBallText,
    lastBallEvent: ballEvent.label,
    lastBallKey: ballEvent.ballKey,
    lastBallSpeakText: ballEvent.speakText,
    tossWinner,
    tossDecision,
    periods,
    lastUpdated: new Date()
  };
}

class RoanuzScoreService {
  constructor() {
    this.memoryCache = new Map(); // matchId -> parsedScore
    this.isSyncing = false;
    this.syncStartedAt = 0;
    this.timer = null;
    this.io = null;
    const configuredPollMs = Number(process.env.ROANUZ_LIVE_POLL_MS);
    this.pollIntervalLive = Number.isFinite(configuredPollMs) && configuredPollMs >= 250 ? configuredPollMs : 400; // 400ms low-latency ball ticker
    this.pollIntervalIdle = 6000;  // 6 seconds when idle / waiting
    this.SYNC_TIMEOUT_MS = 15000;  // Safety timeout

    this.dbWritePending = new Map();  // matchId -> { payload, timer }
    this.DB_WRITE_DEBOUNCE_MS = 350; // Fast DB persistence (~350ms) so REST and reloads stay in sync
    this.cachedActiveMatches = [];
    this.lastFixturesRefreshAt = 0;
    this.fixturesRefreshPromise = null;
    this.roanuzDbMatchCache = new Map(); // roanuzKey -> { matches, fetchedAt }
    this.lastPreTossCheck = new Map(); // roanuzKey -> timestampMs
    this.lastBallByBallCache = new Map(); // roanuzKey -> { data, fetchedAt }
    this.lastBallByBallFetchAt = new Map(); // roanuzKey -> timestampMs
    this.lastMatchDataCache = new Map(); // roanuzKey -> matchData
    this.lastRestPollByMatch = new Map(); // roanuzKey -> timestampMs
    this.lastScoreDbPersistAt = new Map(); // matchDbId -> timestampMs
    this.lastScoreFancyAt = new Map(); // matchDbId -> timestampMs
    this.verifiedActiveEvicted = new Set(); // matchDbId -> ensures stale Supabase/Redis results are purged on startup
    this.lastSyncOk = null;
    this.lastSyncAt = 0;
    this.lastSyncError = null;
    this.lastSyncErrorStatus = null;
    this._lastBackoffLogAt = 0;

    // Instant WebSocket push engine (auto-falls back to adaptive REST polling if WS is quiet/down)
    this.wsService = roanuzWebsocketService;
    this.wsHealthyMs = Number(process.env.ROANUZ_WS_HEALTHY_MS || 15000);
    this.wsSafetyPollMs = Number(process.env.ROANUZ_WS_SAFETY_POLL_MS || 10000);
    this.wsSourceCount = 0;
    this.webhookSourceCount = 0;
    this.pollSourceCount = 0;
    this.lastPushSource = null;
    this.webhookReceivedCount = 0;
    this.webhookIgnoredCount = 0;
    this.webhookErrorCount = 0;
    this.lastWebhookAt = 0;
    this.lastWebhookKey = null;
    this.lastWebhookError = null;
    this.runtimePinnedKeys = new Map(); // roanuzKey -> optional db matchId
    this.lastDbPinnedKeysAt = 0;
    this.cachedDbPinnedKeys = [];
    this.wsService.setMatchUpdateHandler((matchData, source) => {
      return this.processMatchSnapshot(matchData, null, source || 'websocket');
    });
  }

  startWebSocket(io) {
    if (io) this.io = io;
    if (this.wsService && typeof this.wsService.start === 'function') {
      this.wsService.start();
      if (this.cachedActiveMatches.length > 0) {
        this.wsService.syncSubscriptions(this.cachedActiveMatches.map((m) => m.key));
      }
    }
  }

  recordWebhookEvent({ received = false, ignored = false, error = null, matchKey = null } = {}) {
    if (received) {
      this.webhookReceivedCount += 1;
      this.lastWebhookAt = Date.now();
    }
    if (ignored) {
      this.webhookIgnoredCount += 1;
    }
    if (error) {
      this.webhookErrorCount += 1;
      this.lastWebhookError = String(error);
    }
    if (matchKey) {
      this.lastWebhookKey = String(matchKey);
    }
  }

  getPinnedMatchKeys() {
    const raw = process.env.ROANUZ_MATCH_KEYS || process.env.ROANUZ_ALLOWED_MATCH_KEYS || '';
    const parsed = parsePinnedMatchKeys(raw);
    const seen = new Set(parsed.keys);
    const keys = [...parsed.keys];
    const keyToMatchId = new Map(parsed.keyToMatchId);
    for (const [rKey, mId] of this.runtimePinnedKeys.entries()) {
      if (mId) keyToMatchId.set(rKey, mId);
      if (!seen.has(rKey)) {
        seen.add(rKey);
        keys.push(rKey);
      }
    }
    return { keys, keyToMatchId };
  }

  pinMatchKey(roanuzKey, matchId = null) {
    const cleanKey = String(roanuzKey || '').trim();
    if (!cleanKey) return false;
    this.runtimePinnedKeys.set(cleanKey, matchId ? String(matchId).trim() : null);
    this.lastFixturesRefreshAt = 0;
    if (this.wsService && typeof this.wsService.syncSubscriptions === 'function') {
      const allKeys = Array.from(new Set([
        ...this.cachedActiveMatches.map((m) => m.key),
        ...this.getPinnedMatchKeys().keys,
        cleanKey,
      ].filter(Boolean)));
      this.wsService.syncSubscriptions(allKeys);
    }
    return true;
  }

  async _collectLinkedDbMatchKeys() {
    const now = Date.now();
    if (now - this.lastDbPinnedKeysAt < 15000) return this.cachedDbPinnedKeys;
    this.lastDbPinnedKeysAt = now;
    try {
      if (Match.db?.readyState !== 1) return this.cachedDbPinnedKeys;
      const docs = await Match.find({
        roanuzMatchKey: { $nin: [null, ''] },
        status: { $in: ['upcoming', 'live'] },
      }).select('matchId roanuzMatchKey status startTime').lean();
      this.cachedDbPinnedKeys = docs
        .filter((d) => d && d.roanuzMatchKey)
        .map((d) => ({
          key: String(d.roanuzMatchKey).trim(),
          matchId: String(d.matchId || '').trim(),
          status: d.status,
        }));
    } catch (_) {}
    return this.cachedDbPinnedKeys;
  }

  getWebSocketStatus() {
    const ws = this.wsService?.getStatus?.() || null;
    const pinned = this.getPinnedMatchKeys();
    return ws ? {
      ...ws,
      pinnedKeyCount: pinned.keys.length,
      pinnedMatchKeys: pinned.keys,
      lastPushSource: this.lastPushSource,
      counts: {
        websocket: this.wsSourceCount,
        webhook: this.webhookSourceCount,
        poll: this.pollSourceCount,
      },
      webhook: {
        received: this.webhookReceivedCount,
        processed: this.webhookSourceCount,
        ignored: this.webhookIgnoredCount,
        errors: this.webhookErrorCount,
        lastWebhookAt: this.lastWebhookAt ? new Date(this.lastWebhookAt).toISOString() : null,
        lastWebhookKey: this.lastWebhookKey,
        lastWebhookError: this.lastWebhookError,
      },
    } : null;
  }

  /**
   * Non-blocking background refresh of ball-by-ball commentary.
   * Never stalls live_score_update emission waiting for slow commentary JSON.
   */
  _triggerBallByBallRefresh(matchKey) {
    if (!matchKey) return;
    const now = Date.now();
    const lastFetch = this.lastBallByBallFetchAt.get(matchKey) || 0;
    if (now - lastFetch < 900) return;
    this.lastBallByBallFetchAt.set(matchKey, now);

    roanuzClient.getBallByBall(matchKey)
      .then((res) => {
        if (!res) return;
        this.lastBallByBallCache.set(matchKey, { data: res, fetchedAt: Date.now() });
        const latestMatchData = this.lastMatchDataCache.get(matchKey);
        if (latestMatchData) {
          this.processMatchSnapshot(latestMatchData, res, 'bbb_refresh').catch(() => {});
        }
      })
      .catch(() => {});
  }

  /**
   * Unified zero-delay score processing pipeline shared by:
   *  - Roanuz WebSocket push (`on_match_update`)
   *  - Roanuz Webhook push (`POST /api/webhooks/roanuz`)
   *  - Adaptive REST safety-net polling
   */
  async processMatchSnapshot(matchData, ballByBall = null, source = 'poll') {
    if (!matchData || !matchData.key) return 0;
    const key = String(matchData.key);
    this.lastMatchDataCache.set(key, matchData);

    const bbb = ballByBall || this.lastBallByBallCache.get(key)?.data || null;
    if (source === 'websocket') this.wsSourceCount += 1;
    else if (source === 'webhook') this.webhookSourceCount += 1;
    else if (source === 'poll') this.pollSourceCount += 1;
    if (source === 'websocket' || source === 'webhook' || source === 'poll') {
      this.lastPushSource = source;
    }

    // Use 10s in-memory match-doc cache so live ball ticks never wait on MongoDB Atlas
    let targetMatches = null;
    const cachedDb = this.roanuzDbMatchCache.get(key);
    if (cachedDb && Date.now() - cachedDb.fetchedAt < 10000 && cachedDb.matches?.length > 0) {
      targetMatches = cachedDb.matches;
    } else {
      targetMatches = await this.findMatchesInDb(matchData);
      if (targetMatches.length > 0) {
        this.roanuzDbMatchCache.set(key, { matches: targetMatches, fetchedAt: Date.now() });
      }
    }
    if (targetMatches.length === 0) {
      const { isTargetBPExchFixture } = require('./fixtureFilter');
      const candidateFixture = {
        sport: { sportName: 'Cricket' },
        tournament: { tournamentName: matchData.tournament?.name || 'Cricket' },
        participants: {
          participant1Name: matchData.teams?.a?.name || '',
          participant2Name: matchData.teams?.b?.name || '',
        },
        format: matchData.format || '',
        status: { live: true, statusName: 'InPlay' },
        startTime: matchData.start_at ? Number(matchData.start_at) : Math.floor(Date.now() / 1000),
      };
      if (!isTargetBPExchFixture(candidateFixture)) {
        return 0;
      }
      // Auto-create live important match if not in DB so it's instantly bettable & visible
      const newMatchId = key;
      const teamA = matchData.teams?.a?.name || 'Team A';
      const teamB = matchData.teams?.b?.name || 'Team B';
      const league = matchData.tournament?.name || 'Cricket';

      try {
        const roanuzFormat = String(matchData.format || '').toLowerCase();
        const autoFormat = (roanuzFormat === 'oneday' || roanuzFormat === 'odi') ? 'ODI' : (roanuzFormat === 'test' ? 'TEST' : 'T20');
        const created = await Match.create({
          matchId: newMatchId,
          roanuzMatchKey: key,
          teamA,
          teamB,
          league,
          format: autoFormat,
          status: 'live',
          startTime: new Date(matchData.start_at ? matchData.start_at * 1000 : Date.now()),
          score: {
            format: autoFormat
          }
        });
        targetMatches = [created];
        console.log(`[Roanuz] 🆕 Auto-created live match in DB: ${teamA} v ${teamB} (${newMatchId})`);
      } catch (createErr) {
        const existing = await Match.findOne({ matchId: newMatchId });
        if (existing) targetMatches = [existing];
      }
      if (targetMatches.length > 0) {
        this.roanuzDbMatchCache.set(key, { matches: targetMatches, fetchedAt: Date.now() });
      }
    }

    let processedCount = 0;
    for (const matchInDb of targetMatches) {
      const matchDbId = matchInDb ? matchInDb.matchId : key;
      const prevCachedScore = this.memoryCache.get(matchDbId) || this.memoryCache.get(key) || null;
      const parsed = parseRoanuzMatch(matchData, bbb, matchInDb, prevCachedScore);
      if (!parsed) continue;

      // Server-side monotonic guard: delayed REST poll can NEVER regress a fresher WS push
      const wasFalselyCompleted = Boolean(matchInDb && (matchInDb.status === 'completed' || matchInDb.status === 'resulted' || matchInDb.winner));
      if (prevCachedScore && !wasFalselyCompleted && isParsedScoreOlder(parsed, prevCachedScore)) {
        continue;
      }

      processedCount += 1;
      const altDbId = String(matchDbId).startsWith('id') ? String(matchDbId).replace(/^id/, '') : ('id' + String(matchDbId));
      const scoreSig = buildScoreSignature(parsed);
      const scoreChanged = lastEmittedScoreSigs.get(String(matchDbId)) !== scoreSig;
      const tossSig = `${parsed.tossWinner || ''}|${parsed.tossDecision || ''}`;
      const tossChanged = Boolean(parsed.tossWinner && lastEmittedTossSigs.get(String(matchDbId)) !== tossSig);
      const nowMs = Date.now();
      const isNewDelivery = Boolean(parsed.lastBallKey && lastEmittedBallKeys.get(String(matchDbId)) !== parsed.lastBallKey);
      const hasTossResult = Boolean(parsed.tossWinner);
      const needsTossCloseInDb = hasTossResult && (
        matchInDb?.tossWinner !== parsed.tossWinner ||
        (parsed.tossDecision && matchInDb?.tossDecision !== parsed.tossDecision) ||
        matchInDb?.tossMarketStatus !== 'CLOSED' ||
        matchInDb?.tossBackA !== null ||
        matchInDb?.tossLayA !== null
      );

      // Update in-memory cache immediately
      this.memoryCache.set(matchDbId, parsed);
      this.memoryCache.set(altDbId, parsed);
      this.memoryCache.set(key, parsed);

      // Refresh ball-by-ball commentary asynchronously only when score moves or cache is stale
      if ((scoreChanged || !bbb) && source !== 'bbb_refresh') {
        this._triggerBallByBallRefresh(key);
      }

      // ⚡ ZERO-DELAY HOT PATH: Emit Socket.IO score, toss & delivery events BEFORE Redis/DB/Fancy work
      if (this.io && (scoreChanged || isNewDelivery || tossChanged)) {
        const socketPayload = {
          matchId: matchDbId,
          status: parsed.status,
          winner: parsed.winner || null,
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
          playStatus: parsed.playStatus || '',
          isInningsBreak: Boolean(parsed.isInningsBreak),
          batsmen: parsed.batsmen,
          bowler: parsed.bowler,
          lastBall: parsed.lastBall,
          lastBallEvent: parsed.lastBallEvent,
          lastBallKey: parsed.lastBallKey,
          lastBallSpeakText: parsed.lastBallSpeakText,
          lastBallAudioClip: getAudioClipForLabel(parsed.lastBallEvent),
          tossWinner: parsed.tossWinner,
          tossDecision: parsed.tossDecision,
          ...(hasTossResult ? { tossMarketStatus: 'CLOSED', tossSettled: true } : {}),
          periods: parsed.periods,
          source,
          emittedAt: nowMs
        };

        if (scoreChanged || tossChanged) {
          lastEmittedScoreSigs.set(String(matchDbId), scoreSig);
          if (lastEmittedScoreSigs.size > 500) {
            const oldest = lastEmittedScoreSigs.keys().next().value;
            lastEmittedScoreSigs.delete(oldest);
          }
          this.io.emit('live_score_update', socketPayload);
          this.io.emit('live_score_update', { ...socketPayload, matchId: altDbId });
          if (key !== matchDbId && key !== altDbId) {
            this.io.emit('live_score_update', { ...socketPayload, matchId: key });
          }
        }

        // Immediately close Toss Market on UI the instant Roanuz reports toss winner/decision
        if (tossChanged || needsTossCloseInDb) {
          lastEmittedTossSigs.set(String(matchDbId), tossSig);
          if (lastEmittedTossSigs.size > 500) {
            const oldest = lastEmittedTossSigs.keys().next().value;
            lastEmittedTossSigs.delete(oldest);
          }
          const tossClosedPayload = {
            tossMarketStatus: 'CLOSED',
            tossSettled: true,
            tossWinner: parsed.tossWinner,
            tossDecision: parsed.tossDecision || null,
            tossSettledAt: new Date(nowMs).toISOString(),
            tossBackA: null,
            tossLayA: null,
            tossBackB: null,
            tossLayB: null,
            tossDepthBackA: '0',
            tossDepthLayA: '0',
            tossDepthBackB: '0',
            tossDepthLayB: '0'
          };
          for (const tid of new Set([String(matchDbId), String(altDbId), String(key)])) {
            this.io.emit('toss_odds_update', { ...tossClosedPayload, matchId: tid });
          }
        }

        if (isNewDelivery) {
          lastEmittedBallKeys.set(String(matchDbId), parsed.lastBallKey);
          if (lastEmittedBallKeys.size > 500) {
            const oldest = lastEmittedBallKeys.keys().next().value;
            lastEmittedBallKeys.delete(oldest);
          }
          try {
            const oddsApiLiveService = require('./oddsApiLiveService');
            oddsApiLiveService.clearBallChaloo(matchDbId, { emit: false, reason: 'roanuz_delivery' });
            oddsApiLiveService.enforceWinningStageOnScore(matchDbId, parsed, this.io);
            const oddsSyncEngine = require('./oddsSyncEngine');
            oddsSyncEngine.notifyBallEvent(matchDbId, parsed.lastBallEvent);
          } catch (_) {}
          const ballPayload = {
            matchId: String(matchDbId),
            altMatchId: altDbId,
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
            source,
            emittedAt: nowMs,
          };
          this.io.emit('ball_event_update', ballPayload);
          if (this.io.to) {
            this.io.to(`match:${matchDbId}`).emit('ball_event_update', ballPayload);
          }
        }
      }

      // Skip redundant Redis/MongoDB/Fancy churn when nothing changed (< 10s heartbeat)
      const lastPersistAt = this.lastScoreDbPersistAt.get(matchDbId) || 0;
      const shouldPersist = scoreChanged || isNewDelivery || wasFalselyCompleted || parsed.status === 'completed' || (nowMs - lastPersistAt >= 10000);
      if (!shouldPersist) {
        continue;
      }
      this.lastScoreDbPersistAt.set(matchDbId, nowMs);

      // Update Redis cache (12s) and evict stale match cache when score/ball changes
      redisCache.setScore(matchDbId, parsed, 12000).catch(() => { });
      redisCache.setScore(altDbId, parsed, 12000).catch(() => { });
      if (
        !prevCachedScore ||
        prevCachedScore.lastBallKey !== parsed.lastBallKey ||
        prevCachedScore.overs !== parsed.overs ||
        prevCachedScore.teamA_runs !== parsed.teamA_runs ||
        prevCachedScore.teamB_runs !== parsed.teamB_runs
      ) {
        redisCache.del(`bpx:match:${matchDbId}`).catch(() => { });
        redisCache.del(`bpx:match:${altDbId}`).catch(() => { });
      }

      // Debounced DB persistence
      const dbPayload = {
        status: parsed.status,
        format: parsed.format,
        isTestMatch: parsed.format === 'TEST' || Boolean(matchInDb?.isTestMatch),
        roanuzMatchKey: key,
        score: {
          format: parsed.format,
          oversPerInnings: parsed.oversPerInnings,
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
          playStatus: parsed.playStatus || '',
          isInningsBreak: Boolean(parsed.isInningsBreak),
          batsmen: parsed.batsmen,
          bowler: parsed.bowler,
          lastBall: parsed.lastBall,
          lastBallEvent: parsed.lastBallEvent,
          lastBallKey: parsed.lastBallKey,
          lastBallSpeakText: parsed.lastBallSpeakText,
          periods: parsed.periods,
          lastUpdated: new Date()
        },
        winner: parsed.winner,
        lastUpdated: new Date()
      };
      if (parsed.status === 'completed') {
        dbPayload.completedAt = matchInDb?.completedAt || new Date();
      } else {
        dbPayload.completedAt = null;
        if (matchInDb?.marketStatus === 'CLOSED') {
          dbPayload.marketStatus = 'OPEN';
        }
        if (matchInDb?.bookmakerMarketStatus === 'CLOSED') {
          dbPayload.bookmakerMarketStatus = 'OPEN';
        }
      }
      if (parsed.tossWinner) {
        dbPayload.tossWinner = parsed.tossWinner;
        dbPayload.tossMarketStatus = 'CLOSED';
        dbPayload.tossSettled = true;
        dbPayload.tossBackA = null;
        dbPayload.tossLayA = null;
        dbPayload.tossBackB = null;
        dbPayload.tossLayB = null;
        dbPayload.tossDepthBackA = '0';
        dbPayload.tossDepthLayA = '0';
        dbPayload.tossDepthBackB = '0';
        dbPayload.tossDepthLayB = '0';
        if (!matchInDb?.tossSettledAt) {
          dbPayload.tossSettledAt = new Date();
        }
        // Trigger toss bet settlement once when tossWinner transitions from unset to set
        if (!matchInDb?.tossWinner && !matchInDb?.tossSettled) {
          try {
            const { settleToss } = require('./tossOddsEngine');
            settleToss(matchDbId, parsed.tossWinner, this.io, parsed.tossDecision || null).catch(err => {
              console.error('[Roanuz] Toss settlement trigger error:', err.message);
            });
          } catch (_) {}
        }
      }
      if (parsed.tossDecision) dbPayload.tossDecision = parsed.tossDecision;

      const parsedRunsA = parseInt(String(parsed.teamA_runs || '0').split('/')[0], 10) || 0;
      const parsedWktsA = parseInt(String(parsed.teamA_runs || '0').split('/')[1], 10) || Number(parsed.teamA_wickets) || 0;
      const parsedRunsB = parseInt(String(parsed.teamB_runs || '0').split('/')[0], 10) || 0;
      const parsedWktsB = parseInt(String(parsed.teamB_runs || '0').split('/')[1], 10) || Number(parsed.teamB_wickets) || 0;
      const bothTeamsHavePlay = (parsedRunsA > 0 || parsedWktsA > 0) && (parsedRunsB > 0 || parsedWktsB > 0);
      const safeToSettleCompleted = parsed.status === 'completed' && !parsed.isInningsBreak && (Boolean(parsed.winner) || bothTeamsHavePlay);

      if (safeToSettleCompleted) {
        dbPayload.marketStatus = 'CLOSED';
        dbPayload.bookmakerMarketStatus = 'CLOSED';
        dbPayload.tossMarketStatus = 'CLOSED';
        const pending = this.dbWritePending.get(matchDbId);
        if (pending) {
          clearTimeout(pending.timer);
          this.dbWritePending.delete(matchDbId);
        }
        await Match.updateOne({ matchId: matchDbId }, { $set: dbPayload }).catch(() => { });

        const resultCacheService = require('./resultCacheService');
        const { settleMatch } = require('./settlementService');
        const completedDoc = { ...(matchInDb?.toObject ? matchInDb.toObject() : matchInDb), ...dbPayload, matchId: matchDbId };
        await resultCacheService.publishCompletedMatchResult(completedDoc, this.io, { broadcastCatalog: true }).catch(() => { });
        settleMatch(matchDbId, parsed.winner || 'VOID', this.io).catch(err => {
          console.error('[Roanuz] Settlement trigger error:', err.message);
        });
        if (this.wsService && typeof this.wsService.unsubscribeFinishedMatch === 'function') {
          this.wsService.unsubscribeFinishedMatch(key).catch(() => {});
        }
      } else if (wasFalselyCompleted) {
        dbPayload.status = 'live';
        dbPayload.winner = null;
        dbPayload.completedAt = null;
        dbPayload.marketStatus = 'OPEN';
        dbPayload.bookmakerMarketStatus = 'OPEN';
        const pending = this.dbWritePending.get(matchDbId);
        if (pending) {
          clearTimeout(pending.timer);
          this.dbWritePending.delete(matchDbId);
        }
        console.warn(`[Roanuz] ♻️ Reopening falsely-completed live match ${matchInDb.teamA} v ${matchInDb.teamB} (${matchDbId})`);
        await Match.updateOne({ matchId: matchDbId }, { $set: dbPayload }).catch(() => { });
        matchInDb.status = 'live';
        matchInDb.winner = null;
        matchInDb.completedAt = null;
        matchInDb.marketStatus = 'OPEN';
        matchInDb.bookmakerMarketStatus = 'OPEN';

        const resultCacheService = require('./resultCacheService');
        await resultCacheService.evictMatchIds([matchDbId, altDbId, key], { purgeSupabase: true }).catch(() => { });
        if (this.io) {
          const { broadcastActiveCatalog } = require('./matchCatalogService');
          broadcastActiveCatalog(this.io).catch(() => { });
        }
      } else {
        if (!this.verifiedActiveEvicted.has(matchDbId)) {
          this.verifiedActiveEvicted.add(matchDbId);
          const resultCacheService = require('./resultCacheService');
          resultCacheService.evictMatchIds([matchDbId, altDbId, key], { purgeSupabase: true }).catch(() => { });
        }
        this._scheduledDbWrite(matchDbId, dbPayload);
      }

      // Trigger fancy markets pricing only on score changes (or >= 3s throttle) to keep Render CPU free
      if (this.io) {
        const prevFancyAt = this.lastScoreFancyAt.get(matchDbId) || 0;
        if (scoreChanged || isNewDelivery || (nowMs - prevFancyAt >= 3000)) {
          this.lastScoreFancyAt.set(matchDbId, nowMs);
          try {
            const fancyMarketsService = require('./fancyMarketsService');
            fancyMarketsService.handleLiveMatchOdds(matchDbId, this.io);
            const oddsApiLiveService = require('./oddsApiLiveService');
            const hasRealExchangeInDb = Boolean(
              matchInDb?.backOddsA > 1 &&
              matchInDb?.backOddsB > 1 &&
              matchInDb?.bookmaker &&
              matchInDb.bookmaker !== 'synthetic-implied' &&
              !(matchInDb.backOddsA === 1.6 && matchInDb.backOddsB === 2.4)
            );
            const needsLiveScoreOdds =
              parsed.status === 'live' &&
              !oddsApiLiveService.hasFreshExchangeQuotes(matchDbId, 180000) &&
              (
                !matchInDb?.backOddsA ||
                !matchInDb?.backOddsB ||
                matchInDb?.bookmaker === 'synthetic-implied' ||
                (parsed.format === 'TEST' && !matchInDb?.backOddsDraw) ||
                !hasRealExchangeInDb
              );
            if (needsLiveScoreOdds) {
              oddsApiLiveService.syncSyntheticOddsForMatch(matchDbId, this.io).catch(() => { });
            }
          } catch (fErr) { }
        }
      }
    }

    return processedCount;
  }

  /**
   * Schedule a debounced MongoDB write
   */
  _scheduledDbWrite(matchId, payload) {
    const existing = this.dbWritePending.get(matchId);
    if (existing) {
      existing.payload = { ...existing.payload, ...payload };
      return;
    }
    const timer = setTimeout(async () => {
      this.dbWritePending.delete(matchId);
      try {
        await Match.updateOne({ matchId }, { $set: payload });
      } catch (err) {
        console.error(`[Roanuz] DB write error for ${matchId}:`, err.message);
      }
    }, this.DB_WRITE_DEBOUNCE_MS);

    this.dbWritePending.set(matchId, { payload, timer });
  }

  /**
   * Find ALL matching non-completed Match docs in MongoDB (handles reissued Oddspapi fixtures
   * or swapped home/away team docs) and auto-links `roanuzMatchKey`.
   */
  async findMatchesInDb(roanuzMatch) {
    const key = roanuzMatch.key;
    const seenIds = new Set();
    const matched = [];

    const pinnedId = this.getPinnedMatchKeys().keyToMatchId.get(String(key));
    const orClauses = [
      { roanuzMatchKey: key },
      { matchId: key }
    ];
    if (pinnedId) {
      const altPinned = String(pinnedId).startsWith('id') ? String(pinnedId).replace(/^id/, '') : ('id' + String(pinnedId));
      orClauses.push({ matchId: pinnedId }, { matchId: altPinned });
    }
    const directMatches = await Match.find({ $or: orClauses });
    for (const m of directMatches) {
      if (m.roanuzMatchKey !== key) {
        Match.updateOne({ matchId: m.matchId }, { $set: { roanuzMatchKey: key } }).catch(() => {});
        m.roanuzMatchKey = key;
      }
      if (!seenIds.has(m.matchId)) {
        seenIds.add(m.matchId);
        matched.push(m);
      }
    }

    const nameA = roanuzMatch.teams?.a?.name;
    const nameB = roanuzMatch.teams?.b?.name;
    if (nameA && nameB) {
      const normA = normalizeTeamName(nameA);
      const normB = normalizeTeamName(nameB);
      const roanuzStartMs = roanuzMatch.start_at ? Number(roanuzMatch.start_at) * 1000 : null;
      const isTest = String(roanuzMatch.format || '').toLowerCase() === 'test' ||
        /\btest\b/i.test(String(roanuzMatch.tournament?.name || roanuzMatch.name || ''));
      const isActivelyLiveInRoanuz = (
        ['started', 'live'].includes(String(roanuzMatch.status || '').toLowerCase()) ||
        ['in_play', 'innings_break', 'stumps', 'drinks_break', 'tea', 'lunch'].includes(String(roanuzMatch.play_status || '').toLowerCase())
      ) && !roanuzMatch.winner;
      const maxWindowHours = isTest ? 130 : 30;

      // Prefer active matches, but also include falsely-completed matches when Roanuz confirms the match is still live
      const statusScope = isActivelyLiveInRoanuz ? ['live', 'upcoming', 'completed'] : ['live', 'upcoming'];
      const candidates = await Match.find({
        status: { $in: statusScope }
      }).select('matchId teamA teamB startTime status isTestMatch roanuzMatchKey marketStatus').lean();

      for (const cand of candidates) {
        if (seenIds.has(cand.matchId)) continue;
        const candA = normalizeTeamName(cand.teamA);
        const candB = normalizeTeamName(cand.teamB);

        const matchDirect = candA === normA && candB === normB;
        const matchReversed = candA === normB && candB === normA;
        if (!matchDirect && !matchReversed) continue;

        // Guard against linking a future match in a multi-game bilateral series
        if (roanuzStartMs && cand.startTime) {
          const diffHours = Math.abs(new Date(cand.startTime).getTime() - roanuzStartMs) / 3600000;
          if (diffHours > maxWindowHours) continue;
        }

        const updatePatch = { roanuzMatchKey: key };
        if (isTest) updatePatch.isTestMatch = true;
        if (cand.status === 'completed' && isActivelyLiveInRoanuz) {
          updatePatch.status = 'live';
          updatePatch.winner = null;
          updatePatch.completedAt = null;
          if (cand.marketStatus === 'CLOSED') updatePatch.marketStatus = 'OPEN';
          console.warn(`[Roanuz] ♻️ Reopening falsely-completed match ${cand.teamA} v ${cand.teamB} (${cand.matchId}) — live in Roanuz (${roanuzMatch.status}/${roanuzMatch.play_status})`);
        }

        await Match.updateOne({ matchId: cand.matchId }, { $set: updatePatch }).catch(() => { });
        cand.roanuzMatchKey = key;
        if (updatePatch.status) cand.status = updatePatch.status;
        if (updatePatch.winner !== undefined) cand.winner = updatePatch.winner;
        if (isTest) cand.isTestMatch = true;
        seenIds.add(cand.matchId);
        matched.push(cand);
        console.log(`[Roanuz] 🔗 Linked ${cand.teamA} v ${cand.teamB} (DB matchId: ${cand.matchId}) → Roanuz ${key}`);
      }
    }

    return matched;
  }

  /**
   * Find first matching match in MongoDB by Roanuz key or fuzzy team matching
   */
  async findMatchInDb(roanuzMatch) {
    const all = await this.findMatchesInDb(roanuzMatch);
    return all[0] || null;
  }

  async _refreshFixturesSnapshot() {
    if (this.fixturesRefreshPromise) return this.fixturesRefreshPromise;
    this.fixturesRefreshPromise = (async () => {
      const activeMatches = [];
      const preTossCandidates = [];
      const seenActiveKeys = new Set();
      let fixturesErr = null;

      try {
        const fixturesData = await roanuzClient.getFixtures();
        const days = fixturesData?.data?.month?.days || [];
        const nowSec = Math.floor(Date.now() / 1000);
        for (const d of days) {
          for (const m of (d.matches || [])) {
            const mStatus = String(m.status || '').toLowerCase();
            const mPlayStatus = String(m.play_status || '').toLowerCase();
            const isActiveOrBreak =
              mStatus === 'started' ||
              mStatus === 'live' ||
              [
                'in_play',
                'innings_break',
                'drinks_break',
                'strategic_timeout',
                'stumps',
                'tea',
                'lunch',
                'rain_delay',
                'bad_light',
                'delay',
              ].includes(mPlayStatus);
            if (isActiveOrBreak && mStatus !== 'completed') {
              activeMatches.push(m);
              if (m.key) seenActiveKeys.add(String(m.key));
            } else if (
              m.status !== 'completed' &&
              m.start_at &&
              m.start_at >= nowSec - 45 * 60 &&
              m.start_at <= nowSec + 45 * 60
            ) {
              const lastChk = this.lastPreTossCheck.get(m.key) || 0;
              if (Date.now() - lastChk >= 15000) {
                this.lastPreTossCheck.set(m.key, Date.now());
                preTossCandidates.push(m);
              }
            }
          }
        }
      } catch (err) {
        fixturesErr = err;
      }

      // Always include pinned match keys (ROANUZ_MATCH_KEYS) AND active DB-linked roanuzMatchKey docs
      // so match-specific Roanuz access works even when /fixtures/ is restricted (e.g. HTTP 403).
      const pinned = this.getPinnedMatchKeys();
      const dbLinked = await this._collectLinkedDbMatchKeys();
      for (const pk of pinned.keys) {
        if (!seenActiveKeys.has(pk)) {
          seenActiveKeys.add(pk);
          activeMatches.push({ key: pk, pinned: true, status: 'live' });
        }
      }
      for (const d of dbLinked) {
        if (d.key && !seenActiveKeys.has(d.key)) {
          seenActiveKeys.add(d.key);
          activeMatches.push({ key: d.key, matchId: d.matchId, dbLinked: true, status: d.status });
        }
      }

      this.cachedActiveMatches = activeMatches;
      this.lastFixturesRefreshAt = Date.now();
      // Keep Roanuz Webhook + WebSocket subscribed to every live, pre-toss, pinned & DB-linked match
      if (this.wsService && typeof this.wsService.syncSubscriptions === 'function') {
        const allPushKeys = [...activeMatches, ...preTossCandidates].map((m) => m.key).filter(Boolean);
        if (allPushKeys.length > 0) {
          this.wsService.syncSubscriptions(allPushKeys);
        }
      }

      if (fixturesErr && activeMatches.length === 0 && preTossCandidates.length === 0) {
        this.fixturesRefreshPromise = null;
        throw fixturesErr;
      }
      this.fixturesRefreshPromise = null;
      return { activeMatches, preTossCandidates };
    })();
    return this.fixturesRefreshPromise;
  }

  /**
   * Master sync function called by polling loop
   */
  async syncLiveScores(io = null) {
    if (io && !this.io) this.io = io;

    // Mutual exclusion with safety timeout
    if (this.isSyncing) {
      if (Date.now() - this.syncStartedAt > this.SYNC_TIMEOUT_MS) {
        console.warn('[Roanuz] Mutex held too long — releasing lock');
        this.isSyncing = false;
      } else {
        return;
      }
    }

    this.isSyncing = true;
    this.syncStartedAt = Date.now();

    try {
      // 1. Use cached active fixtures during fast 500ms ball ticks; refresh fixtures in background every 8s
      let activeMatches = this.cachedActiveMatches;
      let preTossCandidates = [];
      const fixturesAge = Date.now() - this.lastFixturesRefreshAt;
      if (this.cachedActiveMatches.length === 0 || fixturesAge >= 60000) {
        const snap = await this._refreshFixturesSnapshot();
        activeMatches = snap.activeMatches;
        preTossCandidates = snap.preTossCandidates;
      } else if (fixturesAge >= 8000) {
        this._refreshFixturesSnapshot().catch(() => {});
      }

      // Check pre-match toss declarations (happens 10-30m before first ball)
      for (const candMatch of preTossCandidates) {
        try {
          const matchDetail = await roanuzClient.getMatch(candMatch.key);
          const matchData = matchDetail?.data;
          if (!matchData?.toss?.winner) continue;
          const matchInDb = await this.findMatchInDb(matchData);
          if (!matchInDb) continue;

          const parsedPre = parseRoanuzMatch(matchData, null, matchInDb);
          if (!parsedPre?.tossWinner) continue;

          const needsDbUpdate =
            matchInDb.tossWinner !== parsedPre.tossWinner ||
            matchInDb.tossDecision !== parsedPre.tossDecision ||
            matchInDb.tossMarketStatus !== 'CLOSED';

          if (needsDbUpdate) {
            const wasUnsettled = !matchInDb.tossWinner && !matchInDb.tossSettled;
            await Match.updateOne(
              { matchId: matchInDb.matchId },
              {
                $set: {
                  tossWinner: parsedPre.tossWinner,
                  tossDecision: parsedPre.tossDecision || null,
                  tossMarketStatus: 'CLOSED',
                  tossSettled: true,
                  ...(!matchInDb.tossSettledAt ? { tossSettledAt: new Date() } : {}),
                  tossBackA: null,
                  tossLayA: null,
                  tossBackB: null,
                  tossLayB: null,
                  tossDepthBackA: '0',
                  tossDepthLayA: '0',
                  tossDepthBackB: '0',
                  tossDepthLayB: '0',
                  lastUpdated: new Date()
                }
              }
            ).catch(() => { });

            lastEmittedTossSigs.set(String(matchInDb.matchId), `${parsedPre.tossWinner || ''}|${parsedPre.tossDecision || ''}`);

            if (this.io) {
              const altId = String(matchInDb.matchId).startsWith('id')
                ? String(matchInDb.matchId).replace(/^id/, '')
                : ('id' + String(matchInDb.matchId));
              for (const tid of [matchInDb.matchId, altId]) {
                this.io.emit('toss_odds_update', {
                  matchId: tid,
                  tossMarketStatus: 'CLOSED',
                  tossSettled: true,
                  tossWinner: parsedPre.tossWinner,
                  tossDecision: parsedPre.tossDecision || null,
                  tossSettledAt: new Date().toISOString(),
                  tossBackA: null,
                  tossLayA: null,
                  tossBackB: null,
                  tossLayB: null,
                  tossDepthBackA: '0',
                  tossDepthLayA: '0',
                  tossDepthBackB: '0',
                  tossDepthLayB: '0'
                });
                this.io.emit('live_score_update', {
                  matchId: tid,
                  status: matchInDb.status,
                  tossMarketStatus: 'CLOSED',
                  tossSettled: true,
                  tossWinner: parsedPre.tossWinner,
                  tossDecision: parsedPre.tossDecision || null
                });
              }
            }

            if (wasUnsettled) {
              try {
                const { settleToss } = require('./tossOddsEngine');
                settleToss(matchInDb.matchId, parsedPre.tossWinner, this.io, parsedPre.tossDecision || null).catch(() => {});
              } catch (_) {}
            }
          }
        } catch (_) { }
      }

      await Promise.all(activeMatches.map(async (activeMatch) => {
        try {
          const matchKey = String(activeMatch.key);
          // Smart WS-first cadence: when Roanuz WebSocket is actively pushing updates for this match,
          // step REST down to a light 10s safety-net reconciliation poll instead of spamming HTTP.
          if (this.wsService?.isMatchFresh?.(matchKey, this.wsHealthyMs)) {
            const lastRest = this.lastRestPollByMatch.get(matchKey) || 0;
            if (Date.now() - lastRest < this.wsSafetyPollMs) {
              return;
            }
          }
          this.lastRestPollByMatch.set(matchKey, Date.now());

          // ZERO-BLOCK: Never wait for ball-by-ball commentary before emitting getMatch()!
          // Fire ball-by-ball refresh asynchronously; processMatchSnapshot uses latest cached bbb immediately.
          this._triggerBallByBallRefresh(matchKey);

          const matchDetail = await roanuzClient.getMatch(matchKey);
          const matchData = matchDetail?.data;
          if (!matchData) return;

          await this.processMatchSnapshot(matchData, null, 'poll');
        } catch (mErr) {
          console.warn(`[Roanuz] Error syncing match ${activeMatch.key}:`, mErr.message);
        }
      }));

      this.lastSyncOk = true;
      this.lastSyncAt = Date.now();
      this.lastSyncError = null;
      this.lastSyncErrorStatus = null;
      return activeMatches.length;
    } catch (err) {
      this.lastSyncOk = false;
      this.lastSyncError = err.message;
      this.lastSyncErrorStatus = err.response?.status || err.status || roanuzClient.lastErrorStatus || this.lastSyncErrorStatus || null;
      if (err.isBackoff) {
        if (Date.now() - this._lastBackoffLogAt >= 30000) {
          this._lastBackoffLogAt = Date.now();
          console.warn('[Roanuz] ⚠️ Live sync paused:', err.message);
        }
      } else {
        console.error('[Roanuz] ❌ Live sync error:', err.message);
      }
      return 0;
    } finally {
      this.isSyncing = false;
    }
  }

  /**
   * Start master real-time live score engine loop
   */
  startLiveScoreEngine(io) {
    this.io = io;
    console.log('⚡ [Roanuz] Starting real-time Live Score Engine (sub-2s ball ticker)...');

    const runLoop = async () => {
      try {
        const liveCount = await this.syncLiveScores(this.io);
        const delay = liveCount > 0 ? this.pollIntervalLive : this.pollIntervalIdle;
        this.timer = setTimeout(runLoop, delay);
      } catch (e) {
        this.timer = setTimeout(runLoop, this.pollIntervalIdle);
      }
    };

    runLoop();
  }

  /**
   * Stop loop and WebSocket client
   */
  stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.wsService?.stop?.();
  }

  /**
   * Get cached live score for a specific matchId
   */
  async getLiveScore(matchId) {
    if (!matchId) return null;
    const cleanId = String(matchId);
    const altId = cleanId.startsWith('id') ? cleanId.replace(/^id/, '') : ('id' + cleanId);

    // 1. In-process cache (0ms)
    if (this.memoryCache.has(cleanId)) return this.memoryCache.get(cleanId);
    if (this.memoryCache.has(altId)) return this.memoryCache.get(altId);

    // 2. Redis cache (sub-5ms)
    const cached = await redisCache.getScore(cleanId).catch(() => null) ||
      await redisCache.getScore(altId).catch(() => null);
    if (cached) {
      this.memoryCache.set(cleanId, cached);
      this.memoryCache.set(altId, cached);
      return cached;
    }

    // 3. Fallback to MongoDB (only when connected)
    if (Match.db?.readyState === 1) {
      const match = await Match.findOne({
        $or: [
          { matchId: cleanId },
          { matchId: altId },
          { roanuzMatchKey: cleanId },
          { roanuzMatchKey: altId }
        ]
      }).lean();

      if (match && match.score) {
        const scoreObj = {
          matchId: match.matchId,
          teamA: match.teamA,
          teamB: match.teamB,
          league: match.league,
          status: match.status,
          ...match.score
        };
        this.memoryCache.set(cleanId, scoreObj);
        this.memoryCache.set(altId, scoreObj);
        return scoreObj;
      }
    }

    return null;
  }

  /**
   * Align a live score object from a sibling match doc (which may have teamA/teamB swapped)
   * onto the requested match's teamA/teamB order.
   */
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

  /**
   * Resolves the freshest live score for a match doc, falling back to any active
   * sibling match in memoryCache or MongoDB sharing the same teams within 30h.
   */
  async getLiveScoreForMatch(match) {
    if (!match) return null;
    const hasProgress = (s) => Boolean(
      s && ((s.overs && s.overs !== '0' && s.overs !== '0.0') ||
        (parseInt(String(s.teamA_runs || '0').split('/')[0], 10) || 0) > 0 ||
        (parseInt(String(s.teamB_runs || '0').split('/')[0], 10) || 0) > 0)
    );

    const direct = await this.getLiveScore(match.matchId) ||
      (match.roanuzMatchKey ? await this.getLiveScore(match.roanuzMatchKey) : null);
    if (hasProgress(direct)) return direct;

    // Search memoryCache by team names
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

      // Search MongoDB siblings with live Roanuz scores (within 30h window)
      if (Match.db?.readyState === 1) {
        const siblings = await Match.find({
          matchId: { $ne: match.matchId },
          status: { $in: ['live', 'completed'] },
        }).select('matchId teamA teamB startTime status score').lean();
        const targetStartMs = match.startTime ? new Date(match.startTime).getTime() : null;
        for (const sib of siblings) {
          const sA = normalizeTeamName(sib.teamA);
          const sB = normalizeTeamName(sib.teamB);
          if (!((sA === tA && sB === tB) || (sA === tB && sB === tA))) continue;
          if (targetStartMs && sib.startTime) {
            const diffH = Math.abs(new Date(sib.startTime).getTime() - targetStartMs) / 3600000;
            if (diffH > 30) continue;
          }
          if (hasProgress(sib.score)) {
            return this.alignScoreToMatchTeams({
              matchId: match.matchId,
              teamA: sib.teamA,
              teamB: sib.teamB,
              ...sib.score,
            }, match);
          }
        }
      }
    }

    return direct;
  }
}

const serviceInstance = new RoanuzScoreService();

module.exports = {
  roanuzScoreService: serviceInstance,
  parseRoanuzMatch,
  parsePinnedMatchKeys,
  formatRoanuzBallBadge,
  formatReprBadge,
  normalizeThisOverDisplay,
  compareRoanuzBalls,
};
