const Match = require('../models/Match');
const {
  resolveBetfairFancyMeta,
  formatLiquidityVolume,
} = require('./oddspapiCricketCatalog');

// Dynamic / resilient loader for pricingEngine to support both CommonJS and ES Module environments (e.g. Vercel Lambda Node 18/20/22/24)
let pricingEngine = null;
try {
  pricingEngine = require('./pricing/pricingEngine.js');
  if (pricingEngine && pricingEngine.default) pricingEngine = { ...pricingEngine.default, ...pricingEngine };
} catch (e) {
  // If CommonJS require() of ESM is blocked by this Node runtime, load via async import()
  import('./pricing/pricingEngine.js').then(m => {
    pricingEngine = m.default ? { ...m.default, ...m } : m;
  }).catch(() => { });
}

async function getPricingEngine() {
  if (pricingEngine) return pricingEngine;
  try {
    const m = await import('./pricing/pricingEngine.js');
    pricingEngine = m.default ? { ...m.default, ...m } : m;
    return pricingEngine;
  } catch (err) {
    console.warn('[FancyMarketsService] Could not load pricingEngine dynamically:', err.message);
    return null;
  }
}

let suspensionEngine = null;
async function getSuspensionEngine() {
  if (suspensionEngine) return suspensionEngine;
  try {
    suspensionEngine = require('./suspension/suspensionEngine.js');
    if (suspensionEngine && suspensionEngine.default) suspensionEngine = { ...suspensionEngine.default, ...suspensionEngine };
    return suspensionEngine;
  } catch (e) {
    try {
      const m = await import('./suspension/suspensionEngine.js');
      suspensionEngine = m.default ? { ...m.default, ...m } : m;
      return suspensionEngine;
    } catch (err) {
      return null;
    }
  }
}

class FancyMarketsService {
  constructor() {
    this.io = null;
    this.matchCache = new Map();
    this.lastDbUpdateTime = new Map();
    this.lastSuspensionTime = new Map();
    this.computedOddsCache = new Map();
  }

  /**
   * Look up live Oddspapi quotes cached in oddsApiLiveService (if active) so score updates
   * and ensureMatchMarkets never lose real Betfair Exchange Fancy / Tied Match quotes.
   */
  _getCachedNormalizedOdds(match) {
    if (!match) return null;
    try {
      const oddsApiLiveService = require('./oddsApiLiveService');
      if (typeof oddsApiLiveService?.getCachedEventQuotesForMatch === 'function') {
        return oddsApiLiveService.getCachedEventQuotesForMatch(
          match.matchId,
          match.roanuzMatchKey,
          match.oddsApiEventId
        );
      }
    } catch (_) { }
    return null;
  }

  /**
   * Cached & throttled calibrated Monte Carlo odds computation (recomputes when score or Betfair anchor changes or >=5s)
   */
  getCalibratedOdds(match, options = {}) {
    if (!match || !pricingEngine || !pricingEngine.computeMatchOdds) return null;
    const matchId = String(match.matchId || match._id || 'match');
    const now = Date.now();
    const bfList = Array.isArray(options.betfairFancyMarkets)
      ? options.betfairFancyMarkets
      : (Array.isArray(match.betfairFancyMarkets) ? match.betfairFancyMarkets : []);
    const bfAnchorSig = bfList
      .filter(b => b && b.status !== 'SUSPENDED')
      .map(b => `${b.innings || 1}:${b.overN}:${b.backOdds?.[0]?.price || ''}:${b.layOdds?.[0]?.price || ''}`)
      .join('|');
    const scoreKey = `${match.status}_${match.score?.overs}_${match.score?.runs}_${match.score?.wickets}_${match.score?.battingTeam}_${bfAnchorSig}`;

    const cached = this.computedOddsCache.get(matchId);
    if (cached && cached.scoreKey === scoreKey && (now - cached.time < 30000)) {
      return cached.computed;
    }

    try {
      const computed = pricingEngine.computeMatchOdds(match, {
        betfairFancyMarkets: bfList
      });
      this.computedOddsCache.set(matchId, { scoreKey, time: now, computed });
      return computed;
    } catch (calcErr) {
      console.warn(`[FancyMarketsService] Pricing calc warning for ${matchId}:`, calcErr.message);
      return cached ? cached.computed : null;
    }
  }

  /**
   * Helper to derive short team codes (e.g. "South Africa Legends" -> "SA-L")
   */
  getShortTeamCode(teamName) {
    if (pricingEngine && typeof pricingEngine.getShortTeamCode === 'function') {
      return pricingEngine.getShortTeamCode(teamName);
    }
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
    return clean.slice(0, 4).toUpperCase();
  }

  /**
   * Helper to format volume numbers into readable strings (e.g. 150, 1.2K, 3.4M)
   */
  formatVolume(size) {
    if (size === undefined || size === null || isNaN(size)) return '100';
    const sz = Number(size);
    if (sz >= 1000000) return `${(sz / 1000000).toFixed(1)}M`;
    if (sz >= 1000) return `${(sz / 1000).toFixed(1)}K`;
    return Math.round(sz).toString();
  }

  /**
   * Format available back/lay depth arrays from OddsPapi meta quotes
   * (sorted best-first: Back descending, Lay ascending).
   */
  formatDepthSlots(available, sortSide = null) {
    if (!Array.isArray(available)) return [];
    const list = available.filter(slot => slot && Number(slot.price) > 0);
    if (sortSide === 'back') {
      list.sort((a, b) => Number(b.price) - Number(a.price));
    } else if (sortSide === 'lay') {
      list.sort((a, b) => Number(a.price) - Number(b.price));
    }
    return list.slice(0, 3).map(slot => ({
      price: Number(slot.price),
      volume: this.formatVolume(slot.size)
    }));
  }

  /**
   * Extract real-time Tied Match (Others) market directly from Oddspapi quotes
   * (target Betfair Exchange marketId 276 / 274 or 1X2 market 273)
   */
  extractTiedMatch(normalizedOdds) {
    if (!normalizedOdds || typeof normalizedOdds !== 'object') {
      return {
        name: 'TIED MATCH',
        maxBet: 500000,
        status: 'SUSPENDED',
        runners: [
          { name: 'Yes', backOdds: [{ price: 25.0, volume: '100' }], layOdds: [{ price: 30.0, volume: '100' }] },
          { name: 'No', backOdds: [{ price: 1.02, volume: '1.5M' }], layOdds: [{ price: 1.04, volume: '1.5M' }] }
        ]
      };
    }

    const bkEntries = Object.entries(normalizedOdds).filter(
      ([, outcomes]) => outcomes && typeof outcomes === 'object'
    );
    // Prioritize Betfair Exchange / exchange feeds over soft books
    bkEntries.sort(([a], [b]) => {
      const la = a.toLowerCase();
      const lb = b.toLowerCase();
      const exA = la.includes('betfair') || la.includes('ex') ? 1 : 0;
      const exB = lb.includes('betfair') || lb.includes('ex') ? 1 : 0;
      return exB - exA;
    });

    for (const [bkKey, outcomes] of bkEntries) {
      const quotes = Array.isArray(outcomes) ? outcomes : Object.values(outcomes);

      // 1. Dedicated Tied Match Market (MarketId 276 or 274)
      const tiedQuotes = quotes.filter(q => q && (Number(q.marketId) === 276 || Number(q.marketId) === 274 || String(q.marketType || q.marketName || '').toLowerCase().includes('tied')));
      if (tiedQuotes.length > 0) {
        const normName = (q) => String(q?.outcomeName || q?.name || '').trim().toLowerCase();
        const yesQuote = tiedQuotes.find(q => Number(q.outcomeId) === 276 || ['1', 'yes', 'tie'].includes(normName(q))) || tiedQuotes[0];
        const noQuote = tiedQuotes.find(q => Number(q.outcomeId) === 277 || ['2', 'no'].includes(normName(q)));

        let yesBack = yesQuote?.meta?.availableToBack?.length > 0
          ? this.formatDepthSlots(yesQuote.meta.availableToBack, 'back')
          : (Number(yesQuote?.price) > 0 ? [{ price: Number(yesQuote.price), volume: this.formatVolume(yesQuote.limit) }] : []);

        let yesLay = yesQuote?.meta?.availableToLay?.length > 0
          ? this.formatDepthSlots(yesQuote.meta.availableToLay, 'lay')
          : (yesBack.length > 0 ? [{ price: Number((yesBack[0].price * 1.05).toFixed(1)), volume: '100' }] : []);

        let noBack = noQuote?.meta?.availableToBack?.length > 0
          ? this.formatDepthSlots(noQuote.meta.availableToBack, 'back')
          : (Number(noQuote?.price) > 0 ? [{ price: Number(noQuote.price), volume: this.formatVolume(noQuote.limit) }] : []);

        let noLay = noQuote?.meta?.availableToLay?.length > 0
          ? this.formatDepthSlots(noQuote.meta.availableToLay, 'lay')
          : (noBack.length > 0 ? [{ price: Number(Math.max(1.01, noBack[0].price * 1.01).toFixed(2)), volume: '100' }] : []);

        // Fill complementary No runner from Yes exchange quotes if No depth was omitted
        if (noBack.length === 0 && yesLay.length > 0 && yesLay[0].price > 1.05) {
          const pNo = 1 / (1 - 1 / yesLay[0].price);
          noBack = [{ price: Number(Math.max(1.01, Math.min(1.05, pNo)).toFixed(2)), volume: '1.5M' }];
        }
        if (noLay.length === 0 && yesBack.length > 0 && yesBack[0].price > 1.05) {
          const pNoLay = 1 / (1 - 1 / yesBack[0].price);
          noLay = [{ price: Number(Math.max(1.02, Math.min(1.10, pNoLay)).toFixed(2)), volume: '1.5M' }];
        }

        const yesHasQuotes = yesQuote && yesQuote.active !== false && yesQuote.marketActive !== false &&
          (Number(yesQuote.price) > 0 || yesBack.length > 0 || yesLay.length > 0);
        const noHasQuotes = noQuote && noQuote.active !== false && noQuote.marketActive !== false &&
          (Number(noQuote.price) > 0 || noBack.length > 0 || noLay.length > 0);
        const isMarketOpen = Boolean(yesHasQuotes || noHasQuotes);

        return {
          name: 'TIED MATCH',
          maxBet: 500000,
          status: isMarketOpen ? 'OPEN' : 'SUSPENDED',
          runners: [
            {
              name: 'Yes',
              backOdds: yesBack,
              layOdds: yesLay
            },
            {
              name: 'No',
              backOdds: noBack,
              layOdds: noLay
            }
          ]
        };
      }

      // 2. Fallback to 1X2 Market (MarketId 273), where Outcome 274 is Tie ("X")
      const x2Quotes = quotes.filter(q => q && (Number(q.marketId) === 273 || q.marketType === '1x2'));
      const tieOutcome = x2Quotes.find(q => Number(q.outcomeId) === 274 || String(q.outcomeName || '').trim().toLowerCase() === 'x');
      if (tieOutcome && (Number(tieOutcome.price) > 0 || tieOutcome.meta?.availableToBack?.length > 0)) {
        const yesBack = tieOutcome.meta?.availableToBack?.length > 0
          ? this.formatDepthSlots(tieOutcome.meta.availableToBack, 'back')
          : [{ price: Number(tieOutcome.price), volume: this.formatVolume(tieOutcome.limit) }];

        const yesLay = tieOutcome.meta?.availableToLay?.length > 0
          ? this.formatDepthSlots(tieOutcome.meta.availableToLay, 'lay')
          : [];

        const isYesExtremeCeil = yesBack.length > 0 && Number(yesBack[0].price) >= 1000 && yesLay.length === 0;
        return {
          name: 'TIED MATCH',
          maxBet: 500000,
          status: tieOutcome.active !== false ? 'OPEN' : 'SUSPENDED',
          runners: [
            {
              name: 'Yes',
              backOdds: yesBack,
              layOdds: yesLay
            },
            {
              name: 'No',
              backOdds: isYesExtremeCeil ? [] : [{ price: 1.01, volume: '1.5M' }],
              layOdds: [{ price: 1.01, volume: '1.5M' }]
            }
          ]
        };
      }
    }

    return {
      name: 'TIED MATCH',
      maxBet: 500000,
      status: 'SUSPENDED',
      runners: [
        { name: 'Yes', backOdds: [], layOdds: [] },
        { name: 'No', backOdds: [], layOdds: [] }
      ]
    };
  }

  /**
   * Extract or assemble Even / Odd markets.
   * Uses real bookmaker quotes if present, otherwise uses calibrated Monte Carlo engine.
   */
  extractEvenOddMarkets(normalizedOdds, match, computed = null) {
    if (computed?.evenOddMarkets && computed.evenOddMarkets.length > 0) {
      return computed.evenOddMarkets;
    }

    let oddQuote = null;
    let evenQuote = null;

    if (normalizedOdds) {
      for (const [bk, outcomes] of Object.entries(normalizedOdds)) {
        if (!outcomes || typeof outcomes !== 'object') continue;
        const quotes = Array.isArray(outcomes) ? outcomes : Object.values(outcomes);
        const eoQuotes = quotes.filter(q => q && (q.marketId === 2724029 || String(q.marketType).includes('oddeven')));
        if (eoQuotes.length > 0) {
          oddQuote = eoQuotes.find(q => q.outcomeId === 2724029 || q.outcomeName === 'Odd') || eoQuotes[0];
          evenQuote = eoQuotes.find(q => q.outcomeId === 2724030 || q.outcomeName === 'Even') || eoQuotes[1];
          break;
        }
      }
    }

    if (oddQuote && oddQuote.price > 0 && oddQuote.active !== false) {
      const bPrice = Number(oddQuote.price);
      const lPrice = Number((bPrice + 0.04).toFixed(2));
      return [
        {
          name: '1st inn 15 Over Run Odd (Kalli)',
          backPrice: bPrice,
          backVol: this.formatVolume(oddQuote.limit || 100),
          layPrice: lPrice,
          layVol: this.formatVolume(oddQuote.limit || 100),
          status: 'OPEN',
          maxBet: 2000000
        },
        {
          name: '1st inn 20 Over Run Odd (Kalli)',
          backPrice: evenQuote?.price ? Number(evenQuote.price) : bPrice,
          backVol: '100',
          layPrice: evenQuote?.price ? Number((evenQuote.price + 0.04).toFixed(2)) : lPrice,
          layVol: '100',
          status: 'OPEN',
          maxBet: 2000000
        }
      ];
    }

    // Default calculated fallback
    try {
      const res = (pricingEngine && typeof pricingEngine.computeMatchOdds === 'function') ? pricingEngine.computeMatchOdds(match) : null;
      if (res?.evenOddMarkets?.length > 0) return res.evenOddMarkets;
    } catch (e) { }

    return [
      {
        name: '1st inn 15 Over Run Odd (Kalli)',
        backPrice: null,
        backVol: '100',
        layPrice: null,
        layVol: '100',
        status: 'SUSPENDED',
        maxBet: 2000000
      },
      {
        name: '1st inn 20 Over Run Odd (Kalli)',
        backPrice: null,
        backVol: '100',
        layPrice: null,
        layVol: '100',
        status: 'SUSPENDED',
        maxBet: 2000000
      }
    ];
  }

  /**
   * Extract or assemble Fancy 2 markets for live match.
   * Uses real bookmaker quotes if present, otherwise uses calibrated Monte Carlo engine.
   */
  extractFancyMarkets(normalizedOdds, match, computed = null) {
    if (computed?.fancyMarkets && computed.fancyMarkets.length > 0) {
      return computed.fancyMarkets;
    }

    const teamA = match.teamA || 'Team A';
    const teamB = match.teamB || 'Team B';
    const shortA = this.getShortTeamCode(teamA);
    const shortB = this.getShortTeamCode(teamB);

    const overQuotes = {};
    const wktQuotes = {};
    const overLineRe = /(\d+)[_\s-]?over/i;
    const wktRe = /(\d+)(?:st|nd|rd|th)?\s*wkt/i;

    if (normalizedOdds) {
      for (const [, outcomes] of Object.entries(normalizedOdds)) {
        if (!outcomes || typeof outcomes !== 'object') continue;
        const quotes = Array.isArray(outcomes) ? outcomes : Object.values(outcomes);
        for (const q of quotes) {
          if (!q || !q.marketType) continue;
          const mt = String(q.marketType);
          const name = String(q.name || q.marketType || '');
          const isActive = q.price > 0 && q.active !== false && q.status !== 'SUSPENDED';

          const overMatch = overLineRe.exec(mt) || overLineRe.exec(name);
          if (overMatch) {
            const n = String(parseInt(overMatch[1], 10));
            if (!overQuotes[n] && isActive) {
              overQuotes[n] = q;
            }
          }

          const wktMatch = wktRe.exec(mt) || wktRe.exec(name);
          if (wktMatch) {
            const n = String(parseInt(wktMatch[1], 10));
            if (!wktQuotes[n] && isActive) {
              wktQuotes[n] = q;
            }
          }
        }
      }
    }

    if (Object.keys(overQuotes).length > 0 || Object.keys(wktQuotes).length > 0) {
      const makeOverRow = (label, overN) => {
        const q = overQuotes[String(overN)];
        return {
          name: label,
          overN,
          backPrice: q ? Number(q.handicap || q.price) : null,
          backVol: q ? this.formatVolume(q.limit) : '100',
          layPrice: q ? Number((q.handicap || q.price) - 1) : null,
          layVol: q ? this.formatVolume(q.limit) : '100',
          status: q ? 'OPEN' : 'SUSPENDED',
          maxBet: 2000000
        };
      };

      const makeWktRow = (label, wktN) => {
        const q = wktQuotes[String(wktN)];
        return {
          name: label,
          wicketN: wktN,
          backPrice: q ? Number(q.handicap || q.price) : null,
          backVol: q ? this.formatVolume(q.limit) : '100',
          layPrice: q ? Number((q.handicap || q.price) - 1) : null,
          layVol: q ? this.formatVolume(q.limit) : '100',
          status: q ? 'OPEN' : 'SUSPENDED',
          maxBet: 2000000
        };
      };

      return [
        makeOverRow(`6 Over Run ${shortA}`, 6),
        makeOverRow(`7 Over Run ${shortA}`, 7),
        makeOverRow(`8 Over Run ${shortA}`, 8),
        makeOverRow(`10 Over Run ${shortA}`, 10),
        makeOverRow(`15 Over Run ${shortA}`, 15),
        {
          name: `11 Over Run Only ${shortA}`,
          backPrice: null,
          backVol: '100',
          layPrice: null,
          layVol: '100',
          status: 'SUSPENDED',
          maxBet: 2000000
        },
        makeOverRow(`20 Over Run ${shortA}`, 20),
        makeWktRow(`Fall of 1st Wkt ${shortA}`, 1),
        makeWktRow(`Fall of 2nd Wkt ${shortA}`, 2),
        makeWktRow(`Fall of 3rd Wkt ${shortA}`, 3),
        makeOverRow(`10 Over Run ${shortB}`, 10),
        makeWktRow(`Fall of 1st Wkt ${shortB}`, 1)
      ];
    }

    // Default calculated fallback
    try {
      const res = (pricingEngine && typeof pricingEngine.computeMatchOdds === 'function') ? pricingEngine.computeMatchOdds(match) : null;
      if (res?.fancyMarkets?.length > 0) return res.fancyMarkets;
    } catch (e) { }

    return [
      { name: `6 Over Run ${shortA}`, backPrice: null, layPrice: null, status: 'SUSPENDED' },
      { name: `10 Over Run ${shortA}`, backPrice: null, layPrice: null, status: 'SUSPENDED' },
      { name: `15 Over Run ${shortA}`, backPrice: null, layPrice: null, status: 'SUSPENDED' },
      { name: `20 Over Run ${shortA}`, backPrice: null, layPrice: null, status: 'SUSPENDED' }
    ];
  }

  /**
   * Normalize Figure markets to universal 8.85 rate and OPEN status (never suspended).
   */
  normalizeAlwaysOpenFigureMarkets(figureMarkets = []) {
    return (Array.isArray(figureMarkets) ? figureMarkets : []).map((fig) => ({
      ...fig,
      maxBet: fig?.maxBet || 100000,
      status: 'OPEN',
      reasons: [],
      topReason: null,
      digits: Array.from({ length: 10 }, (_, i) => ({
        digit: i,
        odds: 8.85,
        status: 'OPEN',
      })),
    }));
  }

  /**
   * Extract or assemble Figure (0-9 Digits) markets for live match.
   */
  extractFigureMarkets(normalizedOdds, match, computed = null) {
    if (computed?.figureMarkets && computed.figureMarkets.length > 0) {
      return this.normalizeAlwaysOpenFigureMarkets(computed.figureMarkets);
    }

    try {
      const res = (pricingEngine && typeof pricingEngine.computeMatchOdds === 'function') ? pricingEngine.computeMatchOdds(match) : null;
      if (res?.figureMarkets?.length > 0) return this.normalizeAlwaysOpenFigureMarkets(res.figureMarkets);
    } catch (e) { }

    const teamA = match.teamA || 'Team A';
    const digits = Array.from({ length: 10 }, (_, i) => ({
      digit: i,
      odds: 8.85,
      status: 'OPEN'
    }));

    return [
      {
        name: `${teamA.toUpperCase()} 15 OVER TOTAL LAST FIGURE`,
        maxBet: 100000,
        status: 'OPEN',
        digits
      }
    ];
  }

  /**
   * Build a clean BPExch-aligned 3-level Betfair Fancy ladder:
   *   - backOdds stored ascending  [bestBack, bestBack+1, bestBack+2] -> UI renders [82, 81, 80]
   *   - layOdds  stored descending [bestLay,  bestLay-1,  bestLay-2]  -> UI renders [79, 78, 77]
   *   - Exact 1-run spread when center line is derived (bestLay = bestBack - 1).
   * Preserves real liquidity volumes verbatim; derived outer rungs keep empty volume ('').
   */
  _buildBetfairLineLadder(rawBack = [], rawLay = [], { minFloor = 1 } = {}) {
    const cleanBack = (Array.isArray(rawBack) ? rawBack : [])
      .filter((b) => b && Number.isFinite(Number(b.price)) && Number(b.price) >= minFloor)
      .map((b) => ({ price: Math.round(Number(b.price)), volume: b.volume ? String(b.volume) : '' }))
      .sort((a, b) => a.price - b.price);

    const cleanLay = (Array.isArray(rawLay) ? rawLay : [])
      .filter((l) => l && Number.isFinite(Number(l.price)) && Number(l.price) >= minFloor)
      .map((l) => ({ price: Math.round(Number(l.price)), volume: l.volume ? String(l.volume) : '' }))
      .sort((a, b) => b.price - a.price);

    // Deduplicate identical integer rungs, keeping the first (most informative) entry
    const dedupe = (list) => {
      const seen = new Set();
      return list.filter((item) => {
        if (seen.has(item.price)) return false;
        seen.add(item.price);
        return true;
      });
    };

    let backOdds = dedupe(cleanBack).slice(0, 3);
    let layOdds = dedupe(cleanLay).slice(0, 3);

    // Ensure valid BPExch 1-run spread: bestBack >= bestLay + 1 (never 80/80 or crossed)
    if (backOdds.length > 0 && layOdds.length > 0 && backOdds[0].price <= layOdds[0].price) {
      const base = Math.max(backOdds[0].price, layOdds[0].price);
      layOdds = layOdds.map((l, idx) => ({
        price: Math.max(minFloor, (base - 1) - idx),
        volume: l.volume,
      }));
      backOdds = backOdds.map((b, idx) => ({
        price: base + idx,
        volume: b.volume,
      }));
    } else if (backOdds.length > 0 && layOdds.length === 0) {
      const bestLay = Math.max(minFloor, backOdds[0].price - 1);
      layOdds = [{ price: bestLay, volume: '' }];
    } else if (layOdds.length > 0 && backOdds.length === 0) {
      const bestBack = layOdds[0].price + 1;
      backOdds = [{ price: bestBack, volume: '' }];
    }

    // Pad missing outer rungs to exact 3-level BPExch visual ladder without fabricating sizes
    if (backOdds.length > 0 && backOdds.length < 3) {
      const existing = new Set(backOdds.map((b) => b.price));
      let nextPx = backOdds[backOdds.length - 1].price + 1;
      while (backOdds.length < 3) {
        if (!existing.has(nextPx)) {
          backOdds.push({ price: nextPx, volume: '' });
          existing.add(nextPx);
        }
        nextPx += 1;
      }
      backOdds.sort((a, b) => a.price - b.price);
    }

    if (layOdds.length > 0 && layOdds.length < 3) {
      const existing = new Set(layOdds.map((l) => l.price));
      let nextPx = layOdds[layOdds.length - 1].price - 1;
      while (layOdds.length < 3 && nextPx >= minFloor) {
        if (!existing.has(nextPx)) {
          layOdds.push({ price: nextPx, volume: '' });
          existing.add(nextPx);
        }
        nextPx -= 1;
      }
      layOdds.sort((a, b) => b.price - a.price);
    }

    return {
      backOdds: backOdds.slice(0, 3),
      layOdds: layOdds.slice(0, 3),
    };
  }

  /**
   * Build calibrated BPExch-style Betfair Fancy line markets (e.g. "1st Innings 10 Overs Line",
   * "1st Innings 20 Overs Line") when real OddsPapi `betfair-ex` line quotes are unavailable.
   * Uses the live Monte Carlo `pricingEngine` means with exact 1-run spread, 3-level ladder,
   * and zero fabricated liquidity sizes (`volume: ''`).
   */
  buildCalibratedBetfairFancyMarkets(match, computed, { isLive = true, isBallChaloo = false } = {}) {
    if (!match || !computed || !computed.statsByMarket) return [];

    const { isTestMatchFormat } = require('./fixtureFilter');
    if (isTestMatchFormat(match)) return [];

    const score = match.score || {};
    const statusLower = String(score.statusText || match.statusText || '').toLowerCase();
    const isBreakPaused = Boolean(
      score.isInningsBreak ||
      match.isInningsBreak ||
      statusLower.includes('innings break') ||
      statusLower.includes('stump') ||
      statusLower.includes('lunch') ||
      statusLower.includes('tea') ||
      statusLower.includes('rain')
    );

    const rawFmt = String(match.format || score.format || '').toUpperCase();
    const isT10 = rawFmt === 'T10' || /\b(t10|ten10|ecs|ecl)\b/i.test(String(match.league || ''));
    const isOdi = rawFmt === 'ODI' || /\b(odi|one day|one-day|list a)\b/i.test(String(match.league || ''));
    const maxOvers = isOdi ? 50 : (isT10 ? 10 : 20);

    const oversNum = parseFloat(String(score.overs || '0')) || 0;
    const curOverWhole = Math.floor(oversNum);
    const curBallsInOver = Math.round((oversNum % 1) * 10);
    const legalBalls = curOverWhole * 6 + Math.min(6, curBallsInOver);
    const inningsNum = Number(score.innings || 1) >= 2 ? 2 : 1;
    const ord = inningsNum === 2 ? '2nd' : '1st';

    const curRunsStr = inningsNum === 2 && score.battingTeam === 'teamB'
      ? score.teamB_runs
      : (inningsNum === 2 && score.battingTeam === 'teamA' ? score.teamA_runs : (score.battingTeam === 'teamB' ? score.teamB_runs : score.teamA_runs));
    const curRuns = parseInt(String(curRunsStr || '0').split('/')[0], 10) || 0;

    // Select BPExch-style active milestone line overs for the current phase:
    // T20: 0-5.5 -> 6 & 20 | 6-9.5 -> 10 & 20 | 10-14.5 -> 15 & 20 | 15-19.5 -> 20
    const candidates = isOdi
      ? [10, 20, 30, 40, 50]
      : (isT10 ? [6, 10] : [6, 10, 15, 20]);
    const activeOvers = [];
    for (const ov of candidates) {
      if (ov <= maxOvers && ov * 6 > legalBalls) {
        activeOvers.push(ov);
      }
    }
    // Keep the next upcoming milestone over + full innings line (exact BPExch pair: e.g. 10 & 20 Overs Line)
    const selectedOvers = [];
    if (activeOvers.length > 0) {
      selectedOvers.push(activeOvers[0]);
      if (activeOvers[activeOvers.length - 1] !== activeOvers[0]) {
        selectedOvers.push(activeOvers[activeOvers.length - 1]);
      }
    }

    const statsEntries = Array.from(computed.statsByMarket.entries());
    const results = [];

    for (const ovN of selectedOvers) {
      // Match the corresponding Fancy 2 over distribution from pricingEngine (skip "Run Only" markets)
      let mean = null;
      const re = new RegExp(`^${ovN}\\s+Over\\s+Run\\s+(?!Only)`, 'i');
      for (const [mName, info] of statsEntries) {
        if (re.test(String(mName || '').trim()) && Number.isFinite(Number(info?.stats?.mean))) {
          mean = Number(info.stats.mean);
          break;
        }
      }
      if (!Number.isFinite(mean) || mean < Math.max(4, curRuns)) continue;

      // BPExch line convention: Back = ceil(mean) / round(mean + 0.15), Lay = Back - 1
      const bestBack = Math.max(curRuns + 1, Math.round(mean + 0.15));
      const bestLay = Math.max(curRuns, bestBack - 1);
      const { backOdds, layOdds } = this._buildBetfairLineLadder(
        [{ price: bestBack, volume: '' }],
        [{ price: bestLay, volume: '' }],
        { minFloor: Math.max(1, curRuns) }
      );

      results.push({
        marketId: `cal_line_${inningsNum}_${ovN}`,
        name: `${ord} Innings ${ovN === 1 ? '1 Over' : `${ovN} Overs`} Line`,
        innings: inningsNum,
        overN: ovN,
        line: bestBack - 0.5,
        backOdds,
        layOdds,
        status: (isLive && !isBreakPaused && !isBallChaloo) ? 'OPEN' : 'SUSPENDED',
        maxBet: 2000000,
        sourceBookmaker: 'calibrated-line',
      });
    }

    return results;
  }

  /**
   * Extract REAL Betfair Fancy (Over Line / Innings Runs Line) markets from Oddspapi quotes
   * ONLY when available in live/market feeds (prefers `betfair-ex`).
   * Formats exact BPExch 1-run spread and 3-level ladders without fabricating sizes.
   */
  extractBetfairFancyMarkets(normalizedOdds, match = {}) {
    if (!normalizedOdds || typeof normalizedOdds !== 'object') return [];

    const bkEntries = Object.entries(normalizedOdds).filter(
      ([, v]) => v && (Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0)
    );
    if (bkEntries.length === 0) return [];

    // Prefer Betfair Exchange first, fallback to other available Oddspapi feeds
    bkEntries.sort(([a], [b]) => {
      const la = a.toLowerCase();
      const lb = b.toLowerCase();
      const exA = la.includes('betfair') || la.includes('ex') ? 1 : 0;
      const exB = lb.includes('betfair') || lb.includes('ex') ? 1 : 0;
      return exB - exA;
    });

    const groupedByKey = new Map();
    let chosenBookie = 'betfair-ex';

    for (const [bkKey, rawOutcomes] of bkEntries) {
      const quotes = Array.isArray(rawOutcomes)
        ? rawOutcomes
        : Object.values(rawOutcomes);

      let foundInBookie = false;
      for (const q of quotes) {
        if (!q || typeof q !== 'object') continue;
        const meta = resolveBetfairFancyMeta(q, match);
        if (!meta) continue;

        foundInBookie = true;
        if (!groupedByKey.has(meta.key)) {
          groupedByKey.set(meta.key, { meta, quotes: [], bookie: bkKey });
        }
        groupedByKey.get(meta.key).quotes.push(q);
      }

      if (foundInBookie) {
        chosenBookie = bkKey;
        break;
      }
    }

    if (groupedByKey.size === 0) return [];

    const parseNumericLine = (q) => {
      const direct = q?.handicap ?? q?.line;
      if (direct !== undefined && direct !== null && direct !== '' && !isNaN(Number(direct)) && Number(direct) > 0) {
        return Number(direct);
      }
      const txt = `${q?.outcomeName || ''} ${q?.name || ''} ${q?.label || ''}`;
      const m = txt.match(/\b(?:over|under|yes|no)\s+(\d+(?:\.\d+)?)/i);
      if (m) return Number(m[1]);
      return null;
    };

    const results = [];
    for (const { meta, quotes, bookie } of groupedByKey.values()) {
      const activeQuotes = quotes.filter(
        (q) => q && q.active !== false && q.marketActive !== false
      );
      const sourceQuotes = activeQuotes.length > 0 ? activeQuotes : quotes;
      const hasAnyActive = activeQuotes.length > 0;

      // Case A: Quotes carry explicit handicap / line numbers (Oddspapi Over/Under totals pairs)
      const withHandicap = sourceQuotes
        .map((q) => ({ q, h: parseNumericLine(q) }))
        .filter((x) => x.h !== null && x.h >= 4);

      let backOdds = [];
      let layOdds = [];
      let centerLine = null;

      if (withHandicap.length > 0) {
        // Group Over / Under quotes by numeric handicap
        const byLine = new Map();
        for (const { q, h } of withHandicap) {
          if (!byLine.has(h)) byLine.set(h, { over: null, under: null, all: [] });
          const entry = byLine.get(h);
          entry.all.push(q);
          const on = String(q.outcomeName || q.name || '').trim().toLowerCase();
          const oIdNum = Number(q.outcomeId);
          const mIdNum = Number(q.marketId);
          const isOver = on.includes('over') || on.includes('yes') || (Number.isFinite(oIdNum) && Number.isFinite(mIdNum) && oIdNum === mIdNum);
          const isUnder = on.includes('under') || on.includes('no') || (Number.isFinite(oIdNum) && Number.isFinite(mIdNum) && oIdNum === mIdNum + 1);
          if (isOver) entry.over = q;
          else if (isUnder) entry.under = q;
        }

        const lines = Array.from(byLine.keys()).sort((a, b) => a - b);
        // Find most balanced center line (price closest to 1.90..2.00)
        let bestIdx = Math.floor(lines.length / 2);
        let bestScore = Infinity;
        for (let i = 0; i < lines.length; i++) {
          const pair = byLine.get(lines[i]);
          const pOver = Number(pair.over?.price || pair.all[0]?.price || 2);
          const pUnder = Number(pair.under?.price || pOver);
          const score = Math.abs(pOver - pUnder) + Math.abs(pOver - 1.95);
          if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }

        const centerH = lines[bestIdx];
        centerLine = centerH;

        const getQuoteVol = (q) => {
          if (!q) return '';
          const sz = q.meta?.availableToBack?.[0]?.size ?? q.meta?.availableToLay?.[0]?.size ?? q.limit;
          return formatLiquidityVolume(sz, '');
        };

        // Map handicap to exact BPExch 1-run spread (e.g. 79.5 -> Back 80, Lay 79; 177.5 -> Back 178, Lay 177)
        const bestBackRun = Number.isInteger(centerH) ? centerH + 1 : Math.ceil(centerH);
        const bestLayRun = Number.isInteger(centerH) ? centerH : Math.floor(centerH);

        const rawBackList = lines.slice(bestIdx, bestIdx + 3).map((h, i) => {
          const pair = byLine.get(h);
          const q = pair.over || pair.all[0];
          const runLine = i === 0 ? bestBackRun : (Number.isInteger(h) ? h + 1 : Math.ceil(h));
          return { price: runLine, volume: getQuoteVol(q) };
        });

        const rawLayList = lines
          .slice(Math.max(0, bestIdx - 2), bestIdx + 1)
          .reverse()
          .map((h, i) => {
            const pair = byLine.get(h);
            const q = pair.under || pair.all[0];
            const runLine = i === 0 ? bestLayRun : (Number.isInteger(h) ? h : Math.floor(h));
            return { price: runLine, volume: getQuoteVol(q) };
          });

        const built = this._buildBetfairLineLadder(rawBackList, rawLayList, { minFloor: 1 });
        backOdds = built.backOdds;
        layOdds = built.layOdds;
      } else {
        // Case B: Direct Betfair Exchange LINE quote with `meta.availableToBack` / `meta.availableToLay`
        const primary = sourceQuotes[0];
        const rawBack = (Array.isArray(primary?.meta?.availableToBack) ? [...primary.meta.availableToBack] : [])
          .filter((b) => b && Number(b.price) >= 4) // ignore decimal odds like 1.95
          .map((b) => ({ price: Number(b.price), volume: formatLiquidityVolume(b.size, '') }));

        const rawLay = (Array.isArray(primary?.meta?.availableToLay) ? [...primary.meta.availableToLay] : [])
          .filter((l) => l && Number(l.price) >= 4)
          .map((l) => ({ price: Number(l.price), volume: formatLiquidityVolume(l.size, '') }));

        if (rawBack.length === 0 && Number(primary?.line) >= 4) {
          rawBack.push({ price: Number(primary.line), volume: formatLiquidityVolume(primary.limit, '') });
        } else if (rawBack.length === 0 && Number(primary?.price) >= 4) {
          rawBack.push({ price: Number(primary.price), volume: formatLiquidityVolume(primary.limit, '') });
        }

        const built = this._buildBetfairLineLadder(rawBack, rawLay, { minFloor: 1 });
        backOdds = built.backOdds;
        layOdds = built.layOdds;
        centerLine = backOdds[0]?.price !== undefined && layOdds[0]?.price !== undefined
          ? (backOdds[0].price + layOdds[0].price) / 2
          : (backOdds[0]?.price ?? layOdds[0]?.price ?? null);
      }

      if (backOdds.length > 0 || layOdds.length > 0) {
        results.push({
          marketId: String(sourceQuotes[0]?.bookmakerMarketId || sourceQuotes[0]?.marketId || meta.key),
          name: meta.name,
          innings: meta.innings,
          overN: meta.overN,
          line: centerLine,
          backOdds,
          layOdds,
          status: hasAnyActive ? 'OPEN' : 'SUSPENDED',
          maxBet: 2000000,
          sourceBookmaker: bookie || chosenBookie,
        });
      }
    }

    results.sort((a, b) => {
      if ((a.innings || 0) !== (b.innings || 0)) return (a.innings || 0) - (b.innings || 0);
      if ((a.overN || 999) !== (b.overN || 999)) return (a.overN || 999) - (b.overN || 999);
      return a.name.localeCompare(b.name);
    });

    return results;
  }

  /**
   * Merge real OddsPapi `betfair-ex` Betfair Fancy markets with any missing active
   * BPExch milestone lines (e.g. add calibrated "1st Innings 15 Overs Line" if real feed
   * only returned "1st Innings 20 Overs Line"). Real quotes ALWAYS take priority.
   */
  _mergeBetfairFancyWithMissingMilestones(realList = [], calibratedList = [], maxOvers = 20) {
    const cleanReal = Array.isArray(realList) ? realList.filter(Boolean) : [];
    const cleanCal = Array.isArray(calibratedList) ? calibratedList.filter(Boolean) : [];
    if (cleanReal.length === 0) return cleanCal;
    if (cleanCal.length === 0) return cleanReal;

    const normOver = (b) => {
      const ov = Number(b?.overN);
      return (!Number.isFinite(ov) || ov === 0) ? maxOvers : ov;
    };

    const existingOverSet = new Set(
      cleanReal.map((b) => `${b.innings || 1}:${normOver(b)}`)
    );

    const merged = [...cleanReal];
    for (const cal of cleanCal) {
      const overKey = `${cal.innings || 1}:${normOver(cal)}`;
      if (!existingOverSet.has(overKey)) {
        merged.push(cal);
      }
    }

    merged.sort((a, b) => {
      if ((a.innings || 0) !== (b.innings || 0)) return (a.innings || 0) - (b.innings || 0);
      if ((a.overN || 999) !== (b.overN || 999)) return (a.overN || 999) - (b.overN || 999);
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
    return merged;
  }

  /**
   * Ensure a single match document has all required markets (Match Odds, Bookmaker, Toss, Scorecard, Figure, Fancy, Even-Odd).
   * For live matches, live calibrated quotes are calculated.
   */
  async ensureMatchMarkets(match, io = null) {
    if (!match) return match;

    // Merge authoritative in-memory / Redis live score from Roanuz
    try {
      const scoreProviderManager = require('./scoreProviderManager');
      const hotScore = await scoreProviderManager.getLiveScoreForMatch(match);
      if (hotScore) {
        match.score = {
          ...(match.score || {}),
          ...hotScore,
          lastUpdated: hotScore.lastUpdated || new Date()
        };
        if (hotScore.format && !match.format) match.format = hotScore.format;
      }
    } catch (e) { }

    // Resolve cached Oddspapi quotes if available so Betfair Fancy / Tied Match stay fresh
    const cachedOdds = this._getCachedNormalizedOdds(match);
    const extractedBf = cachedOdds ? this.extractBetfairFancyMarkets(cachedOdds, match) : [];
    const existingRealBf = Array.isArray(match.betfairFancyMarkets)
      ? match.betfairFancyMarkets.filter((b) => b && b.sourceBookmaker !== 'calibrated-line')
      : [];
    const activeBfFancy = extractedBf.length > 0 ? extractedBf : existingRealBf;

    // Compute calibrated Monte Carlo odds anchored to live Betfair Fancy lines when available
    await getPricingEngine();
    const computed = this.getCalibratedOdds(match, { betfairFancyMarkets: activeBfFancy });

    let hasChanges = false;

    const calibratedBf = this.buildCalibratedBetfairFancyMarkets(match, computed, {
      isLive: match.status === 'live' || match.inplay === true,
      isBallChaloo: Boolean(match.ballChaloo),
    });
    const nextBfFancy = this._mergeBetfairFancyWithMissingMilestones(activeBfFancy, calibratedBf);
    if (nextBfFancy.length > 0 && JSON.stringify(nextBfFancy) !== JSON.stringify(match.betfairFancyMarkets)) {
      match.betfairFancyMarkets = nextBfFancy;
      hasChanges = true;
    }

    // 1. Fancy Markets
    if (computed?.fancyMarkets?.length > 0) {
      match.fancyMarkets = computed.fancyMarkets;
      hasChanges = true;
    } else if (!match.fancyMarkets || match.fancyMarkets.length === 0) {
      match.fancyMarkets = this.extractFancyMarkets(cachedOdds, match, computed);
      hasChanges = true;
    }

    // 2. Figure Markets (0-9 Digits) — universal rate 8.85, never suspended
    if (computed?.figureMarkets?.length > 0) {
      match.figureMarkets = this.normalizeAlwaysOpenFigureMarkets(computed.figureMarkets);
      hasChanges = true;
    } else if (!match.figureMarkets || match.figureMarkets.length === 0) {
      match.figureMarkets = this.extractFigureMarkets(cachedOdds, match, computed);
      hasChanges = true;
    } else {
      const normalizedFigs = this.normalizeAlwaysOpenFigureMarkets(match.figureMarkets);
      if (JSON.stringify(normalizedFigs) !== JSON.stringify(match.figureMarkets)) {
        match.figureMarkets = normalizedFigs;
        hasChanges = true;
      }
    }

    // 3. Even/Odd Markets
    if (computed?.evenOddMarkets?.length > 0) {
      match.evenOddMarkets = computed.evenOddMarkets;
      hasChanges = true;
    } else if (!match.evenOddMarkets || match.evenOddMarkets.length === 0) {
      match.evenOddMarkets = this.extractEvenOddMarkets(cachedOdds, match, computed);
      hasChanges = true;
    }

    // 4. Tied Match (Others) — ONLY for T10 / T20 / ODI (Test matches use The Draw)
    const { isTestMatchFormat } = require('./fixtureFilter');
    const isTestFmt = isTestMatchFormat(match);
    if (isTestFmt) {
      if (match.tiedMatchMarket) {
        match.tiedMatchMarket = null;
        hasChanges = true;
      }
    } else if (cachedOdds) {
      const freshTied = this.extractTiedMatch(cachedOdds);
      if (freshTied.status === 'OPEN' || !match.tiedMatchMarket) {
        match.tiedMatchMarket = freshTied;
        hasChanges = true;
      }
    } else if (!match.tiedMatchMarket) {
      match.tiedMatchMarket = this.extractTiedMatch(null);
      hasChanges = true;
    }

    // 5. Default Match Odds & Bookmaker odds if missing on a live match, and ensure proper status
    const rawStatusLower = String(match.score?.statusText || match.statusText || '').toLowerCase();
    const isStumpsBreak = Boolean(
      rawStatusLower.includes('stump') ||
      rawStatusLower.includes('lunch') ||
      rawStatusLower.includes('tea') ||
      rawStatusLower.includes('rain') ||
      rawStatusLower.includes('bad light')
    );

    if (
      match.status === 'live' &&
      (!match.backOddsA || !match.backOddsB || (isTestFmt && !match.backOddsDraw))
    ) {
      try {
        const oddsApiLiveService = require('./oddsApiLiveService');
        const synced = await oddsApiLiveService.syncSyntheticOddsForMatch(match, io);
        if (synced && synced.teamABack > 1 && synced.teamBBack > 1) {
          match.backOddsA = synced.teamABack;
          match.layOddsA = synced.teamALay;
          match.backOddsB = synced.teamBBack;
          match.layOddsB = synced.teamBLay;
          match.depthBackA = synced.depthBackA;
          match.depthLayA = synced.depthLayA;
          match.depthBackB = synced.depthBackB;
          match.depthLayB = synced.depthLayB;
          match.backOddsDraw = synced.backOddsDraw;
          match.layOddsDraw = synced.layOddsDraw;
          match.matchOddsDepth = synced.matchOddsDepth;
          match.bookmakerBackA = synced.bookmakerBackA;
          match.bookmakerLayA = synced.bookmakerLayA;
          match.bookmakerBackB = synced.bookmakerBackB;
          match.bookmakerLayB = synced.bookmakerLayB;
          match.bookmakerBackDraw = synced.bookmakerBackDraw;
          match.bookmakerLayDraw = synced.bookmakerLayDraw;
          match.bookmakerMarketStatus = isStumpsBreak ? 'SUSPENDED' : 'OPEN';
          match.marketStatus = 'OPEN';
          hasChanges = true;
        }
      } catch (e) { }
    }

    if (isStumpsBreak || match.ballChaloo) {
      if (match.bookmakerMarketStatus !== 'SUSPENDED') {
        match.bookmakerMarketStatus = 'SUSPENDED';
        hasChanges = true;
      }
    } else if (
      !match.bookmakerBackA &&
      !match.bookmakerLayA &&
      !match.bookmakerBackB &&
      !match.bookmakerLayB &&
      (match.backOddsA || match.layOddsA || match.backOddsB || match.layOddsB) &&
      match.bookmakerMarketStatus !== 'SUSPENDED'
    ) {
      const { computeBookmakerOdds } = require('./oddsApiLiveService');
      const bm = computeBookmakerOdds({
        teamABack: match.backOddsA,
        teamALay: match.layOddsA,
        teamBBack: match.backOddsB,
        teamBLay: match.layOddsB,
        drawBack: match.backOddsDraw,
        drawLay: match.layOddsDraw,
        isTestMatch: Boolean(match.isTestMatch || isTestFmt),
      });
      if (bm.bmStatus === 'OPEN') {
        match.bookmakerBackA = bm.bmBackA ?? null;
        match.bookmakerLayA = bm.bmLayA ?? null;
        match.bookmakerBackB = bm.bmBackB ?? null;
        match.bookmakerLayB = bm.bmLayB ?? null;
        if ((match.isTestMatch || isTestFmt) && (match.backOddsDraw || match.layOddsDraw)) {
          match.bookmakerBackDraw = bm.bmBackDraw ?? null;
          match.bookmakerLayDraw = bm.bmLayDraw ?? null;
        }
        match.bookmakerMarketStatus = 'OPEN';
      } else {
        match.bookmakerBackA = null;
        match.bookmakerLayA = null;
        match.bookmakerBackB = null;
        match.bookmakerLayB = null;
        match.bookmakerBackDraw = null;
        match.bookmakerLayDraw = null;
        match.bookmakerMarketStatus = 'SUSPENDED';
      }
      hasChanges = true;
    }

    if (
      (match.bookmakerBackA || match.bookmakerLayA || match.bookmakerBackB || match.bookmakerLayB || match.backOddsA || match.layOddsA) &&
      match.status !== 'completed' &&
      match.status !== 'resulted'
    ) {
      if (isStumpsBreak || match.ballChaloo) {
        if (match.bookmakerMarketStatus !== 'SUSPENDED') {
          match.bookmakerMarketStatus = 'SUSPENDED';
          hasChanges = true;
        }
      } else if (match.bookmakerBackA && match.bookmakerLayA && match.bookmakerBackB && match.bookmakerLayB) {
        const minBmFav = Math.min(Number(match.bookmakerBackA) || 9999, Number(match.bookmakerBackB) || 9999);
        const bmValid =
          Number(match.bookmakerBackA) < Number(match.bookmakerLayA) &&
          Number(match.bookmakerBackB) < Number(match.bookmakerLayB) &&
          minBmFav > 1.05;
        if (bmValid && match.bookmakerMarketStatus !== 'OPEN') {
          match.bookmakerMarketStatus = 'OPEN';
          hasChanges = true;
        } else if (!bmValid && match.bookmakerMarketStatus !== 'SUSPENDED') {
          match.bookmakerMarketStatus = 'SUSPENDED';
          hasChanges = true;
        }
        if (match.marketStatus === 'SUSPENDED' && match.backOddsA && match.layOddsA && Number(match.backOddsA) < Number(match.layOddsA)) {
          match.marketStatus = 'OPEN';
          hasChanges = true;
        }
      }
    }

    // 6. Toss odds handling
    const now = new Date();
    const isStartedOrLive = match.status === 'live' || match.status === 'completed' || match.status === 'resulted' || (match.startTime && now >= new Date(match.startTime));

    if (isStartedOrLive) {
      if (match.tossMarketStatus !== 'CLOSED' || match.tossBackA !== null) {
        match.tossMarketStatus = 'CLOSED';
        match.tossBackA = null;
        match.tossLayA = null;
        match.tossBackB = null;
        match.tossLayB = null;
        match.tossDepthBackA = '0';
        match.tossDepthLayA = '0';
        match.tossDepthBackB = '0';
        match.tossDepthLayB = '0';
        hasChanges = true;
      }
    } else if (!match.tossWinner) {
      if (match.tossBackA !== 1.98 || match.tossLayA !== 2.02 || match.tossBackB !== 1.98 || match.tossLayB !== 2.02 || match.tossMarketStatus !== 'OPEN') {
        match.tossBackA = 1.98;
        match.tossLayA = 2.02;
        match.tossBackB = 1.98;
        match.tossLayB = 2.02;
        match.tossDepthBackA = "100";
        match.tossDepthLayA = "100";
        match.tossDepthBackB = "100";
        match.tossDepthLayB = "100";
        match.tossMarketStatus = 'OPEN';
        hasChanges = true;
      }
    }

    if (hasChanges) {
      try {
        const altId = String(match.matchId).startsWith('id') ? String(match.matchId).replace(/^id/, '') : ('id' + String(match.matchId));
        await Match.updateOne(
          { $or: [{ matchId: match.matchId }, { matchId: altId }, { roanuzMatchKey: match.roanuzMatchKey || match.matchId }] },
          {
            $set: {
              fancyMarkets: match.fancyMarkets,
              figureMarkets: match.figureMarkets,
              evenOddMarkets: match.evenOddMarkets,
              betfairFancyMarkets: match.betfairFancyMarkets || [],
              tiedMatchMarket: match.tiedMatchMarket,
              backOddsA: match.backOddsA,
              layOddsA: match.layOddsA,
              backOddsB: match.backOddsB,
              layOddsB: match.layOddsB,
              backOddsDraw: match.backOddsDraw,
              layOddsDraw: match.layOddsDraw,
              depthBackA: match.depthBackA,
              depthLayA: match.depthLayA,
              depthBackB: match.depthBackB,
              depthLayB: match.depthLayB,
              matchOddsDepth: match.matchOddsDepth,
              marketStatus: match.marketStatus || 'OPEN',
              bookmakerBackA: match.bookmakerBackA,
              bookmakerLayA: match.bookmakerLayA,
              bookmakerBackB: match.bookmakerBackB,
              bookmakerLayB: match.bookmakerLayB,
              bookmakerBackDraw: match.bookmakerBackDraw,
              bookmakerLayDraw: match.bookmakerLayDraw,
              bookmakerMarketStatus: match.bookmakerMarketStatus || 'OPEN',
              tossBackA: match.tossBackA,
              tossLayA: match.tossLayA,
              tossBackB: match.tossBackB,
              tossLayB: match.tossLayB,
              tossDepthBackA: match.tossDepthBackA,
              tossDepthLayA: match.tossDepthLayA,
              tossDepthBackB: match.tossDepthBackB,
              tossDepthLayB: match.tossDepthLayB,
              tossMarketStatus: match.tossMarketStatus
            }
          }
        );
      } catch (err) { }
    }

    // Run suspension engine evaluation with statsMap
    try {
      const se = await getSuspensionEngine();
      if (se && se.evaluateMatch) {
        await se.evaluateMatch(match.matchId, {
          match,
          statsMap: computed?.statsByMarket || null,
          ballChaloo: Boolean(match.ballChaloo),
        });
      }
    } catch (sErr) { }

    return match;
  }

  /**
   * Real-Time Pipeline processor called whenever live odds arrive or scores update.
   * Extracts or computes Tied Match, Even/Odd, Fancy 2, and Figure markets,
   * throttles DB writes & suspension evaluation, and emits WebSocket events to the frontend.
   */
  async processLiveMarkets({ matchId, normalizedOdds, io = null, isLive = true, ballChaloo = null }) {
    try {
      const now = Date.now();
      const altMatchId = String(matchId).startsWith('id') ? String(matchId).replace(/^id/, '') : ('id' + String(matchId));
      let match = null;
      const cached = this.matchCache.get(matchId) || this.matchCache.get(altMatchId);
      if (cached && (now - cached.timestamp < 10000)) {
        match = cached.match;
      } else {
        match = await Match.findOne({
          $or: [
            { matchId },
            { matchId: altMatchId },
            { roanuzMatchKey: matchId },
            { roanuzMatchKey: altMatchId }
          ]
        });
        if (match) {
          this.matchCache.set(matchId, { match, timestamp: now });
          this.matchCache.set(altMatchId, { match, timestamp: now });
        }
      }
      if (!match) return;

      // Merge latest hot score from Roanuz (0ms latency)
      try {
        const scoreProviderManager = require('./scoreProviderManager');
        const hotScore = await scoreProviderManager.getLiveScoreForMatch(match);
        if (hotScore) {
          match.score = {
            ...(match.score || {}),
            ...hotScore,
            lastUpdated: hotScore.lastUpdated || new Date()
          };
          if (hotScore.format && !match.format) match.format = hotScore.format;
        }
      } catch (e) { }

      const isActuallyLive = isLive || match.status === 'live' || match.inplay === true;

      const effectiveOdds = normalizedOdds || this._getCachedNormalizedOdds(match);

      // 1. Tied Match (Others) is ONLY for T10, T20, ODI matches (Test matches use The Draw in Match Odds)
      const { isTestMatchFormat } = require('./fixtureFilter');
      const isTestFmt = isTestMatchFormat(match);
      let tiedMatchMarket = match.tiedMatchMarket || null;
      if (isTestFmt) {
        tiedMatchMarket = null;
      } else if (effectiveOdds) {
        const extractedTied = this.extractTiedMatch(effectiveOdds);
        const hasExplicitTiedSource = Object.values(effectiveOdds).some((outcomes) => {
          const list = Array.isArray(outcomes) ? outcomes : Object.values(outcomes || {});
          return list.some((q) => q && (Number(q.marketId) === 276 || Number(q.marketId) === 274 || String(q.marketType || q.marketName || '').toLowerCase().includes('tied')));
        });
        // Never wipe a live OPEN tiedMatchMarket with SUSPENDED just because a partial quote snapshot lacked 276
        if (extractedTied.status === 'OPEN' || !tiedMatchMarket || hasExplicitTiedSource) {
          tiedMatchMarket = extractedTied;
        }
      } else if (!tiedMatchMarket) {
        tiedMatchMarket = this.extractTiedMatch(null);
      }

      // 2. Extract real Betfair Fancy first, never wipe active real markets on partial WS deltas,
      //    and fall back to calibrated BPExch-style line markets when OddsPapi omits line feeds.
      const extractedBf = effectiveOdds ? this.extractBetfairFancyMarkets(effectiveOdds, match) : [];
      const existingRealBf = Array.isArray(match.betfairFancyMarkets)
        ? match.betfairFancyMarkets.filter((b) => b && b.sourceBookmaker !== 'calibrated-line')
        : [];
      const anchorBf = extractedBf.length > 0 ? extractedBf : existingRealBf;

      await getPricingEngine();
      const computed = this.getCalibratedOdds(match, { betfairFancyMarkets: anchorBf });

      const calibratedBf = this.buildCalibratedBetfairFancyMarkets(match, computed, {
        isLive: isActuallyLive,
        isBallChaloo: Boolean(ballChaloo ?? match.ballChaloo),
      });
      const betfairFancyMarkets = this._mergeBetfairFancyWithMissingMilestones(anchorBf, calibratedBf);

      const fancyMarkets = (computed?.fancyMarkets?.length > 0)
        ? computed.fancyMarkets
        : this.extractFancyMarkets(effectiveOdds, match, computed);

      const figureMarkets = this.normalizeAlwaysOpenFigureMarkets(
        (computed?.figureMarkets?.length > 0)
          ? computed.figureMarkets
          : this.extractFigureMarkets(effectiveOdds, match, computed)
      );

      const evenOddMarkets = (computed?.evenOddMarkets?.length > 0)
        ? computed.evenOddMarkets
        : this.extractEvenOddMarkets(effectiveOdds, match, computed);

      // Update match document in cache/memory (never wipe real markets on empty partial deltas)
      match.tiedMatchMarket = tiedMatchMarket;
      if (betfairFancyMarkets.length > 0) {
        match.betfairFancyMarkets = betfairFancyMarkets;
      }
      match.evenOddMarkets = evenOddMarkets;
      match.fancyMarkets = fancyMarkets;
      match.figureMarkets = figureMarkets;

      // Throttle DB write to at most once per 2 seconds per match
      const lastDbUpdate = this.lastDbUpdateTime.get(matchId) || 0;
      if (now - lastDbUpdate >= 2000) {
        this.lastDbUpdateTime.set(matchId, now);
        this.lastDbUpdateTime.set(altMatchId, now);
        const dbSet = {
          tiedMatchMarket,
          evenOddMarkets,
          fancyMarkets,
          figureMarkets,
        };
        if (betfairFancyMarkets.length > 0 || (normalizedOdds && match.betfairFancyMarkets !== undefined)) {
          dbSet.betfairFancyMarkets = match.betfairFancyMarkets || [];
        }
        Match.updateOne(
          { $or: [{ matchId: match.matchId }, { matchId: altMatchId }, { roanuzMatchKey: match.roanuzMatchKey || match.matchId }] },
          {
            $set: dbSet
          }
        ).catch(e => console.warn(`[FancyMarketsService] DB update warning for ${matchId}:`, e.message));
      }

      // Evaluate suspension with pricing stats (bypass throttle immediately on explicit BALL CHALOO toggle)
      let effectiveBallChaloo = typeof ballChaloo === 'boolean' ? ballChaloo : Boolean(match.ballChaloo);
      try {
        const oddsApiLiveService = require('./oddsApiLiveService');
        if (typeof ballChaloo !== 'boolean' && typeof oddsApiLiveService?.isBallChalooActive === 'function') {
          effectiveBallChaloo = oddsApiLiveService.isBallChalooActive(match.matchId);
        }
      } catch (_) {}
      match.ballChaloo = effectiveBallChaloo;

      const lastSuspension = this.lastSuspensionTime.get(matchId) || 0;
      const forceEval = typeof ballChaloo === 'boolean';
      if (forceEval || now - lastSuspension >= 2000) {
        this.lastSuspensionTime.set(matchId, now);
        this.lastSuspensionTime.set(altMatchId, now);
        try {
          const se = await getSuspensionEngine();
          if (se && se.evaluateMatch) {
            const evaluated = await se.evaluateMatch(match.matchId, {
              match,
              statsMap: computed?.statsByMarket || null,
              ballChaloo: effectiveBallChaloo,
            });
            if (evaluated) {
              if (evaluated.fancyMarkets) match.fancyMarkets = evaluated.fancyMarkets;
              if (evaluated.figureMarkets) match.figureMarkets = evaluated.figureMarkets;
              if (evaluated.evenOddMarkets) match.evenOddMarkets = evaluated.evenOddMarkets;
            }
          }
        } catch (e) {
          console.error(`[FancyMarketsService] Suspension evaluation error:`, e.message);
        }
      }

      if (effectiveBallChaloo) {
        // Convert Mongoose subdocuments via .toObject() so spreading NEVER drops name/backPrice/layPrice!
        match.fancyMarkets = (match.fancyMarkets || []).map((fm) => {
          const plain = fm && typeof fm.toObject === 'function' ? fm.toObject() : fm;
          return {
            ...plain,
            status: 'SUSPENDED',
            topReason: plain.topReason || 'BALL_CHALOO',
            reasons: Array.isArray(plain.reasons) && plain.reasons.includes('BALL_CHALOO')
              ? plain.reasons
              : ['BALL_CHALOO', ...(plain.reasons || [])],
          };
        });
        match.betfairFancyMarkets = (match.betfairFancyMarkets || []).map((bf) => {
          const plain = bf && typeof bf.toObject === 'function' ? bf.toObject() : bf;
          return { ...plain, status: 'SUSPENDED' };
        });
      }

      // Emit live updates via Socket.IO immediately
      const targetIo = io || this.io;
      if (targetIo) {
        const matchIdStr = String(match.matchId);
        const altMatchId = matchIdStr.startsWith('id') ? matchIdStr.replace(/^id/, '') : ('id' + matchIdStr);
        const emitTargets = [matchIdStr, altMatchId];
        if (match.roanuzMatchKey && !emitTargets.includes(match.roanuzMatchKey)) {
          emitTargets.push(match.roanuzMatchKey);
        }

        for (const tId of emitTargets) {
          targetIo.emit('tied_match_market_update', { matchId: tId, tiedMatchMarket });
          targetIo.emit('betfair_fancy_market_update', { matchId: tId, betfairFancyMarkets: match.betfairFancyMarkets || [] });
          targetIo.emit('even_odd_market_update', { matchId: tId, evenOddMarkets: match.evenOddMarkets });
          targetIo.emit('fancy_market_update', { matchId: tId, fancyMarkets: match.fancyMarkets, ballChaloo: effectiveBallChaloo });
          targetIo.emit('figure_market_update', { matchId: tId, figureMarkets: match.figureMarkets });
        }
      }
    } catch (err) {
      console.error(`[FancyMarketsService] Error processing live markets for ${matchId}:`, err.message);
    }
  }

  /**
   * Real-time hook called when live scores or odds arrive
   */
  async handleLiveMatchOdds(matchId, io, normalizedOdds = null) {
    await this.processLiveMarkets({ matchId, normalizedOdds, io: io || this.io, isLive: true });
  }

  /**
   * Initialize service
   */
  init(io) {
    this.io = io;
    console.log('✅ FancyMarketsService real-time pipeline initialized (pure live calculated odds)');
  }
}

module.exports = new FancyMarketsService();
