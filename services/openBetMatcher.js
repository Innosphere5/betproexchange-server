const Bet = require('../models/Bet');
const Match = require('../models/Match');
const User = require('../models/User');
const redisCache = require('./upstashRedisCache');

const {
  evaluateOddsExecution,
  calculateOpenToMatchedAdjustment,
  getExposureGroup,
  getStandaloneLiability,
} = require('./exposureEngine');

const lastCheckMap = new Map();

function matchesTeamName(runnerStr, teamStr) {
  if (!runnerStr || !teamStr) return false;
  const r = runnerStr.trim().toLowerCase();
  const t = teamStr.trim().toLowerCase();
  return r === t || r.includes(t) || t.includes(r);
}

/**
 * Resolves current active market odds for a given runner, side (back/lay), and marketType
 */
function getActiveMarketOdds(matchInDb, runner, betType, marketType) {
  if (!matchInDb) return null;
  const normRunner = String(runner || '').trim().toLowerCase();
  const type = (betType || 'back').toLowerCase();
  const mType = (marketType || 'match_odds').toLowerCase();

  // 1. Toss
  if (mType === 'toss') {
    return type === 'lay' ? 2.02 : 1.98;
  }

  const teamAName = String(matchInDb.teamA || '').trim();
  const teamBName = String(matchInDb.teamB || '').trim();
  const teamALower = teamAName.toLowerCase();
  const teamBLower = teamBName.toLowerCase();
  const exactA = Boolean(teamALower && normRunner === teamALower);
  const exactB = Boolean(teamBLower && normRunner === teamBLower);
  const isTeamA = exactA || (!exactB && matchesTeamName(normRunner, teamAName));
  const isTeamB = exactB || (!exactA && !isTeamA && matchesTeamName(normRunner, teamBName));
  const isDraw = normRunner === 'the draw' || normRunner === 'draw' || normRunner === 'x';

  // 2. Bookmaker
  if (mType === 'bookmaker') {
    if (isTeamA) {
      if (type === 'back') return Number(matchInDb.bookmakerBackA || matchInDb.backOddsA || 0);
      return Number(matchInDb.bookmakerLayA || matchInDb.layOddsA || 0);
    } else if (isTeamB) {
      if (type === 'back') return Number(matchInDb.bookmakerBackB || matchInDb.backOddsB || 0);
      return Number(matchInDb.bookmakerLayB || matchInDb.layOddsB || 0);
    } else if (isDraw) {
      if (type === 'back') return Number(matchInDb.bookmakerBackDraw || matchInDb.backOddsDraw || 0);
      return Number(matchInDb.bookmakerLayDraw || matchInDb.layOddsDraw || 0);
    }
    return null;
  }

  // 3. Figure
  if (mType === 'figure' && Array.isArray(matchInDb.figureMarkets)) {
    const digitMatch = normRunner.match(/digit\s*(\d+)/i);
    if (digitMatch) {
      const digitNum = parseInt(digitMatch[1], 10);
      for (const fig of matchInDb.figureMarkets) {
        const found = fig.digits?.find(d => d.digit === digitNum);
        if (found && found.odds) return Number(found.odds);
      }
    }
    return 8.85;
  }

  // 4. Fancy & Betfair Fancy
  if (mType === 'betfair_fancy' && Array.isArray(matchInDb.betfairFancyMarkets)) {
    const item = matchInDb.betfairFancyMarkets.find(f => normRunner.includes(String(f.name).toLowerCase()) || String(f.name).toLowerCase().includes(normRunner));
    if (item) {
      const oddsList = type === 'lay' ? (item.layOdds || []) : (item.backOdds || []);
      const best = oddsList?.[0]?.price ?? item.line;
      return best != null ? Number(best) : null;
    }
    return null;
  }

  if (mType === 'fancy' && Array.isArray(matchInDb.fancyMarkets)) {
    const item = matchInDb.fancyMarkets.find(f => normRunner.includes(String(f.name).toLowerCase()) || String(f.name).toLowerCase().includes(normRunner));
    if (item) {
      return type === 'lay' ? Number(item.layPrice || 1.95) : Number(item.backPrice || 1.95);
    }
    return 1.95;
  }

  // 5. Even / Odd
  if (mType === 'even_odd' && Array.isArray(matchInDb.evenOddMarkets)) {
    const item = matchInDb.evenOddMarkets.find(eo => normRunner.includes(String(eo.name).toLowerCase()) || String(eo.name).toLowerCase().includes(normRunner));
    if (item) {
      return type === 'lay' ? Number(item.layPrice || 0) : Number(item.backPrice || 0);
    }
    return null;
  }

  // 6. Tied Match
  if (mType === 'tied_match' && matchInDb.tiedMatchMarket?.runners) {
    const isYes = normRunner.includes('yes');
    const runnerItem = matchInDb.tiedMatchMarket.runners.find(r => {
      const rName = String(r.name).toLowerCase();
      return isYes ? rName === 'yes' : rName === 'no';
    });
    if (runnerItem) {
      const oddsList = type === 'back' ? runnerItem.backOdds : runnerItem.layOdds;
      const best = oddsList?.[0]?.price;
      return best ? Number(best) : null;
    }
    return null;
  }

  // 7. Match Odds (standard)
  if (isTeamA) {
    return type === 'back' ? Number(matchInDb.backOddsA || 0) : Number(matchInDb.layOddsA || 0);
  } else if (isTeamB) {
    return type === 'back' ? Number(matchInDb.backOddsB || 0) : Number(matchInDb.layOddsB || 0);
  } else if (isDraw) {
    return type === 'back' ? Number(matchInDb.backOddsDraw || 0) : Number(matchInDb.layOddsDraw || 0);
  }

  return null;
}

function normalizeLiveMatchDoc(liveDoc, dbDoc = null) {
  if (!liveDoc && !dbDoc) return null;
  const merged = { ...(dbDoc || {}), ...(liveDoc || {}) };
  // oddsApiLiveService oddsPayload uses teamABack/teamALay/teamBBack/teamBLay.
  // Map them onto backOddsA/layOddsA/backOddsB/layOddsB so stale DB odds can NEVER override live ticks!
  if (liveDoc) {
    if (liveDoc.teamABack !== undefined) merged.backOddsA = liveDoc.teamABack;
    if (liveDoc.teamALay !== undefined) merged.layOddsA = liveDoc.teamALay;
    if (liveDoc.teamBBack !== undefined) merged.backOddsB = liveDoc.teamBBack;
    if (liveDoc.teamBLay !== undefined) merged.layOddsB = liveDoc.teamBLay;
    if (liveDoc.backOddsDraw !== undefined) merged.backOddsDraw = liveDoc.backOddsDraw;
    if (liveDoc.layOddsDraw !== undefined) merged.layOddsDraw = liveDoc.layOddsDraw;
    if (liveDoc.bookmakerBackA !== undefined) merged.bookmakerBackA = liveDoc.bookmakerBackA;
    if (liveDoc.bookmakerLayA !== undefined) merged.bookmakerLayA = liveDoc.bookmakerLayA;
    if (liveDoc.bookmakerBackB !== undefined) merged.bookmakerBackB = liveDoc.bookmakerBackB;
    if (liveDoc.bookmakerLayB !== undefined) merged.bookmakerLayB = liveDoc.bookmakerLayB;
    if (liveDoc.bookmakerBackDraw !== undefined) merged.bookmakerBackDraw = liveDoc.bookmakerBackDraw;
    if (liveDoc.bookmakerLayDraw !== undefined) merged.bookmakerLayDraw = liveDoc.bookmakerLayDraw;
    if (liveDoc.marketStatus !== undefined) merged.marketStatus = liveDoc.marketStatus;
    if (liveDoc.bookmakerMarketStatus !== undefined) merged.bookmakerMarketStatus = liveDoc.bookmakerMarketStatus;
    if (liveDoc.ballChaloo !== undefined) merged.ballChaloo = liveDoc.ballChaloo;
  }
  return merged;
}

function isOpenBetMarketSuspended(match, marketType) {
  const mType = String(marketType || 'match_odds').toLowerCase();
  if (match.marketStatus === 'CLOSED' || match.marketStatus === 'SUSPENDED') {
    if (mType === 'match_odds') return true;
  }
  if (mType === 'bookmaker') {
    if (match.bookmakerMarketStatus === 'SUSPENDED' || match.bookmakerMarketStatus === 'CLOSED' || match.ballChaloo) {
      return true;
    }
  }
  if (mType === 'fancy' || mType === 'even_odd') {
    if (match.ballChaloo) return true;
  }
  return false;
}

/**
 * Checks open bets for a match and matches any whose exact odds are hit by the live market.
 * Uses live in-memory odds (never stale DB snapshots), respects suspensions, and claims bets atomically.
 */
async function checkAndMatchOpenBets(matchId, io, liveMatchDoc = null, options = {}) {
  if (!matchId) return 0;
  const now = Date.now();
  const bypassThrottle = Boolean(options?.bypassThrottle || liveMatchDoc);
  const lastCheck = lastCheckMap.get(matchId) || 0;
  if (!bypassThrottle && now - lastCheck < 800) return 0;
  lastCheckMap.set(matchId, now);

  const cleanId = String(matchId).replace(/^id/, '');
  const altId = `id${cleanId}`;

  const openBets = await Bet.find({
    matchId: { $in: [matchId, cleanId, altId] },
    status: { $in: ['OPEN', 'open', 'unmatched'] }
  });

  if (!openBets || openBets.length === 0) return 0;

  let resolvedLive = liveMatchDoc;
  if (!resolvedLive) {
    try {
      const oddsApiLiveService = require('./oddsApiLiveService');
      resolvedLive =
        oddsApiLiveService.oddsCache?.get(matchId) ||
        oddsApiLiveService.oddsCache?.get(cleanId) ||
        oddsApiLiveService.oddsCache?.get(altId) ||
        null;
    } catch (_) {}
  }

  const hasLivePrimaryOdds = Boolean(
    resolvedLive && (
      resolvedLive.teamABack !== undefined ||
      resolvedLive.teamALay !== undefined ||
      resolvedLive.backOddsA !== undefined ||
      resolvedLive.layOddsA !== undefined
    )
  );
  const dbMatch = (!resolvedLive || !hasLivePrimaryOdds || !resolvedLive.teamA || !resolvedLive.status)
    ? await Match.findOne({ matchId: { $in: [matchId, cleanId, altId] } }).lean()
    : null;
  const match = normalizeLiveMatchDoc(resolvedLive, dbMatch);
  if (!match || match.status === 'completed' || match.status === 'cancelled') return 0;

  let matchedCount = 0;

  for (const bet of openBets) {
    if (isOpenBetMarketSuspended(match, bet.marketType)) {
      continue;
    }
    const currentMarketOdds = getActiveMarketOdds(match, bet.runner, bet.type, bet.marketType);
    const isLineMarket = String(bet.marketType || '').toLowerCase() === 'betfair_fancy';
    if (!currentMarketOdds || isNaN(currentMarketOdds) || (isLineMarket ? currentMarketOdds <= 0 : (currentMarketOdds <= 1 || currentMarketOdds >= 100 || Number(bet.odds) >= 100))) {
      continue;
    }

    const decision = evaluateOddsExecution({
      betType: bet.type,
      marketType: bet.marketType || 'match_odds',
      requestedOdds: Number(bet.odds),
      validOdds: [currentMarketOdds],
      orderMode: 'OPEN_MATCHER',
    });

    if (decision.action === 'MATCH') {
      const execOdds = Number(decision.executionOdds || bet.odds);
      const groupKey = bet.exposureGroup || getExposureGroup(bet.matchId, bet.marketType, bet.runner, match);
      const userMatchedBets = await Bet.find({
        userId: bet.userId,
        matchId: { $in: [matchId, cleanId, altId] },
        status: { $in: ['MATCHED', 'matched', 'pending'] },
      }).lean();
      const sameGroupMatched = userMatchedBets.filter(
        (b) => (b.exposureGroup || getExposureGroup(b.matchId, b.marketType, b.runner, match)) === groupKey
      );

      const candidateForMatch = { ...(bet.toObject ? bet.toObject() : bet), odds: execOdds };
      const adj = calculateOpenToMatchedAdjustment({
        existingGroupBets: sameGroupMatched,
        openBet: candidateForMatch,
        matchDoc: match,
      });

      // Atomically claim the open bet BEFORE adjusting wallet/emitting to prevent concurrent double-matches
      const claimed = await Bet.findOneAndUpdate(
        { _id: bet._id, status: { $in: ['OPEN', 'open', 'unmatched'] } },
        {
          $set: {
            status: 'MATCHED',
            odds: execOdds,
            effectiveOdds: execOdds,
            lockedAmount: adj.newLockedAmount,
            exposureGroup: adj.exposureGroup,
          },
        },
        { returnDocument: 'after' }
      );
      if (!claimed) {
        continue; // Already matched or cancelled concurrently
      }

      let updatedUser = null;
      if (adj.walletCredit !== 0) {
        const query = adj.walletCredit < 0
          ? { username: bet.userId, walletBalance: { $gte: Math.abs(adj.walletCredit) } }
          : { username: bet.userId };
        updatedUser = await User.findOneAndUpdate(
          query,
          { $inc: { walletBalance: adj.walletCredit } },
          { returnDocument: 'after' }
        );
        if (!updatedUser && adj.walletCredit < 0) {
          // Revert claim cleanly if balance dropped concurrently
          await Bet.updateOne(
            { _id: bet._id, status: 'MATCHED' },
            {
              $set: {
                status: 'OPEN',
                effectiveOdds: null,
                lockedAmount: bet.lockedAmount,
              },
            }
          ).catch(() => {});
          continue;
        }
      }

      matchedCount++;
      redisCache.invalidateUserMatchBets(bet.userId, bet.matchId);

      if (updatedUser) {
        redisCache.setUserWallet(updatedUser.username, {
          balance: updatedUser.walletBalance,
          credit: updatedUser.credit || 0
        }, 15000).catch(() => {});
      }
      redisCache.invalidateAllDownlineCaches().catch(() => {});

      console.log(`[OPEN BET MATCHED] Bet ${claimed._id} (${(claimed.type || 'back').toUpperCase()}) for user ${claimed.userId} matched at exact odds ${execOdds} (Live: ${currentMarketOdds}, source: ${resolvedLive ? 'live_cache' : 'db'}, walletCredit: ${adj.walletCredit}) on ${claimed.matchName}`);

      if (io) {
        if (updatedUser) {
          io.emit('wallet_updated', { userId: updatedUser.username, balance: updatedUser.walletBalance });
        }
        io.emit('open_bet_matched', {
          betId: claimed._id,
          matchId: claimed.matchId,
          runner: claimed.runner,
          odds: execOdds,
          stake: claimed.stake,
          type: claimed.type,
          userId: claimed.userId,
          status: 'MATCHED'
        });
        io.emit('bet_placed', { matchId: claimed.matchId, bet: claimed });
      }
    }
  }

  return matchedCount;
}

/**
 * Expire unmatched open bets when a match concludes or settles.
 * "otherwise it goes to garbage and user get the amount"
 * Unmatched open bets are cancelled and full liability is refunded back to the user's wallet.
 */
async function expireAndRefundOpenBets(matchId, io, reason = 'MATCH_CONCLUDED') {
  if (!matchId) return 0;
  const cleanId = String(matchId).replace(/^id/, '');
  const altId = `id${cleanId}`;

  const openBets = await Bet.find({
    matchId: { $in: [matchId, cleanId, altId] },
    status: { $in: ['OPEN', 'open', 'unmatched', 'pending'] }
  });

  if (!openBets || openBets.length === 0) return 0;

  let refundedCount = 0;

  for (const bet of openBets) {
    const refundAmount = bet.lockedAmount != null
      ? Math.max(0, Number(bet.lockedAmount))
      : getStandaloneLiability(bet);

    const user = refundAmount > 0
      ? await User.findOneAndUpdate(
        { username: bet.userId },
        { $inc: { walletBalance: refundAmount } },
        { returnDocument: 'after' }
      )
      : await User.findOne({ username: bet.userId });

    bet.status = 'CANCELLED';
    bet.lockedAmount = 0;
    bet.result = 'EXPIRED_UNMATCHED';
    bet.settledAt = new Date();
    await bet.save();
    refundedCount++;
    redisCache.invalidateUserMatchBets(bet.userId, bet.matchId);

    if (user) {
      redisCache.setUserWallet(user.username, {
        balance: user.walletBalance,
        credit: user.credit || 0
      }, 15000).catch(() => {});
    }

    console.log(`[OPEN BET GARBAGE REFUND] User ${bet.userId} refunded ${refundAmount} for unmatched open bet on ${bet.matchName} (${reason})`);

    if (io) {
      if (user) {
        io.emit('wallet_updated', { userId: user.username, balance: user.walletBalance });
      }
      io.emit('bet_settled', {
        betId: bet._id,
        status: 'cancelled',
        message: `Unmatched open bet expired & refunded: ${refundAmount}`,
        matchName: bet.matchName
      });
    }
  }

  return refundedCount;
}

/**
 * Allows a user to cancel their own open bet before it matches, refunding stake/liability immediately.
 */
async function cancelUserOpenBet(betId, username, io) {
  const safeUsername = String(username || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let bet = await Bet.findOne({ _id: betId, userId: username });
  if (!bet && safeUsername) {
    bet = await Bet.findOne({ _id: betId, userId: { $regex: new RegExp(`^${safeUsername}$`, 'i') } });
  }
  if (!bet) {
    throw new Error('Bet not found');
  }

  const isEligible = ['OPEN', 'open', 'unmatched'].includes(bet.status);
  if (!isEligible) {
    throw new Error('Only open/unmatched bets can be cancelled');
  }

  // Atomically claim the open bet so concurrent cancel/match requests cannot double-refund
  const claimedBet = await Bet.findOneAndUpdate(
    { _id: bet._id, status: { $in: ['OPEN', 'open', 'unmatched'] } },
    {
      $set: {
        status: 'CANCELLED',
        lockedAmount: 0,
        result: 'USER_CANCELLED',
        settledAt: new Date()
      }
    },
    { new: false }
  );

  if (!claimedBet) {
    throw new Error('Only open/unmatched bets can be cancelled');
  }

  const refundAmount = claimedBet.lockedAmount != null
    ? Math.max(0, Number(claimedBet.lockedAmount))
    : getStandaloneLiability(claimedBet);

  const user = refundAmount > 0
    ? await User.findOneAndUpdate(
      { username: claimedBet.userId },
      { $inc: { walletBalance: refundAmount } },
      { returnDocument: 'after' }
    )
    : await User.findOne({ username: claimedBet.userId });

  if (user) {
    redisCache.invalidateUserMatchBets(claimedBet.userId, claimedBet.matchId);
    await redisCache.setUserWallet(user.username, {
      balance: user.walletBalance,
      credit: user.credit || 0
    }, 15000).catch(() => {});
  }
  redisCache.invalidateAllDownlineCaches().catch(() => {});

  console.log(`[USER CANCEL OPEN BET] User ${username} cancelled open bet ${betId}, refunded ${refundAmount}`);

  if (io && user) {
    io.emit('wallet_updated', { userId: user.username, balance: user.walletBalance });
    io.emit('bet_cancelled', {
      betId: claimedBet._id,
      matchId: claimedBet.matchId,
      userId: user.username,
      reason: 'User cancelled open bet'
    });
    io.emit('bet_settled', {
      betId: claimedBet._id,
      matchId: claimedBet.matchId,
      status: 'cancelled',
      message: `Open bet cancelled. ${refundAmount} refunded.`,
      matchName: claimedBet.matchName
    });
  }

  return { success: true, refunded: refundAmount, balance: user?.walletBalance || 0 };
}

module.exports = {
  checkAndMatchOpenBets,
  expireAndRefundOpenBets,
  cancelUserOpenBet,
  getActiveMarketOdds,
  normalizeLiveMatchDoc,
  isOpenBetMarketSuspended,
};

