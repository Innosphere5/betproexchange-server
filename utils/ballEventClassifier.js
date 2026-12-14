'use strict';

/**
 * Normalizes a delivery badge, ball-by-ball object, commentary snippet, or score delta
 * into a canonical BPExch-style UI event label + spoken commentary text.
 */
function parseOversToBalls(oversVal) {
  const str = String(oversVal ?? '0').trim();
  if (!str || str === 'Final') return 0;
  const parts = str.split('.');
  const whole = parseInt(parts[0], 10) || 0;
  const rem = Math.min(6, parseInt(parts[1] || '0', 10) || 0);
  return whole * 6 + rem;
}

function classifyBadgeToken(tokenRaw) {
  const raw = String(tokenRaw ?? '').trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();

  // Wicket (e.g. "W", "Wd+W", "Nb+W", "1+W")
  if (upper === 'W' || upper.endsWith('+W')) {
    return {
      label: 'WICKET',
      speakText: upper.startsWith('WD')
        ? 'Wicket on a wide ball'
        : upper.startsWith('NB')
          ? 'Wicket on a no ball'
          : 'Wicket',
      tone: 'out',
    };
  }

  // Wide (e.g. "Wd", "2Wd", "5Wd")
  const wdMatch = upper.match(/^(\d*)WD$/);
  if (wdMatch) {
    const total = parseInt(wdMatch[1] || '1', 10) || 1;
    const extraRuns = Math.max(0, total - 1);
    return {
      label: extraRuns > 0 ? `WIDE + ${extraRuns}` : 'WIDE',
      speakText: extraRuns > 0 ? `Wide ball, ${total} runs` : 'Wide ball',
      tone: 'extra',
    };
  }

  // No ball (e.g. "Nb", "2Nb", "5Nb", "7Nb")
  const nbMatch = upper.match(/^(\d*)NB$/);
  if (nbMatch) {
    const total = parseInt(nbMatch[1] || '1', 10) || 1;
    const extraRuns = Math.max(0, total - 1);
    return {
      label: extraRuns > 0 ? `NO BALL + ${extraRuns}` : 'NO BALL',
      speakText: extraRuns > 0 ? `No ball, ${total} runs` : 'No ball',
      tone: 'extra',
    };
  }

  // Leg bye (e.g. "Lb", "2Lb", "4Lb")
  const lbMatch = upper.match(/^(\d*)LB$/);
  if (lbMatch) {
    const runs = parseInt(lbMatch[1] || '1', 10) || 1;
    return {
      label: runs > 1 ? `${runs} LEG BYES` : 'LEG BYE',
      speakText: runs > 1 ? `${runs} leg byes` : 'Leg bye',
      tone: 'extra',
    };
  }

  // Bye (e.g. "B", "2B", "4B" — note numeric boundaries 4/6 are normalized upstream)
  const byeMatch = upper.match(/^(\d*)B$/);
  if (byeMatch) {
    const runs = parseInt(byeMatch[1] || '1', 10) || 1;
    return {
      label: runs > 1 ? `${runs} BYES` : 'BYE',
      speakText: runs > 1 ? `${runs} byes` : 'Bye',
      tone: 'extra',
    };
  }

  if (upper === '•' || upper === '.' || upper === '0') {
    return { label: 'NO RUN', speakText: 'No run', tone: 'dot' };
  }
  if (upper === '1') {
    return { label: 'SINGLE', speakText: 'Single', tone: 'runs' };
  }
  if (upper === '2') {
    return { label: 'DOUBLE', speakText: 'Double', tone: 'runs' };
  }
  if (upper === '3') {
    return { label: '3 RUNS', speakText: 'Three runs', tone: 'runs' };
  }
  if (upper === '4') {
    return { label: 'FOUR RUN', speakText: 'Four runs', tone: 'four' };
  }
  if (upper === '5') {
    return { label: '5 RUNS', speakText: 'Five runs', tone: 'runs' };
  }
  if (upper === '6') {
    return { label: 'SIX', speakText: 'Six', tone: 'six' };
  }

  const num = Number(raw);
  if (Number.isFinite(num) && num >= 0) {
    if (num === 0) return { label: 'NO RUN', speakText: 'No run', tone: 'dot' };
    if (num === 1) return { label: 'SINGLE', speakText: 'Single', tone: 'runs' };
    if (num === 2) return { label: 'DOUBLE', speakText: 'Double', tone: 'runs' };
    if (num === 4) return { label: 'FOUR RUN', speakText: 'Four runs', tone: 'four' };
    if (num === 6) return { label: 'SIX', speakText: 'Six', tone: 'six' };
    return { label: `${num} RUNS`, speakText: `${num} runs`, tone: 'runs' };
  }

  return null;
}

function classifyCommentText(commentRaw) {
  const c = String(commentRaw || '').toLowerCase();
  if (!c) return null;
  if (/\bout\b|\bwicket\b|\bbowled\b|\bcaught\b|\blbw\b|\brun out\b|\bstumped\b/.test(c)) {
    return { label: 'WICKET', speakText: 'Wicket', tone: 'out' };
  }
  if (/\bwide\b/.test(c)) {
    return { label: 'WIDE', speakText: 'Wide ball', tone: 'extra' };
  }
  if (/\bno[\s-]?ball\b/.test(c)) {
    return { label: 'NO BALL', speakText: 'No ball', tone: 'extra' };
  }
  if (/\bleg[\s-]?bye/.test(c)) {
    return { label: 'LEG BYE', speakText: 'Leg bye', tone: 'extra' };
  }
  if (/\bbye(s)?\b/.test(c)) {
    return { label: 'BYE', speakText: 'Bye', tone: 'extra' };
  }
  if (/\bsix\b|\b6 runs\b/.test(c)) {
    return { label: 'SIX', speakText: 'Six', tone: 'six' };
  }
  if (/\bfour\b|\b4 runs\b/.test(c)) {
    return { label: 'FOUR RUN', speakText: 'Four runs', tone: 'four' };
  }
  if (/\b3 runs\b|\bthree runs\b/.test(c)) {
    return { label: '3 RUNS', speakText: 'Three runs', tone: 'runs' };
  }
  if (/\b2 runs\b|\btwo runs\b|\bdouble\b/.test(c)) {
    return { label: 'DOUBLE', speakText: 'Double', tone: 'runs' };
  }
  if (/\b1 run\b|\bone run\b|\bsingle\b/.test(c)) {
    return { label: 'SINGLE', speakText: 'Single', tone: 'runs' };
  }
  if (/\bno run\b|\bdot ball\b|\b0 runs\b/.test(c)) {
    return { label: 'NO RUN', speakText: 'No run', tone: 'dot' };
  }
  return null;
}

function getAudioClipForLabel(labelRaw) {
  const upper = String(labelRaw || '').trim().toUpperCase();
  if (!upper) return '';
  if (upper.includes('BALL CHALOO') || upper === 'BALL RUNNING') return 'ball-chaloo';
  if (upper === 'WICKET') return 'wicket';
  if (upper.startsWith('WIDE')) return 'wide';
  if (upper.startsWith('NO BALL')) return 'no-ball';
  if (upper.includes('LEG BYE')) return 'leg-bye';
  if (upper === 'BYE' || upper.endsWith('BYES')) return 'bye';
  if (upper === 'NO RUN') return 'no-run';
  if (upper === 'SINGLE') return 'single';
  if (upper === 'DOUBLE') return 'double';
  if (upper === '3 RUNS') return 'three-runs';
  if (upper === 'FOUR RUN') return 'four-run';
  if (upper === '5 RUNS') return 'five-runs';
  if (upper === 'SIX') return 'six';
  if (upper === 'OVER') return 'over';
  if (upper === 'INNINGS BREAK') return 'innings-break';
  return '';
}

function classifyBallEvent({
  badge = null,
  thisOver = null,
  comment = '',
  lastBallObj = null,
  prevRuns = null,
  prevWickets = null,
  prevOvers = null,
  currentRuns = 0,
  currentWickets = 0,
  currentOvers = '0.0',
  innings = 1,
  statusText = '',
  isCompleted = false,
} = {}) {
  const statusLower = String(statusText || '').toLowerCase();
  if (isCompleted || statusLower === 'finished') {
    return { label: 'RESULT', speakText: '', tone: 'result', ballKey: '', audioClip: '' };
  }
  if (statusLower.includes('innings break')) {
    return { label: 'INNINGS BREAK', speakText: 'Innings break', tone: 'break', ballKey: `break:innings:${innings}`, audioClip: 'innings-break' };
  }
  if (statusLower.includes('stump')) {
    return { label: 'STUMPS', speakText: 'Stumps', tone: 'break', ballKey: `break:stumps:${innings}:${currentOvers}`, audioClip: '' };
  }
  if (statusLower.includes('rain')) {
    return { label: 'RAIN DELAY', speakText: 'Rain delay', tone: 'break', ballKey: `break:rain:${innings}:${currentOvers}`, audioClip: '' };
  }
  if (statusLower.includes('lunch')) {
    return { label: 'LUNCH', speakText: 'Lunch break', tone: 'break', ballKey: `break:lunch:${innings}:${currentOvers}`, audioClip: '' };
  }
  if (statusLower.includes('tea')) {
    return { label: 'TEA', speakText: 'Tea break', tone: 'break', ballKey: `break:tea:${innings}:${currentOvers}`, audioClip: '' };
  }

  let classified = null;
  const overArr = Array.isArray(thisOver) ? thisOver : [];
  const latestBadge = badge || (overArr.length > 0 ? overArr[overArr.length - 1] : null);

  // 1. Latest badge token in `thisOver` first so UI badge and spoken event stay 100% synced
  if (latestBadge !== null && latestBadge !== undefined && latestBadge !== '') {
    classified = classifyBadgeToken(latestBadge);
  }

  // 2. Explicit Roanuz/Sportmonks delivery object metadata fallback
  if (!classified && lastBallObj && typeof lastBallObj === 'object') {
    if (lastBallObj.wicket || lastBallObj.is_wicket || lastBallObj.team_score?.is_wicket) {
      classified = { label: 'WICKET', speakText: 'Wicket', tone: 'out' };
    } else if (lastBallObj.batsman?.is_six) {
      classified = { label: 'SIX', speakText: 'Six', tone: 'six' };
    } else if (lastBallObj.batsman?.is_four) {
      classified = { label: 'FOUR RUN', speakText: 'Four runs', tone: 'four' };
    }
  }

  // 3. Commentary text fallback ("no run", "1 run", "four", "six", etc.)
  if (!classified && comment) {
    classified = classifyCommentText(comment);
  }

  // 4. Score-delta fallback when ball-by-ball array wasn't updated yet on this tick
  if (!classified && Number.isFinite(Number(prevRuns)) && Number.isFinite(Number(prevWickets))) {
    const wDelta = Number(currentWickets) - Number(prevWickets);
    const rDelta = Number(currentRuns) - Number(prevRuns);
    const prevBalls = parseOversToBalls(prevOvers);
    const curBalls = parseOversToBalls(currentOvers);
    const ballsMoved = curBalls > prevBalls;

    if (wDelta > 0) {
      classified = { label: 'WICKET', speakText: 'Wicket', tone: 'out' };
    } else if (rDelta > 0 && rDelta <= 7 && (ballsMoved || curBalls === prevBalls)) {
      classified = classifyBadgeToken(String(rDelta));
    } else if (rDelta === 0 && ballsMoved) {
      classified = { label: 'NO RUN', speakText: 'No run', tone: 'dot' };
    }
  }

  // 5. Over-end fallback when overs is a completed whole number (e.g. "3.0") and no badge was present
  const ovStr = String(currentOvers || '0').trim();
  const isWholeOverCompleted = /^\d+(\.0)?$/.test(ovStr) && parseFloat(ovStr) > 0;

  if (!classified && isWholeOverCompleted) {
    classified = {
      label: 'OVER',
      speakText: `End of over ${parseInt(ovStr, 10)}`,
      tone: 'over',
    };
  }

  if (!classified) {
    return { label: '', speakText: '', tone: 'idle', ballKey: '', audioClip: '' };
  }

  const totalBallsNorm = parseOversToBalls(ovStr);
  const ballKey = `inn:${innings || 1}|balls:${totalBallsNorm}|r:${currentRuns}|w:${currentWickets}|ev:${classified.label}`;

  return {
    label: classified.label,
    speakText: classified.speakText,
    tone: classified.tone,
    ballKey,
    audioClip: getAudioClipForLabel(classified.label),
  };
}

module.exports = {
  classifyBallEvent,
  classifyBadgeToken,
  classifyCommentText,
  parseOversToBalls,
  getAudioClipForLabel,
};
