function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getFixtureStartTimeMs(fixture) {
  const rawStart = fixture?.startTime;
  if (rawStart === undefined || rawStart === null || rawStart === "") return null;
  if (rawStart instanceof Date) return rawStart.getTime();

  const parsed = Number(rawStart);
  if (!Number.isFinite(parsed)) return null;

  return parsed > 1e12 ? parsed : parsed * 1000;
}

const TIER1_TEAMS = new Set([
  "india",
  "australia",
  "england",
  "south africa",
  "pakistan",
  "new zealand",
  "sri lanka",
  "west indies",
  "bangladesh",
  "afghanistan",
  "zimbabwe",
  "ireland",
]);

const TIER2_TEAMS = new Set([
  "netherlands",
  "scotland",
  "namibia",
  "nepal",
  "oman",
  "united arab emirates",
  "uae",
  "canada",
  "usa",
  "united states",
]);

const TIER1_FRANCHISE_LEAGUES = [
  "indian premier league",
  "ipl",
  "pakistan super league",
  "psl",
  "big bash league",
  "bbl",
  // Women's Big Bash League (WBBL) — same coverage as men's BBL
  "women's big bash league",
  "womens big bash league",
  "wbbl",
  "caribbean premier league",
  "cpl",
  // Women's Caribbean Premier League
  "women's caribbean premier league",
  "wcpl",
  "the hundred",
  // Women's The Hundred
  "women's hundred",
  "sa20",
  "ilt20",
  "il t20",
  "international league t20",
  "bpl",
  "bangladesh premier league",
  "lpl",
  "lanka premier league",
  "acc asia cup",
  "asia cup",
  "major league cricket",
  "mlc",
  "womens premier league",
  "wpl",
  // Women's PSL
  "women's psl",
  "wpsl",
  "csa t20 challenge",
  "super smash",
  "vitality blast",
  "t20 blast",
  "global t20",
  "nepal premier league",
  // T10 Leagues
  "abu dhabi t10",
  "t10 league",
  "zim afro t10",
  "us masters t10",
  "max 60",
  "european cricket series",
  "ecs t10",
  "ecl t10",
  "t10 european",
];

const DOMESTIC_BLACKLIST_PATTERNS = [
  // Virtual / SRL / Cyber / Esports
  /\b(srl|simulated|virtual|cyber|esports|electronic)\b/i,
  // Youth / Under-19 / U23 / U17 / Academy / Practice / Warm-up / Friendly
  /\b(u19|u 19|under 19|under 19s|u23|under 23|u17|under 17|youth|academy|second xi|2nd xi|warm up|warm-up|practice|friendly)\b/i,
  // Legends / Veterans / Masters / Exhibition
  /\b(legends|championship of legends|road safety|veterans|masters|exhibition|charity|corporate)\b/i,
  // Minor local club cricket (excluding T10) & undecided playoff placeholders
  /\b(cricket club|club xi|1st place|2nd place|3rd place|4th place|tbd|tba)\b/i,
];

function isVirtualOrSimulated(fixture) {
  const combined = normalizeText([
    fixture?.tournament?.tournamentName,
    fixture?.participants?.participant1Name,
    fixture?.participants?.participant2Name,
    fixture?.league,
    fixture?.home_team,
    fixture?.away_team,
    fixture?.teamA,
    fixture?.teamB,
    fixture?.sportKey,
  ].join(" "));

  return /\b(srl|simulated|virtual|electronic|esports|cyber)\b/.test(combined);
}

function cleanTeamName(name) {
  const normalized = normalizeText(name);
  return normalized
    .replace(/\b(women|men|xi|national|team)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isNationalTeam(teamStr) {
  const cleaned = cleanTeamName(teamStr);
  return TIER1_TEAMS.has(cleaned) || TIER2_TEAMS.has(cleaned);
}

function isTier1NationalTeam(teamStr) {
  const cleaned = cleanTeamName(teamStr);
  return TIER1_TEAMS.has(cleaned);
}

function isCricketFixture(fixture) {
  if (isVirtualOrSimulated(fixture)) return false;

  const sportName = normalizeText(
    fixture?.sport?.sportName || fixture?.sport_key || fixture?.sport || fixture?.sportKey || "",
  );
  if (sportName.includes("cricket")) return true;
  if (
    sportName.includes("football") ||
    sportName.includes("soccer") ||
    sportName.includes("tennis") ||
    sportName.includes("basketball")
  ) {
    return false;
  }

  const tournamentName = normalizeText(
    fixture?.tournament?.tournamentName ||
      fixture?.league ||
      fixture?.tournament ||
      "",
  );
  if (tournamentName.includes("cricket")) return true;

  const participantsText = normalizeText(
    [
      fixture?.participants?.participant1Name,
      fixture?.participants?.participant2Name,
      fixture?.home_team,
      fixture?.away_team,
      fixture?.teamA,
      fixture?.teamB,
    ]
      .filter(Boolean)
      .join(" "),
  );

  if (participantsText.includes("cricket")) return true;

  const combinedText = `${tournamentName} ${participantsText}`;
  return /\b(cricket|t20|t20i|twenty20|twenty20 international|odi|one day international|one-day international|test|test match|t10|ten10|t-10|10 overs|10-over|icc|world cup|champions trophy|asia cup)\b/.test(
    combinedText,
  );
}

/**
 * Validates whether a fixture matches the standards of BPExch (bpexch.live):
 * - International ODI, T20I, Test matches between recognised national teams (AUS, IND, PAK, SL, ENG, SA, NZ, etc.)
 * - Major international tournaments (ICC World Cup, Champions Trophy, Asia Cup, CWC League 2)
 * - Top-tier franchise leagues (IPL, PSL, BBL, CPL, etc.)
 * - T10 leagues and tournaments (Abu Dhabi T10, Zim Afro T10, ECS, etc.)
 * - Rejects all minor/domestic/tournament-level state cricket
 */
function isTargetBPExchFixture(fixture) {
  if (!fixture) return false;
  if (isVirtualOrSimulated(fixture)) return false;

  const tName = normalizeText(
    fixture?.tournament?.tournamentName || fixture?.league || fixture?.tournament || "",
  );
  const p1 = normalizeText(
    fixture?.participants?.participant1Name || fixture?.home_team || fixture?.teamA || "",
  );
  const p2 = normalizeText(
    fixture?.participants?.participant2Name || fixture?.away_team || fixture?.teamB || "",
  );
  const sport = normalizeText(
    fixture?.sport?.sportName || fixture?.sport || fixture?.sportKey || "",
  );

  const combined = `${tName} ${p1} ${p2} ${sport}`;
  const isOfficialT10League = /\b(abu dhabi t10|zim afro t10|us masters t10|european cricket series|ecs t10|ecl t10|t10 european|t10 league|max 60|max60)\b/i.test(tName) ||
    (/\b(t10|ten10|t-10)\b/i.test(tName) && /\b(league|series|championship|cup|trophy|ecl|ecs)\b/i.test(tName));
  const isImportantTest = /\b(test match|test matches|test series|the ashes|ashes|border gavaskar|wtc|world test championship)\b/i.test(tName) ||
    /\b(test match|test series|the ashes|border gavaskar|world test championship)\b/i.test(combined) ||
    (/\btest\b/i.test(tName) && (isNationalTeam(p1) || isNationalTeam(p2)));

  // 1. Strict blacklist check (domestic club filter is bypassed for official T10 tournaments)
  for (const pattern of DOMESTIC_BLACKLIST_PATTERNS) {
    if (isOfficialT10League && (pattern.source.includes('cricket club') || pattern.source.includes('masters'))) continue;
    if (pattern.test(combined)) {
      return false;
    }
  }

  // 2. Official T10 Leagues (Abu Dhabi T10, Zim Afro, ECS, ECL, etc.)
  if (isOfficialT10League) {
    return true;
  }

  // 3. Important Test Matches (ICC World Test Championship, bilateral Test tours, Ashes, etc.)
  if (isImportantTest) {
    return true;
  }

  // 4. Tier 1 Franchise / League-Stage T20 Tournaments (IPL, PSL, BBL, SA20, ILT20, etc.)
  for (const league of TIER1_FRANCHISE_LEAGUES) {
    if (tName.includes(league)) {
      return true;
    }
  }

  // 5. International Series / Tournaments (ODI, T20I, Test, World Cup, Champions Trophy, Asia Cup)
  const isInternationalSeries =
    /\b(odi series|odi|one day international|t20i series|t20i|t20 series|test series|test match|world cup|t20 world cup|asia cup|champions trophy|icc|international|bilateral|tri series|tour of|the ashes|border gavaskar|world test championship|wtc|cwc)\b/i.test(
      tName,
    );

  const p1IsT1 = isTier1NationalTeam(p1);
  const p2IsT1 = isTier1NationalTeam(p2);
  const p1IsNat = isNationalTeam(p1);
  const p2IsNat = isNationalTeam(p2);

  // Both teams are Tier 1 Full Members (e.g. England vs Sri Lanka, South Africa vs Australia)
  if (p1IsT1 && p2IsT1) {
    return true;
  }

  // One team is Tier 1 and other is a national team (e.g. India vs Netherlands, Australia vs Scotland)
  if ((p1IsT1 || p2IsT1) && (p1IsNat && p2IsNat)) {
    return true;
  }

  // Both are national teams in an official ICC / international series (e.g. CWC League Two)
  if (isInternationalSeries && p1IsNat && p2IsNat) {
    return true;
  }

  // Official ICC / League-stage tournament involving T20/ODI/Test format (excluding minor club/regional games)
  const fmt = getMatchFormat(fixture);
  const isLeagueStageOrMajorEvent = /\b(league stage|group stage|super 8|super four|super 4|qualifier|eliminator|semi final|semifinal|final|premier league|super league)\b/i.test(tName);
  if (isLeagueStageOrMajorEvent && (fmt === 'T20' || fmt === 'ODI' || fmt === 'TEST')) {
    return true;
  }

  // If tournament is an official ICC tournament involving national teams
  if (
    /\b(icc cricket world cup|icc men s t20 world cup|champions trophy|asia cup|world test championship)\b/i.test(
      tName,
    ) &&
    p1IsNat &&
    p2IsNat
  ) {
    return true;
  }

  return false;
}

function getMatchFormat(fixture) {
  const tName = normalizeText(
    fixture?.tournament?.tournamentName || fixture?.league || fixture?.tournament || "",
  );
  const p1 = normalizeText(
    fixture?.participants?.participant1Name || fixture?.home_team || fixture?.teamA || "",
  );
  const p2 = normalizeText(
    fixture?.participants?.participant2Name || fixture?.away_team || fixture?.teamB || "",
  );
  const sport = normalizeText(
    fixture?.sport?.sportName || fixture?.sport || fixture?.sportKey || fixture?.format || "",
  );
  const combined = `${tName} ${p1} ${p2} ${sport}`;

  if (/\b(t10|ten10|t-10|10 overs|10-over|ecs|ecl|max 60|max60|abu dhabi t10|zim afro)\b/i.test(combined)) return 'T10';
  if (/\b(test|test match|test matches|test series|the ashes|ashes|border gavaskar|wtc|world test championship|sheffield shield|county championship|ranji trophy|quaid e azam|quaid azam|duleep|irani|plunket|first class|first-class|4-day|5-day|4 day|5 day)\b/i.test(combined)) return 'TEST';
  if (/\b(t20|t20i|d20|twenty20|twenty-20|twenty 20|indian premier league|ipl|pakistan super league|psl|big bash|bbl|wbbl|womens big bash|caribbean premier|cpl|wcpl|the hundred|hundred|sa20|ilt20|international league|major league cricket|mlc|womens premier league|wpl|wpsl|vitality blast|blast|super smash|smash)\b/i.test(combined)) return 'T20';
  if (/\b(odi|one day|one-day|list a|list-a|cwc|world cup|champions trophy|league 2)\b/i.test(combined)) return 'ODI';
  return 'OTHER';
}

function isTestMatchFormat(fixture) {
  if (!fixture) return false;
  const fmt = getMatchFormat(fixture);
  if (fmt === 'TEST') return true;
  if (fmt === 'T10' || fmt === 'T20' || fmt === 'ODI') return false;
  return Boolean(fixture?.isTestMatch);
}

function isInternationalFixture(fixture) {
  if (!fixture) return false;
  const p1 = normalizeText(
    fixture?.participants?.participant1Name || fixture?.home_team || fixture?.teamA || "",
  );
  const p2 = normalizeText(
    fixture?.participants?.participant2Name || fixture?.away_team || fixture?.teamB || "",
  );
  const tName = normalizeText(
    fixture?.tournament?.tournamentName || fixture?.league || fixture?.tournament || "",
  );
  return (
    isNationalTeam(p1) ||
    isNationalTeam(p2) ||
    /\b(odi|t20i|test|test match|test series|the ashes|border gavaskar|world test championship|wtc|tri series|world cup|champions trophy|asia cup|icc)\b/i.test(tName)
  );
}

function isPakistanOrIndia(teamStr) {
  const cleaned = cleanTeamName(teamStr);
  return cleaned === "pakistan" || cleaned === "india";
}

function getFormatBonus(fixtureOrTName) {
  const str = typeof fixtureOrTName === 'string' 
    ? fixtureOrTName 
    : `${fixtureOrTName?.tournament?.tournamentName || fixtureOrTName?.league || ''} ${fixtureOrTName?.teamA || ''} ${fixtureOrTName?.teamB || ''}`;
  
  if (/\b(test|test match|test matches|test series|the ashes|border gavaskar|wtc|world test championship)\b/i.test(str)) return 300;
  if (/\b(odi|one day|one-day)\b/i.test(str)) return 300;
  if (/\b(t20|t20i|twenty20)\b/i.test(str)) return 300;
  if (/\b(t10|ten10|t-10|10 overs|10-over|ecs|ecl)\b/i.test(str)) return 280;
  return 100;
}

function getCricketPriority(fixture) {
  if (!isTargetBPExchFixture(fixture)) return -1;

  const tName = normalizeText(
    fixture?.tournament?.tournamentName || fixture?.league || "",
  );
  const p1 = normalizeText(
    fixture?.participants?.participant1Name || fixture?.home_team || fixture?.teamA || "",
  );
  const p2 = normalizeText(
    fixture?.participants?.participant2Name || fixture?.away_team || fixture?.teamB || "",
  );

  const isLive = Boolean(
    fixture?.status?.live ||
      fixture?.status === "live" ||
      /live|in play|in-play/i.test(
        normalizeText(
          fixture?.status?.statusName || fixture?.status?.shortName || "",
        ),
      ),
  );
  const isCompleted = Boolean(
    fixture?.status === "completed" ||
      /finished|completed|ended/i.test(
        normalizeText(
          fixture?.status?.statusName || fixture?.status?.shortName || "",
        ),
      ),
  );

  // Live matches have absolute top priority (+20000)
  // Completed matches have penalty (-5000) so they sit at the bottom
  if (isLive) return 20000;
  if (isCompleted) return -5000;

  let prio = 0;
  const p1IsPakInd = isPakistanOrIndia(p1);
  const p2IsPakInd = isPakistanOrIndia(p2);
  const p1IsT1 = isTier1NationalTeam(p1);
  const p2IsT1 = isTier1NationalTeam(p2);

  // Tier 1: Top International featuring Pakistan or India (e.g. PAK vs ENG, PAK vs SL, IND vs NZ)
  if ((p1IsPakInd || p2IsPakInd) && p1IsT1 && p2IsT1) {
    prio += 3000;
  } else if (p1IsPakInd || p2IsPakInd) {
    // Pakistan or India vs other nation (e.g. IND vs ZIM)
    prio += 2400;
  } else if (p1IsT1 && p2IsT1) {
    // Other Tier 1 bilateral (e.g. AUS vs ENG, SA vs AUS, ENG vs SL)
    prio += 2000;
  } else if (p1IsT1 || p2IsT1) {
    // Tier 1 vs Tier 2 Associate (e.g. NAM vs IRE)
    prio += 1500;
  } else {
    // Tier 2 Franchise / other ICC (IPL, PSL, BBL, CWC League 2)
    prio += 1000;
  }

  // International format priority: ODI (+300) > T20/T20I (+250) > Test (+200)
  prio += getFormatBonus(tName);

  // Time-window urgency bonus (matches happening in next 48h to 7 days get priority boost)
  if (isTopFranchiseLeague(fixture)) {
    prio += 300;
  }

  const startTimeMs = getFixtureStartTimeMs(fixture);
  if (startTimeMs) {
    const diffHours = (startTimeMs - Date.now()) / (3600 * 1000);
    if (diffHours >= 0 && diffHours <= 48) {
      prio += 500;
    } else if (diffHours > 48 && diffHours <= 168) {
      prio += 300;
    } else if (diffHours > 168 && diffHours <= 336) {
      prio += 100;
    }
  }

  return prio;
}

function isTopFranchiseLeague(fixture) {
  const tName = normalizeText(
    fixture?.tournament?.tournamentName || fixture?.league || fixture?.tournament || "",
  );
  if (!tName) return false;
  return /\b(big bash|bbl|wbbl|indian premier league|ipl|pakistan super league|psl|caribbean premier league|cpl|the hundred|sa20|ilt20|international league t20|major league cricket|mlc|womens premier league|wpl|bpl|bangladesh premier league|lpl|lanka premier league)\b/.test(tName);
}

function hasOddsMarket(fixture) {
  if (fixture?.hasOdds === true) return true;

  const oddsCandidate = fixture?.oddsData || fixture?.odds || fixture?.markets;
  if (!oddsCandidate) {
    const hasBasicOdds = [
      fixture?.backOddsA,
      fixture?.layOddsA,
      fixture?.backOddsB,
      fixture?.layOddsB,
    ].some((value) => value !== null && value !== undefined && value !== "");
    return hasBasicOdds;
  }

  const items = Array.isArray(oddsCandidate) ? oddsCandidate : [oddsCandidate];
  return items.some((item) => {
    if (!item || typeof item !== "object") return false;
    if (item.bookmakers || item.bookmaker || item.markets) return true;

    const nestedValues = Object.values(item);
    return nestedValues.some((value) => {
      if (!value || typeof value !== "object") return false;
      return Boolean(value.bookmaker || value.markets || value.odds || value.outcomes);
    });
  });
}

function getMatchScheduleWindow(now = new Date(), offsetMinutes, daysAhead) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now) || Date.now();
  const configuredOffset = Number(
    offsetMinutes !== undefined
      ? offsetMinutes
      : (process.env.APP_TIMEZONE_OFFSET_MINUTES ?? 300)
  );
  const tzOffsetMs = (Number.isFinite(configuredOffset) ? configuredOffset : 300) * 60 * 1000;

  const configuredDays = Number(
    daysAhead !== undefined
      ? daysAhead
      : (process.env.MATCH_SCHEDULE_DAYS_AHEAD ?? 1)
  );
  const lookaheadDays = Number.isFinite(configuredDays) && configuredDays >= 0 ? Math.floor(configuredDays) : 1;

  // Compute local calendar midnight in configured timezone (default PKT UTC+5)
  const localNow = new Date(nowMs + tzOffsetMs);
  const localMidnightUtcMs = Date.UTC(
    localNow.getUTCFullYear(),
    localNow.getUTCMonth(),
    localNow.getUTCDate(),
    0, 0, 0, 0
  ) - tzOffsetMs;

  // Strictly today (00:00:00.000) through tomorrow (23:59:59.999) when lookaheadDays=1
  const windowStartMs = localMidnightUtcMs;
  const windowEndMs = localMidnightUtcMs + (lookaheadDays + 1) * 24 * 60 * 60 * 1000 - 1;

  return {
    windowStartMs,
    windowEndMs,
    windowStartDate: new Date(windowStartMs),
    windowEndDate: new Date(windowEndMs),
  };
}

function shouldIncludeFixture(fixture, now = new Date()) {
  if (!fixture) return false;
  if (!isCricketFixture(fixture)) return false;
  if (!isTargetBPExchFixture(fixture)) return false;

  const isLive = Boolean(
    fixture?.hasActiveExchangeMarkets === true ||
    fixture?.hasSportmonksLiveScore === true ||
    fixture?.status?.live ||
      fixture?.status === "live" ||
      /live|in play|in-play/i.test(
        normalizeText(
          fixture?.status?.statusName || fixture?.status?.shortName || "",
        ),
      ),
  );

  // Exclude finished/completed/resulted matches from active catalog
  const isCompleted = !isLive && Boolean(
    fixture?.status === "completed" ||
      fixture?.status === "resulted" ||
      fixture?.isCompleted ||
      fixture?.winner ||
      /finished|completed|ended/i.test(
        normalizeText(
          fixture?.status?.statusName || fixture?.status?.shortName || "",
        ),
      ),
  );
  if (isCompleted) return false;

  const startTimeMs = getFixtureStartTimeMs(fixture);

  if (startTimeMs !== null) {
    // Strictly allow today + tomorrow scheduled matches (live matches remain visible)
    const { windowStartMs, windowEndMs } = getMatchScheduleWindow(now);
    const isWithinWindow =
      startTimeMs >= windowStartMs &&
      startTimeMs <= windowEndMs;
    if (!isWithinWindow && !isLive) return false;
  }

  return true;
}

function selectDisplayableFixtures(fixtures, options = {}) {
  const now = options.now || new Date();
  const limit = options.limit || 30;
  const requireOdds = options.requireOdds === true;

  const valid = [];
  for (const fixture of fixtures || []) {
    if (!shouldIncludeFixture(fixture, now)) continue;
    if (requireOdds && !hasOddsMarket(fixture)) continue;
    valid.push(fixture);
  }

  // Prioritize international matches first, then start time
  valid.sort((a, b) => {
    const prioA = getCricketPriority(a);
    const prioB = getCricketPriority(b);
    if (prioB !== prioA) return prioB - prioA;

    const timeA = getFixtureStartTimeMs(a) || 0;
    const timeB = getFixtureStartTimeMs(b) || 0;
    return timeA - timeB;
  });

  return valid.slice(0, limit);
}

module.exports = {
  shouldIncludeFixture,
  getMatchScheduleWindow,
  isTestMatchFormat,
  normalizeText,
  hasOddsMarket,
  selectDisplayableFixtures,
  getCricketPriority,
  getMatchFormat,
  getFormatBonus,
  isInternationalFixture,
  isTopFranchiseLeague,
  isPakistanOrIndia,
  isTargetBPExchFixture,
  isVirtualOrSimulated,
};
