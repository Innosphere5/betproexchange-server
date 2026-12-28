// services/pricing/pricingEngine.js
// Orchestrates calibrated Monte Carlo simulation pricing for Fancy 2, Figure, and Even/Odd markets.
// Implements ODDS_CALCULATION_CONTEXT.md Sections 2, 3, 4, 5.

import * as O from './odds-calc.reference.js';

const stateSeqMap = new Map(); // matchId -> stateSeq

/** Parse overs string like "35.1" or "9.2" into legal balls bowled */
export function parseLegalBalls(oversStr) {
  if (!oversStr) return 0;
  const parts = String(oversStr).trim().split('.');
  const overs = parseInt(parts[0], 10) || 0;
  const balls = parseInt(parts[1], 10) || 0;
  return overs * 6 + Math.min(balls, 6);
}

/** Extract total runs from score object or string like "211/5" */
export function parseRuns(scoreVal) {
  if (scoreVal === undefined || scoreVal === null) return 0;
  if (typeof scoreVal === 'number') return scoreVal;
  const runsStr = typeof scoreVal === 'string' ? scoreVal : (scoreVal.teamA_runs || scoreVal.teamB_runs || scoreVal.runs || '0');
  const val = parseInt(String(runsStr).split(/[\/-]/)[0], 10);
  return isNaN(val) ? 0 : val;
}

/** Detect match format: 'T20' | 'ODI' | 'TEST' */
export function detectFormat(match) {
  // 1. Explicit format string on match or match.score
  const rawFmt = String(match?.format || match?.score?.format || '').toLowerCase();
  if (rawFmt === 'test' || rawFmt === 'first_class') return 'TEST';
  if (rawFmt === 'oneday' || rawFmt === 'odi' || rawFmt === 'one_day' || rawFmt === '50_over') return 'ODI';
  if (rawFmt === 't20' || rawFmt === 'twenty20' || rawFmt === 't10') return 'T20';

  // 2. Overs per innings from play or score
  const oversPerInn = Number(match?.oversPerInnings || match?.score?.oversPerInnings || match?.play?.overs_per_innings);
  if (oversPerInn > 20) return 'ODI';
  if (oversPerInn > 0 && oversPerInn <= 20) return 'T20';

  // 3. Current live overs bowled: over 20 bowled cannot be T20!
  const oversStr = String(match?.score?.overs || '');
  const legalBalls = parseLegalBalls(oversStr);
  if (legalBalls > 300) return 'TEST';
  if (legalBalls > 120) return 'ODI';

  // 4. Text matching on league, tournament, team names, match title
  const str = `${match?.league || ''} ${match?.tournament?.name || ''} ${match?.name || ''} ${match?.teamA || ''} ${match?.teamB || ''}`.toLowerCase();
  if (/\b(t10|ten10|t-10|10 overs|10-over|ecs|ecl|max 60|max60|abu dhabi t10|zim afro)\b/i.test(str)) {
    return 'T20'; // T10 uses short limited-overs pricing curve (never TEST)
  }
  if (/\b(odi|one day|one-day|list a|list-a|cwc|world cup|champions trophy|50 overs?|league two)\b/i.test(str)) {
    return 'ODI';
  }
  if (/\b(t20|t20i|d20|twenty20|twenty-20|twenty 20|ipl|psl|bbl|wbbl|cpl|the hundred|sa20|ilt20|international league|mlc|wpl|blast|super smash)\b/i.test(str)) {
    return 'T20';
  }
  if (Boolean(match?.isTestMatch || match?.backOddsDraw != null || /\b(test|ashes|border gavaskar|wtc|sheffield|ranji|quaid|first class|first-class|4-day|5-day)\b/i.test(str))) {
    return 'TEST';
  }
  return 'T20';
}

/** Get short team abbreviation (e.g. "Australia" -> "AUS-L", "England" -> "ENG-L") */
export function getShortTeamCode(teamName) {
  if (!teamName) return 'TEAM';
  const clean = teamName.trim();
  const lower = clean.toLowerCase();
  if (lower.includes('south africa')) return 'SA-L';
  if (lower.includes('west indies')) return 'WI-L';
  if (lower.includes('australia')) return 'AUS-L';
  if (lower.includes('pakistan')) return 'PAK-L';
  if (lower.includes('india')) return 'IND-L';
  if (lower.includes('england')) return 'ENG-L';
  if (lower.includes('bangladesh')) return 'BAN-L';
  if (lower.includes('sri lanka') || lower.includes('srilanka')) return 'SL-L';
  if (lower.includes('new zealand') || lower.includes('newzealand')) return 'NZ-L';
  if (lower.includes('afghanistan')) return 'AFG-L';
  if (lower.includes('ireland')) return 'IRE';
  if (lower.includes('netherlands')) return 'NED';
  if (lower.includes('scotland')) return 'SCO';
  if (lower.includes('zimbabwe')) return 'ZIM';

  const words = clean.split(/\s+/);
  if (words.length >= 2) {
    return words.map(w => w[0].toUpperCase()).join('');
  }
  return clean.slice(0, 4).toUpperCase();
}

/**
 * Resolve canonical active batting state (handling limited-overs innings break / start of 2nd innings
 * when feed briefly holds 1st-innings overs=20.0 or teamA until ball 0.1 of 2nd innings is bowled).
 */
export function resolveEffectiveBattingState(match = {}) {
  const formatKey = detectFormat(match);
  const maxBalls = formatKey === 'ODI' ? 300 : (formatKey === 'TEST' ? Infinity : 120);
  const maxOvers = formatKey === 'ODI' ? 50 : (formatKey === 'TEST' ? 100 : 20);
  const sc = match.score || {};

  const teamARuns = parseRuns(sc.teamA_runs);
  const teamBRuns = parseRuns(sc.teamB_runs);
  let battingTeamKey = sc.battingTeam || (sc.teamB_runs && sc.teamB_runs !== '0/0' && sc.teamB_runs !== '0' ? 'teamB' : 'teamA');
  let rawLegalBalls = parseLegalBalls(sc.overs);
  const target = (sc.target && Number(sc.target) > 0) ? Number(sc.target) : null;
  const rawInnings = Number(sc.innings) || 0;
  const isBreakOrInnings2 = formatKey !== 'TEST' && (
    rawInnings >= 2 ||
    target !== null ||
    /innings\s*break/i.test(String(sc.statusText || '')) ||
    (rawLegalBalls >= maxBalls && ((teamARuns > 0 && teamBRuns === 0) || (teamBRuns > 0 && teamARuns === 0)))
  );

  if (isBreakOrInnings2) {
    if (battingTeamKey === 'teamA' && teamARuns > 0 && (rawLegalBalls >= maxBalls || (target && teamARuns + 1 === target) || teamBRuns === 0)) {
      // Only flip when 1st innings of teamA actually ended (target set, innings break, or max overs done)
      if (rawLegalBalls >= maxBalls || (target && teamARuns + 1 === target && teamBRuns === 0) || /innings\s*break/i.test(String(sc.statusText || ''))) {
        battingTeamKey = 'teamB';
        if (teamBRuns === 0 && rawLegalBalls >= maxBalls) rawLegalBalls = 0;
      }
    } else if (battingTeamKey === 'teamB' && teamBRuns > 0 && (rawLegalBalls >= maxBalls || (target && teamBRuns + 1 === target && teamARuns === 0))) {
      if (rawLegalBalls >= maxBalls || (target && teamBRuns + 1 === target && teamARuns === 0) || /innings\s*break/i.test(String(sc.statusText || ''))) {
        battingTeamKey = 'teamA';
        if (teamARuns === 0 && rawLegalBalls >= maxBalls) rawLegalBalls = 0;
      }
    }
  }

  const isTeamABatting = battingTeamKey === 'teamA';
  const battingTeamName = (sc.battingTeamName && battingTeamKey === sc.battingTeam)
    ? sc.battingTeamName
    : ((isTeamABatting ? match.teamA : match.teamB) || 'Batting Team');
  const bowlingTeamName = (sc.bowlingTeamName && battingTeamKey === sc.battingTeam)
    ? sc.bowlingTeamName
    : ((isTeamABatting ? match.teamB : match.teamA) || 'Bowling Team');

  const rawRunsStr = isTeamABatting ? (sc.teamA_runs || sc.runs) : (sc.teamB_runs || sc.runs);
  const runs = parseRuns(rawRunsStr);
  const wickets = (typeof sc.wickets === 'number' && battingTeamKey === sc.battingTeam)
    ? sc.wickets
    : (isTeamABatting
      ? (sc.teamA_wickets ?? (String(sc.teamA_runs || '').includes('/') ? parseInt(String(sc.teamA_runs).split('/')[1], 10) || 0 : 0))
      : (sc.teamB_wickets ?? (String(sc.teamB_runs || '').includes('/') ? parseInt(String(sc.teamB_runs).split('/')[1], 10) || 0 : 0)));
  const legalBalls = Math.min(maxBalls, Math.max(0, rawLegalBalls));
  const curInnings = rawInnings >= 2 ? rawInnings : (isBreakOrInnings2 ? 2 : 1);

  return {
    formatKey,
    maxOvers,
    maxBalls,
    battingTeamKey,
    battingTeamName,
    bowlingTeamName,
    shortBatting: getShortTeamCode(battingTeamName),
    shortBowling: getShortTeamCode(bowlingTeamName),
    runs: Math.max(0, runs),
    wickets: Math.min(10, Math.max(0, wickets)),
    legalBalls,
    target,
    curInnings,
  };
}

/**
 * Pick bpexch.live-style same-line Fancy quote (e.g. 187/187 at 90/110 or 22/22 at 90/110)
 * strictly ensuring Back rate <= 100 and Lay rate >= 100 on 5-point increments (never inverted 110/90).
 */
function pickBpexchSameLine(stats) {
  if (!stats) return null;
  let bestSl = null;
  let bestDist = Infinity;
  const loL = Math.max(1, Math.floor(stats.quantile(0.25)));
  const hiL = Math.max(loL, Math.ceil(stats.quantile(0.75)));
  for (let L = loL; L <= hiL; L++) {
    const r = O.rateForLine(stats, L, { margin: 0.005, step: 5, rounding: 'nearest' });
    if (r.rateYes >= 80 && r.rateYes <= 100 && r.rateNo >= 100 && r.rateNo <= 125 && r.rateNo > r.rateYes) {
      const dist = Math.abs(r.p - 0.525);
      if (dist < bestDist) {
        bestDist = dist;
        bestSl = { line: L, rateYes: r.rateYes, rateNo: r.rateNo };
      }
    }
  }
  return bestSl;
}

/**
 * Compute calibrated Monte Carlo odds for Fancy 2, Figure, and Even/Odd markets.
 * Recompute on every state change and every 5s.
 */
export function computeMatchOdds(match, options = {}) {
  if (!match) return null;

  const matchId = String(match.matchId || match.id || 'match');
  const now = options.now || Date.now();
  const eff = resolveEffectiveBattingState(match);
  const {
    formatKey,
    maxOvers,
    battingTeamName,
    bowlingTeamName,
    shortBatting,
    shortBowling,
    runs,
    wickets,
    legalBalls,
    target,
    curInnings,
  } = eff;

  const isLive = match.status === 'live' ||
    match.inplay === true ||
    match.status === 'inplay' ||
    match.status === 'started' ||
    Boolean(match.score?.overs && match.score.overs !== '0' && match.score.overs !== '0.0' && match.score.overs !== 'Final');

  // Increment stateSeq
  let stateSeq = (stateSeqMap.get(matchId) || 0) + 1;
  if (options.stateSeq) stateSeq = options.stateSeq;
  stateSeqMap.set(matchId, stateSeq);

  const LIVE_FORMATS = {
    T20: {
      maxBalls: 120,
      pseudoBalls: 48,
      wktScale: [1.0, 0.99, 0.98, 0.96, 0.93, 0.89, 0.83, 0.75, 0.63, 0.48],
      phases: [
        { from: 0,  rpo: 8.4,  wkt: 0.038 }, // Powerplay (overs 1-6)
        { from: 36, rpo: 8.4,  wkt: 0.038 }, // Early-middle (overs 7-10)
        { from: 60, rpo: 9.9,  wkt: 0.042 }, // Late-middle (overs 11-15)
        { from: 90, rpo: 12.6, wkt: 0.058 }, // Death overs (overs 16-20)
      ]
    },
    ODI: {
      maxBalls: 300,
      pseudoBalls: 54,
      phases: [
        { from: 0, rpo: 5.5, wkt: 0.0215 },
        { from: 60, rpo: 5.5, wkt: 0.0235 },
        { from: 240, rpo: 8.6, wkt: 0.045 }
      ]
    },
    TEST: O.FORMATS.TEST,
  };
  const fmt = LIVE_FORMATS[formatKey] || LIVE_FORMATS.T20;
  const currentOver = Math.floor(legalBalls / 6);

  const st = {
    runs,
    wickets,
    legalBalls,
    target
  };

  let lambda = O.liveLambda(fmt, st);
  // In limited-overs 2nd innings, anchor initial tempo to target/pitch par before sufficient balls are bowled
  if (formatKey !== 'TEST' && curInnings >= 2 && target > 0) {
    const parTarget = formatKey === 'ODI' ? 280 : 168;
    const targetScale = O.clamp(target / parTarget, 0.85, 1.25);
    const wPrior = fmt.pseudoBalls / (fmt.pseudoBalls + st.legalBalls);
    lambda = O.clamp(wPrior * (lambda * targetScale) + (1 - wPrior) * lambda, 0.70, 1.50);
  }
  const baseSeed = (stateSeq * 10007 + legalBalls * 31 + runs * 17) & 0x7fffffff;

  // Optional Betfair Exchange market anchoring: when real Betfair Fancy quotes exist for
  // an active over/innings line, solve the implied scoring multiplier so Fancy 2 stays in lockstep.
  const bfList = Array.isArray(options.betfairFancyMarkets) ? options.betfairFancyMarkets : [];
  const bfByOver = new Map();
  let primaryAnchor = null;
  for (const bf of bfList) {
    if (!bf || bf.status === 'SUSPENDED') continue;
    if (bf.innings && bf.innings !== curInnings) continue;
    const rawOv = Number(bf.overN);
    const resolvedOv = (rawOv === 0 && formatKey !== 'TEST') ? maxOvers : rawOv;
    if (!Number.isFinite(resolvedOv) || resolvedOv <= 0 || resolvedOv * 6 <= st.legalBalls) continue;
    const bPx = Number(bf.backOdds?.[0]?.price);
    const lPx = Number(bf.layOdds?.[0]?.price);
    if (Number.isFinite(bPx) && Number.isFinite(lPx) && bPx >= lPx && bPx > st.runs) {
      const bfYes = Math.round(bPx);
      const bfNo = Math.max(st.runs, Math.min(bfYes, Math.round(lPx)));
      bfByOver.set(resolvedOv, {
        yesLine: bfYes,
        noLine: bfYes - bfNo > 1 ? bfYes - 1 : bfNo,
      });
    }
    // When Betfair displays Back=187 / Lay=186, Fancy 2 same-line trades at 187 (90/110),
    // which corresponds to p(X >= 187) ~= 0.525 (distribution mean slightly above 187).
    const center = (Number.isFinite(bPx) && Number.isFinite(lPx))
      ? Math.max(bPx, lPx) + 0.15
      : (Number.isFinite(bPx) ? bPx + 0.15 : (Number.isFinite(lPx) ? lPx + 0.15 : Number(bf.line)));
    if (Number.isFinite(center) && center > st.runs) {
      if (!primaryAnchor || resolvedOv >= primaryAnchor.overN) {
        primaryAnchor = { overN: resolvedOv, center };
      }
    }
  }

  if (primaryAnchor && isLive) {
    let lo = 0.65;
    let hi = 1.65;
    for (let iter = 0; iter < 5; iter++) {
      const mid = (lo + hi) / 2;
      const probeSim = O.simulate(st, fmt, { kind: 'runsAtOver', overN: primaryAnchor.overN }, {
        nSims: 500,
        seed: (baseSeed + primaryAnchor.overN * 97) | 0,
        lambda: mid
      });
      const probeStats = O.distStats(probeSim.samples);
      if (!probeStats) break;
      if (probeStats.mean < primaryAnchor.center) lo = mid;
      else hi = mid;
    }
    lambda = O.clamp((lo + hi) / 2, 0.65, 1.65);
  }

  // Determine target overs based on match format and current over
  const milestoneOvers = formatKey === 'ODI'
    ? [10, 15, 20, 25, 30, 35, 40, 45, 50]
    : (formatKey === 'TEST' ? [10, 20, 30, 40, 50, 60, 70, 80, 90, 100] : [6, 7, 8, 10, 15, 20]);

  const relevantOvers = [];
  for (const mo of milestoneOvers) {
    if (mo > currentOver) relevantOvers.push(mo);
  }
  if (isLive && currentOver + 1 <= maxOvers && !relevantOvers.includes(currentOver + 1)) {
    relevantOvers.push(currentOver + 1);
  }
  relevantOvers.sort((a, b) => {
    if (currentOver >= Math.floor(maxOvers * 0.6)) {
      if (a === maxOvers && b !== maxOvers) return -1;
      if (b === maxOvers && a !== maxOvers) return 1;
    }
    return a - b;
  });

  // Precompute target overs & wickets for single-pass Monte Carlo batch
  const singleOvCandidate = (isLive && formatKey !== 'TEST') ? currentOver + 2 : null;
  const singleOv = (singleOvCandidate && singleOvCandidate <= maxOvers && (singleOvCandidate - 1) * 6 >= st.legalBalls)
    ? singleOvCandidate
    : null;

  let figureTargetOverPre = 15;
  if (formatKey === 'ODI') {
    if (currentOver < 15) figureTargetOverPre = 15;
    else if (currentOver < 25) figureTargetOverPre = 25;
    else if (currentOver < 35) figureTargetOverPre = 35;
    else if (currentOver < 40) figureTargetOverPre = 40;
    else figureTargetOverPre = 50;
  } else if (formatKey === 'TEST') {
    figureTargetOverPre = (Math.floor(currentOver / 10) + 1) * 10;
  } else {
    if (currentOver < 6) figureTargetOverPre = 6;
    else if (currentOver < 10) figureTargetOverPre = 10;
    else if (currentOver < 15) figureTargetOverPre = 15;
    else figureTargetOverPre = 20;
  }
  if (figureTargetOverPre * 6 - st.legalBalls <= 3) {
    const nextAvail = relevantOvers.find(o => o * 6 - st.legalBalls > 3);
    if (nextAvail) figureTargetOverPre = nextAvail;
  }

  const evenOddTargetsPre = [];
  if (formatKey === 'ODI') {
    if (currentOver < 15) evenOddTargetsPre.push(15, 20);
    else if (currentOver < 25) evenOddTargetsPre.push(25, 30);
    else if (currentOver < 35) evenOddTargetsPre.push(35, 40);
    else if (currentOver < 48) evenOddTargetsPre.push(40, 50);
    else evenOddTargetsPre.push(50);
  } else if (formatKey === 'TEST') {
    evenOddTargetsPre.push((Math.floor(currentOver / 10) + 1) * 10);
  } else {
    if (currentOver < 10) evenOddTargetsPre.push(10, 15);
    else if (currentOver < 15) evenOddTargetsPre.push(15, 20);
    else evenOddTargetsPre.push(20);
  }
  if (isLive && currentOver + 1 <= maxOvers && (currentOver + 1) * 6 - st.legalBalls > 3) {
    if (!evenOddTargetsPre.includes(currentOver + 1)) evenOddTargetsPre.unshift(currentOver + 1);
  }

  const nextWicket1 = st.wickets + 1;
  const nextWicket2 = st.wickets + 2;
  const ordSuffix = (n) => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`);
  const wktList = [
    { n: 1, label: `Fall of 1st Wkt ${shortBatting}` },
    { n: 2, label: `Fall of 2nd Wkt ${shortBatting}` },
    { n: 3, label: `Fall of 3rd Wkt ${shortBatting}` },
    { n: 4, label: `Fall of 4th Wkt ${shortBatting}` },
  ];
  if (nextWicket1 > 4 && nextWicket1 <= 10) {
    wktList.push({ n: nextWicket1, label: `Fall of ${ordSuffix(nextWicket1)} Wkt ${shortBatting}` });
  }
  if (nextWicket2 > 4 && nextWicket2 <= 10) {
    wktList.push({ n: nextWicket2, label: `Fall of ${ordSuffix(nextWicket2)} Wkt ${shortBatting}` });
  }

  const allOverTargets = Array.from(new Set([...relevantOvers, figureTargetOverPre, ...evenOddTargetsPre]));
  const allWktTargets = wktList.filter(w => w.n > st.wickets).map(w => w.n);
  const batchSim = O.simulateMulti(st, fmt, {
    overTargets: allOverTargets,
    singleOver: singleOv,
    wicketTargets: allWktTargets,
  }, {
    nSims: 2500,
    seed: (baseSeed + 97) | 0,
    lambda,
  });

  // Simulation cache per target over (populated from single-pass batchSim)
  const simCache = new Map();
  function getOverStats(overN) {
    if (simCache.has(overN)) return simCache.get(overN);
    if (st.legalBalls >= overN * 6) return null;
    const sim = batchSim.overs.get(overN) || O.simulate(st, fmt, { kind: 'runsAtOver', overN }, {
      nSims: 2500,
      seed: (baseSeed + overN * 97) | 0,
      lambda
    });
    const stats = O.distStats(sim.samples);
    const res = { sim, stats, pEarlyEnd: sim.pEarlyEnd };
    simCache.set(overN, res);
    return res;
  }

  // 1. Build Fancy 2 markets
  const fancyMarkets = [];
  const statsByMarket = new Map();

  for (const ov of relevantOvers) {
    const label = `${ov} Over Run ${shortBatting}`;
    const overRes = getOverStats(ov);
    const ballsLeft = ov * 6 - st.legalBalls;

    if (!overRes || !overRes.stats || ballsLeft <= 0) {
      // Completed / Awaiting Settlement
      fancyMarkets.push({
        name: label,
        overN: ov,
        innings: curInnings,
        backPrice: null,
        backVol: '100',
        layPrice: null,
        layVol: '100',
        status: 'SUSPENDED',
        maxBet: 2000000
      });
    } else if (ballsLeft <= 1) {
      // End Zone (final legal ball of target over)
      fancyMarkets.push({
        name: label,
        overN: ov,
        innings: curInnings,
        backPrice: null,
        backVol: '100',
        layPrice: null,
        layVol: '100',
        status: 'SUSPENDED',
        maxBet: 2000000
      });
    } else {
      // Active open quote: bpexch-style same-line (90/110) on full innings (e.g. 20 Over Run);
      // intermediate session overs (1, 6, 10, 15, 17, etc.) use spread mode (100/100, e.g. 7/6, 55/53).
      const useSameLine = (ov === maxOvers && ballsLeft >= 18);
      const sameLine = useSameLine ? pickBpexchSameLine(overRes.stats) : null;

      const bfDirect = bfByOver.get(ov);
      if (sameLine && !bfDirect) {
        fancyMarkets.push({
          name: label,
          overN: ov,
          innings: curInnings,
          backPrice: sameLine.line,
          backVol: String(sameLine.rateYes),
          layPrice: sameLine.line,
          layVol: String(sameLine.rateNo),
          status: isLive ? 'OPEN' : 'SUSPENDED',
          maxBet: 2000000
        });
      } else if (bfDirect) {
        const bfYes = bfDirect.yesLine;
        const bfNo = bfDirect.yesLine === bfDirect.noLine ? Math.max(st.runs, bfYes - 1) : bfDirect.noLine;
        fancyMarkets.push({
          name: label,
          overN: ov,
          innings: curInnings,
          backPrice: bfYes,
          backVol: '100',
          layPrice: bfNo,
          layVol: '100',
          status: isLive ? 'OPEN' : 'SUSPENDED',
          maxBet: 2000000
        });
      } else {
        const spread = O.fancySpread(overRes.stats, { margin: 0.006 });
        const yesLine = spread.yesLine;
        const noLine = (yesLine - spread.noLine > 1) ? Math.max(st.runs, yesLine - 1) : spread.noLine;
        fancyMarkets.push({
          name: label,
          overN: ov,
          innings: curInnings,
          backPrice: yesLine,
          backVol: '100',
          layPrice: noLine,
          layVol: '100',
          status: isLive ? 'OPEN' : 'SUSPENDED',
          maxBet: 2000000
        });
      }
      statsByMarket.set(label, { stats: overRes.stats, pEarlyEnd: overRes.pEarlyEnd });
    }
  }

  // Next untouched single-over runs market: "<N> Over Run Only <TEAM>" (e.g. at 8.0 -> "10 Over Run Only SL" -> 7 at 85/115)
  if (singleOv !== null) {
    const singleLabel = `${singleOv} Over Run Only ${shortBatting}`;
    try {
      const singleSim = batchSim.single;
      const singleStats = singleSim ? O.distStats(singleSim.samples) : null;
      if (singleStats) {
        const singleSameLine = pickBpexchSameLine(singleStats);
        if (singleSameLine) {
          fancyMarkets.push({
            name: singleLabel,
            overN: singleOv,
            innings: curInnings,
            isSingleOver: true,
            backPrice: singleSameLine.line,
            backVol: String(singleSameLine.rateYes),
            layPrice: singleSameLine.line,
            layVol: String(singleSameLine.rateNo),
            status: 'OPEN',
            maxBet: 2000000
          });
        } else {
          const singleSpread = O.fancySpread(singleStats, { margin: 0.006 });
          const singleYes = singleSpread.yesLine;
          const singleNo = (singleYes - singleSpread.noLine > 1) ? Math.max(0, singleYes - 1) : singleSpread.noLine;
          fancyMarkets.push({
            name: singleLabel,
            overN: singleOv,
            innings: curInnings,
            isSingleOver: true,
            backPrice: singleYes,
            backVol: '100',
            layPrice: singleNo,
            layVol: '100',
            status: 'OPEN',
            maxBet: 2000000
          });
        }
        statsByMarket.set(singleLabel, { stats: singleStats, pEarlyEnd: singleSim.pEarlyEnd });
      }
    } catch (e) { }
  }

  for (const wItem of wktList) {
    if (st.wickets >= wItem.n) {
      fancyMarkets.push({
        name: wItem.label,
        wicketN: wItem.n,
        innings: curInnings,
        backPrice: null,
        backVol: '100',
        layPrice: null,
        layVol: '100',
        status: 'SUSPENDED',
        maxBet: 2000000
      });
    } else {
      try {
        const wktSim = batchSim.wickets.get(wItem.n);
        const wktStats = wktSim ? O.distStats(wktSim.samples) : null;
        if (!wktStats) {
          fancyMarkets.push({
            name: wItem.label,
            wicketN: wItem.n,
            innings: curInnings,
            backPrice: null,
            backVol: '100',
            layPrice: null,
            layVol: '100',
            status: 'SUSPENDED',
            maxBet: 2000000
          });
        } else {
          const wktSameLine = pickBpexchSameLine(wktStats);
          if (wktSameLine) {
            fancyMarkets.push({
              name: wItem.label,
              wicketN: wItem.n,
              innings: curInnings,
              backPrice: wktSameLine.line,
              backVol: String(wktSameLine.rateYes),
              layPrice: wktSameLine.line,
              layVol: String(wktSameLine.rateNo),
              status: isLive ? 'OPEN' : 'SUSPENDED',
              maxBet: 2000000
            });
          } else {
            const spread = O.fancySpread(wktStats, { margin: 0.02 });
            fancyMarkets.push({
              name: wItem.label,
              wicketN: wItem.n,
              innings: curInnings,
              backPrice: spread.yesLine,
              backVol: '100',
              layPrice: spread.noLine,
              layVol: '100',
              status: isLive ? 'OPEN' : 'SUSPENDED',
              maxBet: 2000000
            });
          }
          statsByMarket.set(wItem.label, { stats: wktStats, pEarlyEnd: wktSim.pEarlyEnd });
        }
      } catch (e) {
        fancyMarkets.push({
          name: wItem.label,
          wicketN: wItem.n,
          backPrice: null,
          backVol: '100',
          layPrice: null,
          layVol: '100',
          status: 'SUSPENDED',
          maxBet: 2000000
        });
      }
    }
  }

  // Active Batter Player Fancy Markets: "<Name> Runs", "<Name> Boundaries", "How Many Balls Face By <Name>"
  const activeBatsmen = Array.isArray(match?.score?.batsmen) ? match.score.batsmen.slice(0, 2) : [];
  if (isLive && activeBatsmen.length > 0 && st.wickets < 10) {
    const ballsRemaining = Number.isFinite(fmt.maxBalls) ? Math.max(0, fmt.maxBalls - st.legalBalls) : 180;
    const baseBallsSurvival = formatKey === 'ODI' ? 32 : (formatKey === 'TEST' ? 48 : 19);
    const curPhase = fmt.phases[O.phaseOf(fmt, st.legalBalls)] || fmt.phases[0];
    const phaseRpo = (curPhase?.rpo || 5.5) * O.clamp(lambda, 0.75, 1.45);
    const baseExpRemRuns = (baseBallsSurvival * phaseRpo) / 6;

    for (const b of activeBatsmen) {
      const bName = String(b?.name || '').trim();
      if (!bName) continue;
      const curRunsB = Math.max(0, Number(b.runs) || 0);
      const curBallsB = Math.max(0, Number(b.balls) || 0);
      const curBoundsB = Math.max(0, (Number(b.fours) || 0) + (Number(b.sixes) || 0));

      // Set batters have slightly lower incremental hazard once past 15 balls
      const settleFactor = curBallsB >= 15 ? 0.90 : 1.0;
      const maxBatterBalls = Math.max(6, Math.round(ballsRemaining * 0.6));
      const expRemBalls = Math.min(maxBatterBalls, Math.round(baseBallsSurvival * settleFactor));
      const personalSr = curBallsB >= 12 ? O.clamp((curRunsB / curBallsB) * 100, 65, 145) : (phaseRpo / 6) * 100;
      const blendedSr = 0.55 * ((phaseRpo / 6) * 100) + 0.45 * personalSr;
      const expRemRuns = Math.min(Math.round(expRemBalls * (blendedSr / 100)), Math.round(baseExpRemRuns * 1.25));

      const runsLine = Math.max(curRunsB + 2, Math.round(curRunsB + expRemRuns));
      const ballsLine = Math.max(curBallsB + 2, Math.round(curBallsB + expRemBalls));
      const expRemBounds = Math.max(1, Math.round(expRemRuns * 0.132));
      const boundsCenter = curBoundsB + expRemBounds;

      fancyMarkets.push({
        name: `How Many Balls Face By ${bName}`,
        innings: curInnings,
        isPlayerProp: true,
        backPrice: ballsLine,
        backVol: '90',
        layPrice: ballsLine,
        layVol: '110',
        status: ballsRemaining > 2 ? 'OPEN' : 'SUSPENDED',
        maxBet: 2000000
      });

      const useSpreadBounds = boundsCenter >= 7;
      fancyMarkets.push({
        name: `${bName} Boundaries`,
        innings: curInnings,
        isPlayerProp: true,
        backPrice: useSpreadBounds ? boundsCenter + 1 : boundsCenter,
        backVol: useSpreadBounds ? '100' : '85',
        layPrice: boundsCenter,
        layVol: useSpreadBounds ? '100' : '115',
        status: ballsRemaining > 2 ? 'OPEN' : 'SUSPENDED',
        maxBet: 2000000
      });

      fancyMarkets.push({
        name: `${bName} Runs`,
        innings: curInnings,
        isPlayerProp: true,
        backPrice: runsLine,
        backVol: '90',
        layPrice: runsLine,
        layVol: '110',
        status: ballsRemaining > 2 ? 'OPEN' : 'SUSPENDED',
        maxBet: 2000000
      });
    }
  }

  // 2. Build Figure markets (0-9 Digits)
  let figureTargetOver = 15;
  if (formatKey === 'ODI') {
    if (currentOver < 15) figureTargetOver = 15;
    else if (currentOver < 25) figureTargetOver = 25;
    else if (currentOver < 35) figureTargetOver = 35;
    else if (currentOver < 40) figureTargetOver = 40;
    else figureTargetOver = 50;
  } else if (formatKey === 'TEST') {
    figureTargetOver = (Math.floor(currentOver / 10) + 1) * 10;
  } else {
    // T20
    if (currentOver < 6) figureTargetOver = 6;
    else if (currentOver < 10) figureTargetOver = 10;
    else if (currentOver < 15) figureTargetOver = 15;
    else figureTargetOver = 20;
  }

  // If the target over is within 3 balls of ending or past, pick the next available upcoming over
  if (figureTargetOver * 6 - st.legalBalls <= 3) {
    const nextAvail = relevantOvers.find(o => o * 6 - st.legalBalls > 3);
    if (nextAvail) figureTargetOver = nextAvail;
  }

  const figMarketName = `${battingTeamName.toUpperCase()} ${figureTargetOver} OVER TOTAL LAST FIGURE`;
  const figOverRes = getOverStats(figureTargetOver);

  // Universal Figure Market Rule: fixed 8.85 odds across all 10 digits, never suspended while match is active
  const figureMarkets = [{
    name: figMarketName,
    maxBet: 100000,
    status: 'OPEN',
    digits: Array.from({ length: 10 }, (_, i) => ({
      digit: i,
      odds: 8.85,
      status: 'OPEN'
    }))
  }];
  if (figOverRes?.stats) {
    statsByMarket.set(figMarketName, { stats: figOverRes.stats, pEarlyEnd: figOverRes.pEarlyEnd });
  }

  // 3. Build Even/Odd markets
  const evenOddTargets = [];
  if (formatKey === 'ODI') {
    if (currentOver < 15) evenOddTargets.push(15, 20);
    else if (currentOver < 25) evenOddTargets.push(25, 30);
    else if (currentOver < 35) evenOddTargets.push(35, 40);
    else if (currentOver < 48) evenOddTargets.push(40, 50);
    else evenOddTargets.push(50);
  } else if (formatKey === 'TEST') {
    const next10 = (Math.floor(currentOver / 10) + 1) * 10;
    evenOddTargets.push(next10);
  } else {
    // T20
    if (currentOver < 10) evenOddTargets.push(10, 15);
    else if (currentOver < 15) evenOddTargets.push(15, 20);
    else evenOddTargets.push(20);
  }

  // Include next consecutive over if active and not in end zone
  if (isLive && currentOver + 1 <= maxOvers && (currentOver + 1) * 6 - st.legalBalls > 3) {
    if (!evenOddTargets.includes(currentOver + 1)) evenOddTargets.unshift(currentOver + 1);
  }
  evenOddTargets.sort((a, b) => a - b);

  const evenOddMarkets = [];
  const innLabel = curInnings >= 2 ? '2nd inn' : '1st inn';
  for (const eoOv of evenOddTargets) {
    const eoName = `${innLabel} ${eoOv} Over Run Odd (Kalli)`;
    const eoRes = getOverStats(eoOv);
    const eoBallsLeft = eoOv * 6 - st.legalBalls;

    if (!eoRes || !eoRes.stats || eoBallsLeft <= 3) {
      evenOddMarkets.push({
        name: eoName,
        backPrice: null,
        backVol: '100',
        layPrice: null,
        layVol: '100',
        status: 'SUSPENDED',
        maxBet: 2000000
      });
    } else {
      const eo = O.evenOdd(eoRes.stats, { margin: 0.01 });
      evenOddMarkets.push({
        name: eoName,
        backPrice: eo.odd.back,
        backVol: '100',
        layPrice: eo.odd.lay,
        layVol: '100',
        status: isLive ? 'OPEN' : 'SUSPENDED',
        maxBet: 2000000
      });
      statsByMarket.set(eoName, { stats: eoRes.stats, pEarlyEnd: eoRes.pEarlyEnd });
    }
  }

  return {
    stateSeq,
    format: formatKey,
    runs,
    wickets,
    legalBalls,
    currentOver,
    battingTeamName,
    bowlingTeamName,
    fancyMarkets,
    figureMarkets,
    evenOddMarkets,
    statsByMarket
  };
}

export default {
  computeMatchOdds,
  resolveEffectiveBattingState,
  parseLegalBalls,
  parseRuns,
  detectFormat,
  getShortTeamCode
};
