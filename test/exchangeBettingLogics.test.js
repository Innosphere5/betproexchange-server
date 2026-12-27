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

test('Req 2: Market is 2.18, user submits Back @ 2.20 -> MARKET bet cancelled; OPEN queues until >= 2.20', () => {
  // User clicks Submit expecting 2.20 in that moment while market shifted to 2.18 -> CANCELLED
  const marketOrder = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 2.20,
    validOdds: [2.18],
    orderMode: 'MARKET',
  });
  assert.equal(marketOrder.action, 'CANCEL');
  assert.match(marketOrder.reason, /2\.18.*2\.20|cancelled/i);

  // Explicit Open Bet at 2.20 while market is 2.18 -> stays OPEN, does NOT match at 2.18
  const openOrderWait = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 2.20,
    validOdds: [2.18],
    orderMode: 'OPEN',
  });
  assert.equal(openOrderWait.action, 'OPEN');

  // Once market hits 2.20 -> matches immediately!
  const openOrderHit = evaluateOddsExecution({
    betType: 'back',
    marketType: 'match_odds',
    requestedOdds: 2.20,
    validOdds: [2.20],
    orderMode: 'MARKET',
  });
  assert.equal(openOrderHit.action, 'MATCH');
  assert.equal(openOrderHit.executionOdds, 2.20);
});

test('Req 3: Market is 1.61, user exceeds Lay @ 1.70 (or 1.62 with ladder [1.61, 1.62, 1.63]) -> MARKET cancelled; OPEN queues until >= requested', () => {
  // Market is below requested Lay rate -> NOT placed in MARKET mode, queued OPEN in OPEN mode
  for (const lowRate of [1.50, 1.61, 1.69]) {
    const res = evaluateOddsExecution({
      betType: 'lay',
      marketType: 'match_odds',
      requestedOdds: 1.70,
      validOdds: [lowRate],
      orderMode: 'MARKET',
    });
    assert.equal(res.action, 'CANCEL', `MARKET Lay @ 1.70 MUST NOT match below target at ${lowRate}`);

    const openWait = evaluateOddsExecution({
      betType: 'lay',
      marketType: 'match_odds',
      requestedOdds: 1.70,
      validOdds: [lowRate],
      orderMode: 'OPEN',
    });
    assert.equal(openWait.action, 'OPEN', `Open Lay @ 1.70 stays OPEN at ${lowRate}`);
  }

  // User clicks primary Lay 1.61 and presses '+' once to 1.62 while depth ladder is [1.61, 1.62, 1.63] -> MUST queue OPEN, not match depth[1]
  const ladderOpen = evaluateOddsExecution({
    betType: 'lay',
    marketType: 'match_odds',
    requestedOdds: 1.62,
    validOdds: [1.61, 1.62, 1.63],
    orderMode: 'OPEN',
  });
  assert.equal(ladderOpen.action, 'OPEN');
  assert.equal(ladderOpen.executionOdds, 1.62);

  // Direct click on depth[1] 1.62 in MARKET mode still matches cleanly
  const ladderDirectClick = evaluateOddsExecution({
    betType: 'lay',
    marketType: 'match_odds',
    requestedOdds: 1.62,
    validOdds: [1.61, 1.62, 1.63],
    orderMode: 'MARKET',
  });
  assert.equal(ladderDirectClick.action, 'MATCH');
  assert.equal(ladderDirectClick.executionOdds, 1.62);

  // Market rises to 1.70 or higher (1.75) -> DOES place/match!
  const atExact = evaluateOddsExecution({
    betType: 'lay',
    marketType: 'match_odds',
    requestedOdds: 1.70,
    validOdds: [1.70],
    orderMode: 'MARKET',
  });
  assert.equal(atExact.action, 'MATCH');
  assert.equal(atExact.executionOdds, 1.70);

  // Market rises above requested 1.70 (1.75) -> exact-price rule keeps OPEN until live hits 1.70; MARKET cancels mismatch
  const aboveRateOpen = evaluateOddsExecution({
    betType: 'lay',
    marketType: 'match_odds',
    requestedOdds: 1.70,
    validOdds: [1.75],
    orderMode: 'OPEN',
  });
  assert.equal(aboveRateOpen.action, 'OPEN');
  assert.equal(aboveRateOpen.executionOdds, 1.70);

  const aboveRateMarket = evaluateOddsExecution({
    betType: 'lay',
    marketType: 'match_odds',
    requestedOdds: 1.70,
    validOdds: [1.75],
    orderMode: 'MARKET',
  });
  assert.equal(aboveRateMarket.action, 'CANCEL');
});
