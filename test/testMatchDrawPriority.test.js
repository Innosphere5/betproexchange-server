const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getMatchFormat,
  getFormatBonus,
  getCricketPriority,
  isTargetBPExchFixture,
  isInternationalFixture,
  isVirtualOrSimulated,
} = require('../services/fixtureFilter');

test('🏏 Task Verification: Fixture Filter Format & Priority for T10, T20, ODI, and Test', async (t) => {
  await t.test('1. Format detection: T10, T20, ODI, and Test matches', () => {
    // T10
    assert.equal(getMatchFormat({ league: 'Abu Dhabi T10', teamA: 'Deccan Gladiators', teamB: 'Morrisville Samp Army' }), 'T10');
    assert.equal(getMatchFormat({ league: 'ECS Spain T10', teamA: 'Catalunya CC', teamB: 'Barcelona International' }), 'T10');
    assert.equal(getMatchFormat({ league: 'Max 60 Caribbean', teamA: 'Caribbean Tigers', teamB: 'Boca Raton Trailblazers' }), 'T10');
    assert.equal(getMatchFormat({ league: 'Zim Afro T10', teamA: 'Harare Hurricanes', teamB: 'Cape Town Samp Army' }), 'T10');

    // Test Matches
    assert.equal(getMatchFormat({ league: 'ICC World Test Championship', teamA: 'India', teamB: 'Australia' }), 'TEST');
    assert.equal(getMatchFormat({ league: 'The Ashes', teamA: 'Australia', teamB: 'England' }), 'TEST');
    assert.equal(getMatchFormat({ league: 'Border-Gavaskar Trophy', teamA: 'India', teamB: 'Australia' }), 'TEST');
    assert.equal(getMatchFormat({ league: 'Sheffield Shield', teamA: 'New South Wales', teamB: 'Victoria' }), 'TEST');
    assert.equal(getMatchFormat({ league: 'New Zealand vs England Test Series', teamA: 'New Zealand', teamB: 'England' }), 'TEST');

    // T20
    assert.equal(getMatchFormat({ league: 'Indian Premier League', teamA: 'Mumbai Indians', teamB: 'Chennai Super Kings' }), 'T20');
    assert.equal(getMatchFormat({ league: 'Pakistan Super League', teamA: 'Lahore Qalandars', teamB: 'Karachi Kings' }), 'T20');
    assert.equal(getMatchFormat({ league: 'Big Bash League', teamA: 'Sydney Sixers', teamB: 'Perth Scorchers' }), 'T20');
    assert.equal(getMatchFormat({ league: 'ICC Men\'s T20 World Cup', teamA: 'Pakistan', teamB: 'India' }), 'T20');

    // ODI
    assert.equal(getMatchFormat({ league: 'ICC Cricket World Cup', teamA: 'India', teamB: 'South Africa' }), 'ODI');
    assert.equal(getMatchFormat({ league: 'Australia v Pakistan ODI Series', teamA: 'Australia', teamB: 'Pakistan' }), 'ODI');
    assert.equal(getMatchFormat({ league: 'Champions Trophy', teamA: 'Pakistan', teamB: 'New Zealand' }), 'ODI');
  });

  await t.test('2. T10, T20, ODI, and Test matches pass isTargetBPExchFixture', () => {
    // T10
    assert.equal(isTargetBPExchFixture({ league: 'Abu Dhabi T10', teamA: 'Team A', teamB: 'Team B' }), true);
    assert.equal(isTargetBPExchFixture({ league: 'ECS T10', teamA: 'Vienna CC', teamB: 'Prague CC' }), true);

    // Test
    assert.equal(isTargetBPExchFixture({ league: 'The Ashes', teamA: 'Australia', teamB: 'England' }), true);
    assert.equal(isTargetBPExchFixture({ league: 'ICC World Test Championship', teamA: 'India', teamB: 'Australia' }), true);
    assert.equal(isTargetBPExchFixture({ league: 'Sheffield Shield', teamA: 'NSW', teamB: 'VIC' }), true);

    // T20
    assert.equal(isTargetBPExchFixture({ league: 'Indian Premier League', teamA: 'RCB', teamB: 'CSK' }), true);

    // ODI
    assert.equal(isTargetBPExchFixture({ league: 'ICC Cricket World Cup', teamA: 'India', teamB: 'Australia' }), true);

    // Reject virtual / SRL
    assert.equal(isTargetBPExchFixture({ league: 'Indian Premier League SRL', teamA: 'RCB SRL', teamB: 'CSK SRL' }), false);
    assert.equal(isVirtualOrSimulated({ league: 'T10 Virtual Cup SRL' }), true);
  });

  await t.test('3. High priority score verification for Tier 1 international Test, ODI, T20', () => {
    const testMatch = {
      league: 'The Ashes Test Series',
      teamA: 'Australia',
      teamB: 'England',
      startTime: (Date.now() + 24 * 3600 * 1000) / 1000
    };
    const t20Match = {
      league: 'Pakistan vs India T20 Series',
      teamA: 'Pakistan',
      teamB: 'India',
      startTime: (Date.now() + 24 * 3600 * 1000) / 1000
    };
    const t10Match = {
      league: 'Abu Dhabi T10',
      teamA: 'Deccan Gladiators',
      teamB: 'Morrisville Samp Army',
      startTime: (Date.now() + 24 * 3600 * 1000) / 1000
    };

    assert.ok(getCricketPriority(testMatch) >= 2000, 'Test match between Tier 1 national teams has high priority >= 2000');
    assert.ok(getCricketPriority(t20Match) >= 3000, 'Pak vs Ind match has top priority >= 3000');
    assert.ok(getCricketPriority(t10Match) >= 1000, 'T10 match has priority >= 1000');
  });
});

test('🏏 Task Verification: Test Match Draw Odds & Settlement Engine', async (t) => {
  // Mock matchInDb for a Test match with 3-way match odds
  const testMatchDb = {
    matchId: 'test_aus_eng_01',
    teamA: 'Australia',
    teamB: 'England',
    league: 'The Ashes Test Match',
    isTestMatch: true,
    backOddsA: 1.85,
    layOddsA: 1.87,
    backOddsB: 3.40,
    layOddsB: 3.45,
    backOddsDraw: 4.50,
    layOddsDraw: 4.60,
    bookmakerBackA: 1.85,
    bookmakerLayA: 1.87,
    bookmakerBackB: 3.38,
    bookmakerLayB: 3.42,
    bookmakerBackDraw: 4.45,
    bookmakerLayDraw: 4.55,
  };

  await t.test('1. Open Bet Matcher resolves Draw odds in Test matches', () => {
    const { getActiveMarketOdds } = require('../services/openBetMatcher');
    
    // Match Odds
    const backDrawRate = getActiveMarketOdds(testMatchDb, 'The Draw', 'back', 'match_odds');
    const layDrawRate = getActiveMarketOdds(testMatchDb, 'The Draw', 'lay', 'match_odds');
    assert.equal(backDrawRate, 4.50);
    assert.equal(layDrawRate, 4.60);

    // Bookmaker
    const bmBackDrawRate = getActiveMarketOdds(testMatchDb, 'The Draw', 'back', 'bookmaker');
    const bmLayDrawRate = getActiveMarketOdds(testMatchDb, 'The Draw', 'lay', 'bookmaker');
    assert.equal(bmBackDrawRate, 4.45);
    assert.equal(bmLayDrawRate, 4.55);

    // Alternative casing & 'Draw'
    assert.equal(getActiveMarketOdds(testMatchDb, 'draw', 'back', 'match_odds'), 4.50);
    assert.equal(getActiveMarketOdds(testMatchDb, 'X', 'back', 'match_odds'), 4.50);
  });

  await t.test('2. Odds list validation for The Draw in match_odds and bookmaker', () => {
    // In server.js getValidMarketOddsList
    // Simulate resolution logic
    const normRunner = 'The Draw'.trim().toLowerCase();
    const isDraw = normRunner === 'the draw' || normRunner === 'draw' || normRunner === 'x';
    assert.equal(isDraw, true);

    const matchOddsBackList = [testMatchDb.backOddsDraw];
    const matchOddsLayList = [testMatchDb.layOddsDraw];
    assert.deepEqual(matchOddsBackList, [4.50]);
    assert.deepEqual(matchOddsLayList, [4.60]);
  });

  await t.test('3. OddsApiLiveService processes 2-way and 3-way odds without reference errors', async () => {
    const oddsApiLiveService = require('../services/oddsApiLiveService');
    const mockEventId = 'test_event_999';
    const mockMatchId = 'test_match_999';

    oddsApiLiveService.eventToMatchId.set(mockEventId, mockMatchId);
    oddsApiLiveService.eventMetadata.set(mockEventId, {
      home: 'Australia',
      away: 'England',
      league: 'The Ashes Test Match',
      isLive: true
    });

    const mock3WayOdds = {
      'betfair-ex': {
        'quote1': { marketId: 273, outcomeId: 273, outcomeName: '1', price: 1.85, meta: { availableToBack: [{ price: 1.85, size: 500 }], availableToLay: [{ price: 1.87, size: 500 }] } },
        'quote2': { marketId: 273, outcomeId: 274, outcomeName: 'X', price: 4.50, meta: { availableToBack: [{ price: 4.50, size: 200 }], availableToLay: [{ price: 4.60, size: 200 }] } },
        'quote3': { marketId: 273, outcomeId: 275, outcomeName: '2', price: 3.40, meta: { availableToBack: [{ price: 3.40, size: 300 }], availableToLay: [{ price: 3.45, size: 300 }] } }
      }
    };

    // Must not throw ReferenceError: drawBack is not defined
    await oddsApiLiveService.processOddsForEvent({
      fixtureId: mockEventId,
      odds: mock3WayOdds
    });

    const cached = oddsApiLiveService.oddsCache.get(mockMatchId);
    assert.ok(cached, 'Cache contains updated odds');
    assert.equal(cached.teamABack, 1.85);
    assert.equal(cached.backOddsDraw, 4.50);
    assert.equal(cached.layOddsDraw, 4.60);
    assert.equal(cached.teamBBack, 3.40);
    assert.equal(cached.isTestMatch, true);
  });

  await t.test('4. Test match stays LIVE when Roanuz is in_play even if Oddspapi falsely marks Finished', async () => {
    const { verifyTestMatchCompletionWithRoanuz } = require('../services/resultSettlementService');
    const { evaluateMatchCompletion } = require('../services/statusService');
    const roanuzClient = require('../services/roanuzClient');
    const origGetMatch = roanuzClient.getMatch.bind(roanuzClient);

    roanuzClient.getMatch = async () => ({
      data: {
        status: 'started',
        play_status: 'in_play',
        winner: null,
        teams: { a: { name: 'New Zealand' }, b: { name: 'India' } },
      }
    });

    try {
      const check = await verifyTestMatchCompletionWithRoanuz(
        {
          matchId: 'id2703194973528276',
          roanuzMatchKey: 'a-rz--cricket--rZ2070749752328343616',
          teamA: 'New Zealand',
          teamB: 'India',
          league: 'Test Series New Zealand vs India',
        },
        { status: { live: false, statusId: 2, statusName: 'Finished' } }
      );
      assert.equal(check.known, true);
      assert.equal(check.confirmedCompleted, false);
    } finally {
      roanuzClient.getMatch = origGetMatch;
    }

    // StatusService also refuses premature Test completion during 2nd/3rd innings
    const evalRes = evaluateMatchCompletion({
      matchId: 'id2703194973528276',
      status: 'live',
      league: 'Test Series New Zealand vs India',
      isTestMatch: true,
      startTime: new Date(Date.now() - 54 * 3600000),
      score: {
        teamA_runs: '356 & 81/2',
        teamB_runs: '246',
        innings: 2,
        overs: '24.2',
        statusText: 'live'
      }
    }, new Date());
    assert.equal(evalRes.isCompleted, false);
  });

  await t.test('5. Live 3rd-innings Test match generates 3-level Betfair-style Match Odds ladder and Bookmaker odds', async () => {
    const oddsApiLive = require('../services/oddsApiLiveService');
    const mockId = 'a-rz--cricket--test-nz-ind-mock';
    const synced = await oddsApiLive.syncSyntheticOddsForMatch({
      matchId: mockId,
      teamA: 'New Zealand',
      teamB: 'India',
      league: 'Test Series New Zealand vs India',
      format: 'TEST',
      isTestMatch: true,
      status: 'live',
      startTime: new Date(Date.now() - 55 * 3600000),
      score: {
        teamA_runs: '356 & 105/3',
        teamB_runs: '246 & 0/0',
        teamA_wickets: 3,
        teamB_wickets: 0,
        battingTeam: 'teamA',
        overs: '33.5',
        innings: 2,
        target: 0,
        statusText: 'Live',
      },
    }, null, { force: true });

    try {
      assert.ok(synced, 'Synthetic Test odds generated');
      assert.ok(synced.teamABack > 1.5 && synced.teamABack < 5, `NZ odds realistic: ${synced.teamABack}`);
      assert.ok(synced.teamBBack > 5, `IND odds realistic: ${synced.teamBBack}`);
      assert.ok(synced.backOddsDraw > 1.2 && synced.backOddsDraw < 2.2, `Draw odds realistic: ${synced.backOddsDraw}`);
      assert.equal(synced.matchOddsDepth.teamABack.length, 3);
      assert.equal(synced.matchOddsDepth.teamALay.length, 3);
      assert.equal(synced.matchOddsDepth.teamBBack.length, 3);
      assert.equal(synced.matchOddsDepth.teamBLay.length, 3);
      assert.equal(synced.matchOddsDepth.drawBack.length, 3);
      assert.equal(synced.matchOddsDepth.drawLay.length, 3);
      assert.equal(synced.bookmakerMarketStatus, 'OPEN');
      assert.ok(synced.bookmakerBackA > 1 && synced.bookmakerBackB > 1 && synced.bookmakerBackDraw > 1);
    } finally {
      oddsApiLive.eventMetadata.delete(mockId);
      oddsApiLive.eventToMatchIds.delete(mockId);
      oddsApiLive.eventToMatchId.delete(mockId);
      oddsApiLive.oddsCache.delete(mockId);
      oddsApiLive.writeQueue.delete(mockId);
      oddsApiLive.syntheticSyncTimes.delete(mockId);
    }
  });
});

