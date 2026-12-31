const Bet = require('../models/Bet');
const User = require('../models/User');

const Match = require('../models/Match');
const { distributeProfitLoss } = require('./hierarchyService');
const { capProfitByLimit } = require('./limitService');
const { expireAndRefundOpenBets } = require('./openBetMatcher');
const { getExposureGroup, getStandaloneLiability } = require('./exposureEngine');
const supabaseService = require('./supabaseService');

/**
 * Numberline Rate Adjustment Algorithm:
 * - When a user placed a bet at rate 7:
 *     - If the market rate goes UP to 9, 10, 11 (rate >= 8):
 *       user gets the amount at the 8 rate (not 9, 10, 11).
 *     - If the market rate goes DOWN like 6, 4, 3, 2, 1 (rate <= 6):
 *       user gets the amount of 5.
 *     - If the market rate stays at 7:
 *       user gets rate 7.
 * - Otherwise (for any placed rate other than 7):
 *     - Works normally as current.
 */
function getEffectiveSettlementRate(placedRate, marketRate) {
    const placed = Number(placedRate);
    if (placed === 7 && marketRate != null && !isNaN(marketRate)) {
        const current = Number(marketRate);
        if (current >= 8) {
            return 8; // Capped at rate 8 if rate goes 9, 10, 11...
        } else if (current <= 6) {
            return 5; // Floored at rate 5 if rate goes down 6, 4, 3, 2, 1...
        } else {
            return current;
        }
    }
    return placed;
}

/**
 * Pure group settlement calculator for a single user's active bets in a shared exposure group.
 * Nets profit/loss across all hedged/offsetting bets on the match and reconciles exact locked exposure.
 */
async function computeGroupSettlementOutcome({ bets, winningTeam, match, isRefund, options = {}, capProfitFn = capProfitByLimit }) {
    const normWinning = String(winningTeam || '').trim().toLowerCase();
    const cleanWinning = normWinning.replace(/\s+bm$/i, '').trim();
    const firstBet = bets[0] || {};
    const totalLocked = bets.reduce(
        (sum, bet) => sum + (bet.lockedAmount != null ? Number(bet.lockedAmount) : getStandaloneLiability(bet)),
        0
    );

    if (isRefund) {
        return {
            isRefund: true,
            totalLocked,
            rawMarketPL: 0,
            commission: 0,
            finalNetPL: 0,
            walletCredit: totalLocked,
            houseNet: 0,
            betOutcomes: bets.map((bet) => ({
                bet,
                status: 'cancelled',
                effectiveOdds: Number(bet.odds || 0),
                closingOdds: null,
                payout: bet.lockedAmount != null ? Math.max(0, Number(bet.lockedAmount)) : getStandaloneLiability(bet),
                rawPL: 0,
                isWin: false,
            })),
        };
    }

    let rawMarketPL = 0;
    const betOutcomes = [];

    for (const bet of bets) {
        const isBack = (bet.type || 'back').toLowerCase() === 'back';
        const normRunner = String(bet.runner || '').trim().toLowerCase();
        const cleanRunner = normRunner.replace(/\s+bm$/i, '').trim();

        let runnerWon = false;
        if (bet.marketType === 'tied_match') {
            runnerWon = normWinning === 'tie' ? normRunner.includes('yes') : normRunner.includes('no');
        } else {
            const isDrawWinner = ['the draw', 'draw', 'x'].includes(cleanWinning);
            const isDrawRunner = ['the draw', 'draw', 'x'].includes(cleanRunner);
            if (isDrawWinner && isDrawRunner) {
                runnerWon = true;
            } else if (isDrawWinner !== isDrawRunner && (isDrawWinner || isDrawRunner)) {
                runnerWon = false;
            } else {
                runnerWon = (cleanRunner === cleanWinning) ||
                            (cleanWinning && cleanRunner && (cleanRunner.includes(cleanWinning) || cleanWinning.includes(cleanRunner)));
            }
        }

        const isWin = isBack ? runnerWon : !runnerWon;
        const liability = getStandaloneLiability(bet);

        let currentMarketRate = options?.marketRates?.[bet.runner] || options?.currentRate || bet.closingOdds || bet.currentOdds;
        if (currentMarketRate == null && match) {
            const isTeamA = match.teamA && cleanRunner.includes(match.teamA.toLowerCase().trim());
            const isTeamB = match.teamB && cleanRunner.includes(match.teamB.toLowerCase().trim());
            if (isTeamA) {
                currentMarketRate = isBack ? (match.backOddsA || match.bookmakerBackA) : (match.layOddsA || match.bookmakerLayA);
            } else if (isTeamB) {
                currentMarketRate = isBack ? (match.backOddsB || match.bookmakerBackB) : (match.layOddsB || match.bookmakerLayB);
            }
        }

        const effectiveOdds = getEffectiveSettlementRate(bet.odds, currentMarketRate);
        const profitIfWin = isBack ? Math.round(bet.stake * (effectiveOdds - 1)) : bet.stake;
        const betRawPL = isWin ? profitIfWin : -liability;
        rawMarketPL += betRawPL;

        betOutcomes.push({
            bet,
            status: isWin ? 'won' : 'lost',
            effectiveOdds,
            closingOdds: currentMarketRate != null ? Number(currentMarketRate) : null,
            payout: isWin ? (liability + Math.round(profitIfWin * 0.95)) : 0,
            rawPL: betRawPL,
            isWin,
        });
    }

    let commission = 0;
    let finalNetPL = rawMarketPL;
    if (rawMarketPL > 0) {
        commission = Math.round(rawMarketPL * 0.05);
        const rawNetProfit = rawMarketPL - commission;
        const capped = await capProfitFn(firstBet.userId, firstBet.marketType || 'cricket', rawNetProfit);
        finalNetPL = Number(capped?.netProfit ?? rawNetProfit);
    }

    const walletCredit = totalLocked + finalNetPL;
    const houseNet = -finalNetPL;

    return {
        isRefund: false,
        totalLocked,
        rawMarketPL,
        commission,
        finalNetPL,
        walletCredit,
        houseNet,
        betOutcomes,
    };
}

/**
 * settleMatch
 * @param {string} matchId - The unique ID of the match
 * @param {string} winningTeam - The team that won, or 'REFUND'/'VOID' for no result/ties
 * @param {object} io - Socket.io instance for notifications
 * @param {object} options - Optional context { marketRates, currentRate }
 */
const inFlightMatchSettlements = new Set();

const settleMatch = async (matchId, winningTeam, io, options = {}) => {
    const altMatchId = String(matchId).startsWith('id') ? String(matchId).replace(/^id/, '') : ('id' + String(matchId));
    const matchIdList = [matchId, altMatchId];
    const lockKey = [String(matchId || '').trim().toLowerCase(), String(altMatchId || '').trim().toLowerCase()].sort()[0];
    if (!lockKey) return;
    if (inFlightMatchSettlements.has(lockKey)) {
        console.log(`[SETTLEMENT] Skipping duplicate concurrent settlement for matchId: ${matchId}`);
        return;
    }
    inFlightMatchSettlements.add(lockKey);
    try {
        console.log(`[SETTLEMENT] Beginning settlement for matchId: ${matchId}`);
        console.log(`[SETTLEMENT] Declared Result/Winner: ${winningTeam}`);

        // 1. Expire any remaining unmatched open bets -> goes to garbage and refund users
        try {
            await expireAndRefundOpenBets(matchId, io, 'MATCH_SETTLED');
        } catch (err) {
            console.error('[SETTLEMENT] Error expiring open bets:', err.message);
        }

        // Fetch match to resolve runner market rates if needed
        const match = await Match.findOne({ matchId: { $in: matchIdList } });

        // Find all active bets for this match (only match outcome markets: match_odds, bookmaker, tied_match)
        const candidateBets = await Bet.find({
            matchId: { $in: matchIdList },
            status: { $in: ['pending', 'MATCHED', 'matched'] },
            marketType: { $in: ['match_odds', 'bookmaker', 'tied_match', null, undefined, ''] }
        }).select('_id').lean();

        if (candidateBets.length === 0) {
            console.log(`[SETTLEMENT] No pending bets found for matchId: ${matchId}`);
            return;
        }

        // Atomically claim each bet into 'settling' so concurrent triggers (Roanuz / cron / manual)
        // cannot double-credit wallets or double-distribute hierarchy shares.
        const claimedBets = [];
        for (const candidate of candidateBets) {
            const claimed = await Bet.findOneAndUpdate(
                { _id: candidate._id, status: { $in: ['pending', 'MATCHED', 'matched'] } },
                { $set: { status: 'settling' } },
                { returnDocument: 'after' }
            );
            if (claimed) claimedBets.push(claimed);
        }

        if (claimedBets.length === 0) {
            console.log(`[SETTLEMENT] All pending bets for matchId ${matchId} were already claimed by another settlement worker.`);
            return;
        }

        const activeBets = claimedBets;
        const normWinning = String(winningTeam || '').trim().toLowerCase();
        const isRefund = ['refund', 'void'].includes(normWinning) || (normWinning === 'tie' && !activeBets.some(b => b.marketType === 'tied_match'));
        const settledForArchive = [];

        // Group active bets by userId + exposureGroup so zero-balance & hedged books settle accurately as a net position
        const groupedBets = new Map();
        for (const bet of activeBets) {
            const grp = bet.exposureGroup || getExposureGroup(bet.matchId, bet.marketType, bet.runner, match);
            const key = `${bet.userId}::${grp}`;
            if (!groupedBets.has(key)) groupedBets.set(key, []);
            groupedBets.get(key).push(bet);
        }

        for (const [, userGroupBets] of groupedBets.entries()) {
            const firstBet = userGroupBets[0];
            let walletCredited = false;
            try {
            const settlement = await computeGroupSettlementOutcome({
                bets: userGroupBets,
                winningTeam,
                match,
                isRefund,
                options,
                capProfitFn: capProfitByLimit,
            });

            // Atomically credit wallet with net settlement (totalLocked + net P/L)
            let updatedUser = null;
            if (settlement.walletCredit !== 0) {
                updatedUser = await User.findOneAndUpdate(
                    { username: firstBet.userId },
                    { $inc: { walletBalance: settlement.walletCredit } },
                    { returnDocument: 'after' }
                );
                walletCredited = true;
            } else {
                updatedUser = await User.findOne({ username: firstBet.userId });
            }

            if (updatedUser) {
                try {
                    const redisCache = require('./upstashRedisCache');
                    redisCache.invalidateUserMatchBets(updatedUser.username, matchId);
                    redisCache.setUserWallet(updatedUser.username, {
                        balance: updatedUser.walletBalance,
                        credit: updatedUser.credit || 0
                    }, 15000).catch(() => {});
                } catch (_) {}
            }

            for (const item of settlement.betOutcomes) {
                const b = item.bet;
                b.status = item.status;
                b.effectiveOdds = item.effectiveOdds;
                b.closingOdds = item.closingOdds;
                b.payout = item.payout;
                b.result = winningTeam;
                b.settledAt = new Date();
                await b.save();
                settledForArchive.push(b);
            }

            if (!isRefund && settlement.houseNet !== 0) {
                await distributeProfitLoss(
                    firstBet.userId,
                    settlement.houseNet,
                    { matchName: firstBet.matchName, selection: firstBet.runner },
                    io
                );
            }

            console.log(
                `[SETTLEMENT GROUP] User: ${firstBet.userId} | Bets: ${userGroupBets.length} | Locked: ${settlement.totalLocked} | NetPL: ${settlement.finalNetPL} | WalletCredit: ${settlement.walletCredit} | HouseNet: ${settlement.houseNet}`
            );

            if (io) {
                if (updatedUser) {
                    io.emit('wallet_updated', { userId: updatedUser.username, balance: updatedUser.walletBalance });
                }
                for (const item of settlement.betOutcomes) {
                    io.emit('bet_settled', {
                        betId: item.bet._id,
                        status: item.status,
                        effectiveRate: item.effectiveOdds,
                        payout: item.payout,
                        netMarketPL: settlement.finalNetPL,
                        matchName: item.bet.matchName,
                        message: isRefund
                            ? `Match Void: ${settlement.walletCredit} refunded`
                            : (settlement.finalNetPL >= 0
                                ? `Settled: +${settlement.finalNetPL} net profit`
                                : `Settled: ${settlement.finalNetPL} net P/L`),
                    });
                }
            }
            } catch (groupErr) {
                console.error(`[SETTLEMENT GROUP ERROR] User: ${firstBet.userId} | matchId: ${matchId}:`, groupErr);
                if (!walletCredited) {
                    const betIds = userGroupBets.map(b => b._id);
                    await Bet.updateMany(
                        { _id: { $in: betIds }, status: 'settling' },
                        { $set: { status: 'MATCHED' } }
                    ).catch(() => {});
                }
            }
        }

        console.log(`[SETTLEMENT] Finished resolving ${activeBets.length} bets (${groupedBets.size} net market group(s)) for matchId: ${matchId}`);

        try {
            const redisCache = require('./upstashRedisCache');
            await Promise.all([
                redisCache.invalidateAllDownlineCaches(),
                redisCache.invalidateAllReportCaches()
            ]);
        } catch (_) {}

        if (settledForArchive.length > 0) {
            supabaseService.archiveSettledBets(settledForArchive).catch(() => {});
        }

        // Write-through completed result to 24h cache if match doc exists and clear stale live entries
        try {
            const resultCacheService = require('./resultCacheService');
            if (match) {
                match.status = 'completed';
                match.winner = winningTeam;
                match.completedAt = match.completedAt || new Date();
                await resultCacheService.publishCompletedMatchResult(match, io, { broadcastCatalog: false }).catch(() => {});
            } else {
                await resultCacheService.evictMatchIds([matchId]);
            }

            const { cleanupCompletedMatches } = require('./matchService');
            cleanupCompletedMatches().catch(() => {});
        } catch (rErr) {}
    } catch (error) {
        console.error(`[SETTLEMENT ERROR] Failed to settle matchId ${matchId}:`, error);
    } finally {
        inFlightMatchSettlements.delete(lockKey);
    }
};

module.exports = { settleMatch, getEffectiveSettlementRate, computeGroupSettlementOutcome };
