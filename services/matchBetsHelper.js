const { SIDE, FANCY, oddsBet, oddsBook, fancyBet, fancyBetPL } = require('../utils/betCalc');

const ADMIN_VIEWER_ROLES = ['superadmin', 'admin', 'master', 'supermaster'];

/**
 * Determine which bettor usernames a caller is allowed to view on GET /api/matches/:id/bets.
 * - master / supermaster / admin / superadmin -> all descendants in their hierarchy (including self)
 * - regular bettor (role === 'user' or non-admin authenticated user) -> ONLY their own bets
 * - unauthenticated guest -> empty scope (no bets, no exposure)
 */
async function resolveMatchBetViewerScope({ viewerUser, currentUser, getAllDescendantUsernamesFn }) {
  const viewerRole = String(viewerUser?.role || currentUser?.role || '').toLowerCase();
  const isAdmin = Boolean(viewerUser && ADMIN_VIEWER_ROLES.includes(viewerRole));

  if (isAdmin && viewerUser) {
    const allowedUsernames = typeof getAllDescendantUsernamesFn === 'function'
      ? await getAllDescendantUsernamesFn(viewerUser)
      : [viewerUser.username].filter(Boolean);
    return {
      mode: 'admin',
      isAdmin: true,
      allowedUsernames: Array.from(new Set(allowedUsernames.filter(Boolean))),
    };
  }

  const selfUsernames = Array.from(new Set([viewerUser?.username, currentUser?.userId].filter(Boolean)));
  if (selfUsernames.length > 0) {
    return {
      mode: 'self',
      isAdmin: false,
      allowedUsernames: selfUsernames,
    };
  }

  return {
    mode: 'guest',
    isAdmin: false,
    allowedUsernames: [],
  };
}

/**
 * Normalize a bet's marketType while ensuring Toss runners never bleed into Match Odds.
 */
function normalizeBetMarketType(bet) {
  const rawType = String(bet?.marketType || 'match_odds').trim().toLowerCase() || 'match_odds';
  const runnerLower = String(bet?.runner || '').trim().toLowerCase();
  if (rawType === 'match_odds' && runnerLower.includes('to win the toss')) {
    return 'toss';
  }
  return rawType;
}

/**
 * Compute per-market runner P/L and worst-case exposures with strict isolation between
 * match_odds, bookmaker, toss, tied_match, figure, even_odd, and fancy.
 */
function calculateMatchExposureBooks({
  betList = [],
  teamA = null,
  teamB = null,
  isTestMatch = false,
  isAdminPerspective = false,
  viewerUser = null,
  userMap = {},
  getViewerNetShareFn = null,
}) {
  const expMap = {};
  const marketExposures = [];
  const byMarket = {
    match_odds: {},
    bookmaker: {},
    toss: {},
    tied_match: {},
    figure: {},
    even_odd: {},
    fancy: {},
  };

  const moBets = [];
  const bmBets = [];
  const tossBets = [];
  const tiedBets = [];
  const figBetsByMarket = {};
  const eoBetsByMarket = {};
  const fancyBetsByMarket = {};

  for (const b of betList) {
    // Open / unmatched / pending bets MUST NOT appear in Profit/Loss or exposure until matched
    const statusLower = String(b?.status || '').trim().toLowerCase();
    if (statusLower === 'open' || statusLower === 'unmatched' || statusLower === 'pending') {
      continue;
    }
    const mType = normalizeBetMarketType(b);
    if (mType === 'match_odds') moBets.push(b);
    else if (mType === 'bookmaker') bmBets.push(b);
    else if (mType === 'toss') tossBets.push(b);
    else if (mType === 'tied_match') tiedBets.push(b);
    else if (mType === 'figure') {
      const figName = b.runner ? b.runner.split(' - ')[0] : 'Figure';
      if (!figBetsByMarket[figName]) figBetsByMarket[figName] = [];
      figBetsByMarket[figName].push(b);
    } else if (mType === 'even_odd') {
      const eoName = b.runner ? b.runner.split(' - ')[0] : 'Even/Odd';
      if (!eoBetsByMarket[eoName]) eoBetsByMarket[eoName] = [];
      eoBetsByMarket[eoName].push(b);
    } else if (mType === 'fancy' || mType === 'betfair_fancy') {
      const fName = b.runner;
      if (fName) {
        if (!fancyBetsByMarket[fName]) fancyBetsByMarket[fName] = [];
        fancyBetsByMarket[fName].push(b);
      }
    }
  }

  function getEffectiveStake(b) {
    if (isAdminPerspective && viewerUser && typeof getViewerNetShareFn === 'function') {
      const bettorDoc = userMap[b.userId?.toLowerCase()] || userMap[b.userId];
      const netShare = getViewerNetShareFn(viewerUser, bettorDoc, userMap);
      if (netShare <= 0) return 0;
      return Math.round((Number(b.stake) || 0) * (netShare / 100));
    }
    return Math.round(Number(b.stake) || 0);
  }

  // 1. Match Odds
  if (moBets.length > 0 && teamA && teamB) {
    const outcomes = [teamA, teamB];
    if (isTestMatch || moBets.some(b => ['the draw', 'draw', 'x'].includes(String(b.runner || '').trim().toLowerCase()))) {
      outcomes.push('The Draw');
    }
    const calcBets = [];
    moBets.forEach(b => {
      const st = getEffectiveStake(b);
      if (st <= 0) return;
      try {
        let side = (b.type || 'back').toUpperCase();
        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
        const runnerStr = (b.runner || '').trim().toLowerCase();
        let matchedSel = outcomes.find(o => o.trim().toLowerCase() === runnerStr);
        if (!matchedSel && ['the draw', 'draw', 'x'].includes(runnerStr)) matchedSel = 'The Draw';
        if (!matchedSel) matchedSel = b.runner;
        calcBets.push(oddsBet({
          side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
          selection: matchedSel,
          stake: st,
          odds: Number(b.odds) || 2,
        }));
      } catch (e) {}
    });
    if (calcBets.length > 0) {
      const book = oddsBook(calcBets, outcomes);
      outcomes.forEach(out => {
        const val = book.pl[out] || 0;
        expMap[out] = val;
        byMarket.match_odds[out] = val;
      });
      if (book.exposure > 0) marketExposures.push(book.exposure);
    }
  }

  // 2. Bookmaker
  if (bmBets.length > 0 && teamA && teamB) {
    const keyA = `${teamA}_bm`;
    const keyB = `${teamB}_bm`;
    const keyDraw = 'The Draw_bm';
    const outcomes = [keyA, keyB];
    if (isTestMatch || bmBets.some(b => ['the draw', 'draw', 'x'].includes(String(b.runner || '').replace(/(_|\s+)bm$/i, '').trim().toLowerCase()))) {
      outcomes.push(keyDraw);
    }
    const calcBets = [];
    bmBets.forEach(b => {
      const st = getEffectiveStake(b);
      if (st <= 0) return;
      try {
        let side = (b.type || 'back').toUpperCase();
        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
        let sel = b.runner;
        const normSel = sel?.trim().toLowerCase();
        if (normSel === teamA?.trim().toLowerCase()) sel = keyA;
        else if (normSel === teamB?.trim().toLowerCase()) sel = keyB;
        else if (['the draw', 'draw', 'x', 'the draw_bm', 'draw_bm'].includes(normSel)) sel = keyDraw;
        calcBets.push(oddsBet({
          side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
          selection: sel,
          stake: st,
          odds: Number(b.odds) || 2,
        }));
      } catch (e) {}
    });
    if (calcBets.length > 0) {
      const book = oddsBook(calcBets, outcomes);
      outcomes.forEach(out => {
        const val = book.pl[out] || 0;
        expMap[out] = val;
        byMarket.bookmaker[out] = val;
      });
      if (book.exposure > 0) marketExposures.push(book.exposure);
    }
  }

  // 3. Toss (strictly isolated from Match Odds)
  if (tossBets.length > 0 && teamA && teamB) {
    const tossA = `${teamA} To Win The Toss`;
    const tossB = `${teamB} To Win The Toss`;
    const outcomes = [tossA, tossB];
    const calcBets = [];
    tossBets.forEach(b => {
      const st = getEffectiveStake(b);
      if (st <= 0) return;
      try {
        let side = (b.type || 'back').toUpperCase();
        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
        const normRunner = (b.runner || '').trim().toLowerCase();
        let sel = outcomes.find(o => o.toLowerCase() === normRunner);
        if (!sel) {
          if (teamA && (normRunner === teamA.toLowerCase() || normRunner.includes(teamA.toLowerCase()))) sel = tossA;
          else if (teamB && (normRunner === teamB.toLowerCase() || normRunner.includes(teamB.toLowerCase()))) sel = tossB;
          else sel = b.runner;
        }
        calcBets.push(oddsBet({
          side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
          selection: sel,
          stake: st,
          odds: Number(b.odds) || 2,
        }));
      } catch (e) {}
    });
    if (calcBets.length > 0) {
      const book = oddsBook(calcBets, outcomes);
      expMap[tossA] = book.pl[tossA] || 0;
      expMap[tossB] = book.pl[tossB] || 0;
      byMarket.toss[tossA] = expMap[tossA];
      byMarket.toss[tossB] = expMap[tossB];
      if (book.exposure > 0) marketExposures.push(book.exposure);
    }
  }

  // 4. Tied Match
  if (tiedBets.length > 0) {
    const outcomes = ['tied_yes', 'tied_no'];
    const calcBets = [];
    tiedBets.forEach(b => {
      const st = getEffectiveStake(b);
      if (st <= 0) return;
      try {
        let side = (b.type || 'back').toUpperCase();
        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
        const isYes = String(b.runner).toLowerCase().includes('yes');
        calcBets.push(oddsBet({
          side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
          selection: isYes ? 'tied_yes' : 'tied_no',
          stake: st,
          odds: Number(b.odds) || 2,
        }));
      } catch (e) {}
    });
    if (calcBets.length > 0) {
      const book = oddsBook(calcBets, outcomes);
      expMap['tied_yes'] = book.pl['tied_yes'] || 0;
      expMap['tied_no'] = book.pl['tied_no'] || 0;
      expMap['Yes'] = book.pl['tied_yes'] || 0;
      expMap['No'] = book.pl['tied_no'] || 0;
      byMarket.tied_match['tied_yes'] = expMap['tied_yes'];
      byMarket.tied_match['tied_no'] = expMap['tied_no'];
      if (book.exposure > 0) marketExposures.push(book.exposure);
    }
  }

  // 5. Figure Markets (0-9 Digits)
  Object.entries(figBetsByMarket).forEach(([figName, fBets]) => {
    const digits = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
    const calcBets = [];
    fBets.forEach(b => {
      const st = getEffectiveStake(b);
      if (st <= 0) return;
      try {
        let side = (b.type || 'back').toUpperCase();
        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
        const digitMatch = String(b.runner).match(/\d+/);
        const sel = digitMatch ? digitMatch[0] : '0';
        calcBets.push(oddsBet({
          side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
          selection: sel,
          stake: st,
          odds: Number(b.odds) || 8.85,
        }));
      } catch (e) {}
    });
    if (calcBets.length > 0) {
      const book = oddsBook(calcBets, digits);
      digits.forEach(d => {
        const val = book.pl[d] || 0;
        expMap[`${figName} - Digit ${d}`] = val;
        expMap[`${figName}_${d}`] = val;
        expMap[`digit_${d}`] = val;
        byMarket.figure[`${figName} - Digit ${d}`] = val;
        byMarket.figure[`${figName}_${d}`] = val;
        byMarket.figure[`digit_${d}`] = val;
      });
      if (book.exposure > 0) marketExposures.push(book.exposure);
    }
  });

  // 6. Even / Odd Markets
  Object.entries(eoBetsByMarket).forEach(([eoName, eBets]) => {
    const outcomes = ['EVEN', 'ODD'];
    const calcBets = [];
    eBets.forEach(b => {
      const st = getEffectiveStake(b);
      if (st <= 0) return;
      try {
        let side = (b.type || 'back').toUpperCase();
        if (isAdminPerspective) side = (side === 'BACK' ? 'LAY' : 'BACK');
        const isEven = String(b.runner).toUpperCase().includes('EVEN');
        calcBets.push(oddsBet({
          side: side === 'LAY' ? SIDE.LAY : SIDE.BACK,
          selection: isEven ? 'EVEN' : 'ODD',
          stake: st,
          odds: Number(b.odds) || 1.98,
        }));
      } catch (e) {}
    });
    if (calcBets.length > 0) {
      const book = oddsBook(calcBets, outcomes);
      expMap[`${eoName}_even`] = book.pl['EVEN'] || 0;
      expMap[`${eoName}_odd`] = book.pl['ODD'] || 0;
      expMap[`${eoName}_yes`] = book.pl['ODD'] || 0;
      expMap[`${eoName}_no`] = book.pl['EVEN'] || 0;
      expMap[eoName] = book.pl['ODD'] || book.pl['EVEN'] || 0;
      byMarket.even_odd[`${eoName}_even`] = expMap[`${eoName}_even`];
      byMarket.even_odd[`${eoName}_odd`] = expMap[`${eoName}_odd`];
      byMarket.even_odd[`${eoName}_yes`] = expMap[`${eoName}_yes`];
      byMarket.even_odd[`${eoName}_no`] = expMap[`${eoName}_no`];
      byMarket.even_odd[eoName] = expMap[eoName];
      if (book.exposure > 0) marketExposures.push(book.exposure);
    }
  });

  // 7. Fancy / Session Markets
  Object.entries(fancyBetsByMarket).forEach(([fName, fBets]) => {
    let netYes = 0;
    let netNo = 0;
    fBets.forEach(b => {
      const st = getEffectiveStake(b);
      if (st <= 0) return;
      try {
        let side = b.type === 'lay' ? FANCY.NO : FANCY.YES;
        if (isAdminPerspective) side = (side === FANCY.YES ? FANCY.NO : FANCY.YES);
        const line = Number.isInteger(Number(b.line)) ? parseInt(b.line, 10) : 50;
        const rate = Math.round(Number(b.odds) * 100) > 100 ? Math.round(Number(b.odds) * 100) : 100;
        const fBet = fancyBet({
          side,
          line,
          rate: Math.min(rate, 200),
          stake: st,
        });
        netYes += fancyBetPL(fBet, line);
        netNo += fancyBetPL(fBet, line - 1);
      } catch (e) {}
    });
    expMap[`${fName}_yes`] = netYes;
    expMap[`${fName}_no`] = netNo;
    expMap[fName] = netYes;
    byMarket.fancy[`${fName}_yes`] = netYes;
    byMarket.fancy[`${fName}_no`] = netNo;
    byMarket.fancy[fName] = netYes;
    const mExp = Math.max(0, -Math.min(netYes, netNo));
    if (mExp > 0) marketExposures.push(mExp);
  });

  const totalExposure = marketExposures.reduce((a, b) => a + b, 0);
  return { expMap, byMarket, marketExposures, totalExposure };
}

module.exports = {
  ADMIN_VIEWER_ROLES,
  resolveMatchBetViewerScope,
  normalizeBetMarketType,
  calculateMatchExposureBooks,
};
