'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculatePlacementDelta,
  calculateOpenToMatchedAdjustment,
  evaluateOddsExecution,
  computeGroupExposure,
} = require('../services/exposureEngine');
const { computeGroupSettlementOutcome } = require('../services/settlementService');

const matchSample = {
  matchId: 'm100',
  teamA: 'India',
  teamB: 'New Zealand',
  isTestMatch: false,
};

test('Req 1: User with 0 wallet after 2000 bet can hedge on same match and settle accurately', async () => {
  // User starts with 2000 in wallet
  let wallet = 2000;

  // 1. Place Bet #1: BACK India 2000 @ 3.00 -> locks 2000 -> wallet drops to 0
  const bet1 = {
    _id: 'b1',
    userId: 'neha',
    matchId: 'm100',
    runner: 'India',
    stake: 2000,
    odds: 3.0,
    type: 'back',
    marketType: 'match_odds',
    status: 'MATCHED',
  };
  const p1 = calculatePlacementDelta({ existingBets: [], candidateBet: bet1, isOpenBet: false, matchDoc: matchSample });
  assert.equal(p1.requiredBalance, 2000);
  assert.equal(p1.walletDelta, 2000);
  wallet -= p1.walletDelta;
  assert.equal(wallet, 0, 'Wallet is now 0 after 2000 bet');
  bet1.lockedAmount = p1.walletDelta;

  // 2. With 0 in wallet, user places Bet #2 hedging (LAY India 2000 @ 1.50, standalone liability 1000)
  const bet2 = {
    _id: 'b2',
    userId: 'neha',
    matchId: 'm100',
    runner: 'India',
    stake: 2000,
    odds: 1.5,
    type: 'lay',
    marketType: 'match_odds',
    status: 'MATCHED',
  };
  const p2 = calculatePlacementDelta({ existingBets: [bet1], candidateBet: bet2, isOpenBet: false, matchDoc: matchSample });
  assert.equal(p2.requiredBalance, 0, 'Must NOT reject with insufficient balance');
  assert.equal(p2.walletDelta, -2000, 'Hedging frees locked exposure back to wallet');
  wallet -= p2.walletDelta; // wallet becomes 2000
  bet2.lockedAmount = p2.walletDelta;
  assert.equal(wallet, 2000);

  // 3a. Settle when India wins: raw PL = +4000 (back) - 1000 (lay) = +3000; net after 5% comm = +2850
  const settleWin = await computeGroupSettlementOutcome({
    bets: [bet1, bet2],
    winningTeam: 'India',
    match: matchSample,
    isRefund: false,
    capProfitFn: async (_u, _c, raw) => ({ netProfit: raw }),
  });
  assert.equal(settleWin.totalLocked, 0);
  assert.equal(settleWin.finalNetPL, 2850);
  assert.equal(wallet + settleWin.walletCredit, 4850);

  // 3b. Settle when New Zealand wins: raw PL = -2000 + 2000 = 0 -> wallet stays exact 2000
  const settleZero = await computeGroupSettlementOutcome({
    bets: [bet1, bet2],
    winningTeam: 'New Zealand',
    match: matchSample,
    isRefund: false,
    capProfitFn: async (_u, _c, raw) => ({ netProfit: raw }),
  });
  assert.equal(settleZero.finalNetPL, 0);
  assert.equal(wallet + settleZero.walletCredit, 2000);
});

test('Req 1b: Same-direction bet with 0 wallet still requires balance while partial/cross-runner hedge works', async () => {
  const bet1 = {
    _id: 'b1',
    userId: 'u1',
    matchId: 'm100',
    runner: 'India',
    stake: 2000,
    odds: 2.0,
    type: 'back',
    marketType: 'match_odds',
    status: 'MATCHED',
    lockedAmount: 2000,
  };

  // Same side BACK India increases exposure -> requires +500
  const sameSide = calculatePlacementDelta({
    existingBets: [bet1],
    candidateBet: { matchId: 'm100', runner: 'India', stake: 500, odds: 2.0, type: 'back', marketType: 'match_odds' },
    isOpenBet: false,
    matchDoc: matchSample,
  });
  assert.equal(sameSide.requiredBalance, 500);

  // Cross-runner Bookmaker hedge BACK New Zealand 2000 @ 2.0 reduces exposure to 0 (works with 0 wallet!)
  const crossRunner = calculatePlacementDelta({
    existingBets: [bet1],
    candidateBet: { matchId: 'm100', runner: 'New Zealand', stake: 2000, odds: 2.0, type: 'back', marketType: 'bookmaker' },
    isOpenBet: false,
    matchDoc: matchSample,
  });
  assert.equal(crossRunner.requiredBalance, 0);
  assert.equal(crossRunner.walletDelta, -2000);

  // Open Lay bet against existing Back requires 0 extra cash, then releases exposure upon MATCH
  const openHedge = {
    _id: 'b_open',
    matchId: 'm100',
    runner: 'India',
    stake: 2000,
    odds: 1.9,
    type: 'lay',
    marketType: 'match_odds',
    status: 'OPEN',
  };
  const openRes = calculatePlacementDelta({
    existingBets: [bet1],
    candidateBet: openHedge,
    isOpenBet: true,
    matchDoc: matchSample,
  });
  assert.equal(openRes.requiredBalance, 0);
  openHedge.lockedAmount = openRes.walletDelta;

  const promoted = calculateOpenToMatchedAdjustment({
    existingGroupBets: [bet1],
    openBet: openHedge,
    matchDoc: matchSample,
  });
  assert.equal(promoted.walletCredit, 2000);
});

test('Req 2: Market is 2.20 -> exact 2.20 and incremented 2.30 MATCH immediately; decremented 2.10 queues OPEN', () => {
  // Exact live rate -> MATCH
  const exactOrder = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 2.20,
    validOdds: [2.20],
    orderMode: 'MARKET',
    allowAboveRateMatch: true,
  });
  assert.equal(exactOrder.action, 'MATCH');
  assert.equal(exactOrder.executionOdds, 2.20);

  // Incremented above live running rate (2.30 > 2.20) -> MATCH immediately
  const incrementedOrder = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 2.30,
    validOdds: [2.20],
    orderMode: 'MARKET',
    allowAboveRateMatch: true,
  });
  assert.equal(incrementedOrder.action, 'MATCH');
  assert.equal(incrementedOrder.executionOdds, 2.30);

  // Decremented below live running rate (2.10 < 2.20) -> OPEN bets
  const decrementedOrder = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 2.10,
    validOdds: [2.20],
    orderMode: 'OPEN',
    allowAboveRateMatch: true,
  });
  assert.equal(decrementedOrder.action, 'OPEN');
  assert.equal(decrementedOrder.executionOdds, 2.10);

  // Queued OPEN bet @ 2.10 evaluated by openBetMatcher waits while live is 2.15, matches at exact 2.10
  const matcherWait = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 2.10,
    validOdds: [2.15],
    orderMode: 'OPEN',
  });
  assert.equal(matcherWait.action, 'OPEN');

  const matcherHit = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 2.10,
    validOdds: [2.10],
    orderMode: 'OPEN',
  });
  assert.equal(matcherHit.action, 'MATCH');
  assert.equal(matcherHit.executionOdds, 2.10);
});

test('Req 3: Lay incremented above live matches immediately; Lay decremented below live queues OPEN', () => {
  for (const lowRate of [1.50, 1.61, 1.69]) {
    const inc = evaluateOddsExecution({
      betType: 'lay',
      marketType: 'match_odds',
      requestedOdds: 1.70,
      validOdds: [lowRate],
      orderMode: 'MARKET',
      allowAboveRateMatch: true,
    });
    assert.equal(inc.action, 'MATCH', `Incremented Lay @ 1.70 matches immediately when live is ${lowRate}`);
    assert.equal(inc.executionOdds, 1.70);
  }

  // Decremented Lay @ 1.50 when live is 1.61 -> OPEN bets
  const dec = evaluateOddsExecution({
    betType: 'lay',
    marketType: 'match_odds',
    requestedOdds: 1.50,
    validOdds: [1.61],
    orderMode: 'OPEN',
    allowAboveRateMatch: true,
  });
  assert.equal(dec.action, 'OPEN');
  assert.equal(dec.executionOdds, 1.50);

  // Direct click on depth[1] 1.62 in MARKET mode still matches cleanly
  const ladderDirectClick = evaluateOddsExecution({
    betType: 'lay',
    marketType: 'match_odds',
    requestedOdds: 1.62,
    validOdds: [1.61, 1.62, 1.63],
    orderMode: 'MARKET',
    allowAboveRateMatch: true,
  });
  assert.equal(ladderDirectClick.action, 'MATCH');
  assert.equal(ladderDirectClick.executionOdds, 1.62);

  // openBetMatcher keeps queued OPEN bet waiting until exact live rate matches
  const aboveRateMatcher = evaluateOddsExecution({
    betType: 'lay',
    marketType: 'match_odds',
    requestedOdds: 1.70,
    validOdds: [1.75],
    orderMode: 'OPEN',
  });
  assert.equal(aboveRateMatcher.action, 'OPEN');
  assert.equal(aboveRateMatcher.executionOdds, 1.70);
});
