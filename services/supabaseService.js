const { createClient } = require('@supabase/supabase-js');
const { createRemoteJWKSet, jwtVerify } = require('jose');
require('dotenv').config();

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SCHEMA_RETRY_MS = 60 * 1000;
const LIMIT_COOLDOWN_MS = 10 * 60 * 1000; // 10 min backoff when a Supabase project is full or hits quota
const TRANSIENT_COOLDOWN_MS = 30 * 1000; // 30s backoff on temporary network/5xx errors

/**
 * SupabaseService — Dual-Database Relational Archive, 24h Match Result Expiry & Ledger Store
 *
 * High-Availability & Limit Failover Architecture:
 *   - Supports Primary (SUPABASE_*) and Secondary Failover (SUPABASE_2_*) PostgreSQL projects
 *   - If Primary hits storage/row/egress/rate limits or becomes paused/full/unreachable,
 *     writes and reads automatically fail over to Secondary with zero downtime.
 *   - Reads merge non-expired (<24h) results across both DBs so historical continuity
 *     is preserved seamlessly across failover transitions.
 */
class SupabaseService {
  constructor(options = {}) {
    this.nodes = [];
    this.activeIndex = 0;
    this.failoverCount = 0;
    this.lastFailoverReason = null;
    this.lastFailoverAt = null;

    if (Array.isArray(options.nodes) && options.nodes.length > 0) {
      this.nodes = options.nodes.map((cfg, idx) => this._buildNode(cfg, idx));
    } else {
      const configs = [
        {
          name: 'primary',
          url: process.env.SUPABASE_URL || '',
          publishableKey: process.env.SUPABASE_PUBLISHABLE_KEY || '',
          secretKey: process.env.SUPABASE_SECRET_KEY || '',
          jwksUrl: process.env.SUPABASE_JWKS_URL || '',
        },
        {
          name: 'secondary',
          url: process.env.SUPABASE_2_URL || '',
          publishableKey: process.env.SUPABASE_2_PUBLISHABLE_KEY || '',
          secretKey: process.env.SUPABASE_2_SECRET_KEY || '',
          jwksUrl: process.env.SUPABASE_2_JWKS_URL || '',
        },
      ];

      configs.forEach((cfg, idx) => {
        if (cfg.url && cfg.secretKey) {
          this.nodes.push(this._buildNode(cfg, idx));
        }
      });
    }

    // Preserve legacy top-level properties for primary node backward compatibility
    const primaryNode = this.nodes[0] || null;
    this.url = primaryNode?.url || process.env.SUPABASE_URL || '';
    this.publishableKey = primaryNode?.publishableKey || process.env.SUPABASE_PUBLISHABLE_KEY || '';
    this.secretKey = primaryNode?.secretKey || process.env.SUPABASE_SECRET_KEY || '';
    this.jwksUrl = primaryNode?.jwksUrl || '';
    this.client = primaryNode?.client || null;
    this.jwks = primaryNode?.jwks || null;
    this.schemaMissingUntil = 0;
    this.schemaWarned = false;
  }

  _buildNode(cfg, idx) {
    const url = String(cfg.url || '').trim();
    const secretKey = String(cfg.secretKey || '').trim();
    const publishableKey = String(cfg.publishableKey || '').trim();
    const jwksUrl = String(
      cfg.jwksUrl || (url ? `${url.replace(/\/+$/, '')}/auth/v1/.well-known/jwks.json` : '')
    ).trim();

    let client = cfg.client || null;
    if (!client && url && secretKey) {
      client = createClient(url, secretKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
        global: {
          headers: { 'x-application-name': 'betproexchange-server' },
        },
      });
    }

    let jwks = cfg.jwks || null;
    if (!jwks && jwksUrl) {
      try {
        jwks = createRemoteJWKSet(new URL(jwksUrl));
      } catch (err) {
        console.warn(`[Supabase:${cfg.name || idx}] Invalid JWKS URL:`, err.message);
      }
    }

    return {
      index: idx,
      name: cfg.name || (idx === 0 ? 'primary' : `secondary-${idx}`),
      url,
      publishableKey,
      secretKey,
      jwksUrl,
      client,
      jwks,
      schemaMissingUntil: 0,
      schemaWarned: false,
      degradedUntil: 0,
      degradedIsCapacityOnly: false,
      degradedReason: null,
      consecutiveFailures: 0,
      totalWrites: 0,
      totalErrors: 0,
    };
  }

  isConfigured() {
    return this.nodes.some((n) => Boolean(n.client));
  }

  _isSchemaUnavailableError(error) {
    if (!error) return false;
    const code = String(error.code || '');
    const msg = String(error.message || '').toLowerCase();
    return (
      code === 'PGRST205' ||
      code === '42P01' ||
      code === '42501' ||
      msg.includes('could not find the table') ||
      msg.includes('does not exist') ||
      msg.includes('permission denied')
    );
  }

  _summarizeError(error) {
    if (!error) return 'Unknown error';
    const raw = String(error.message || error.details || error || '');
    const lower = raw.toLowerCase();
    if (lower.includes('<html') || lower.includes('<!doctype html')) {
      const codeMatch = raw.match(/error\s+code\s+(\d{3})|\b(52[0-6]|50[2-4]):/i);
      const code = codeMatch ? (codeMatch[1] || codeMatch[2]) : '5xx';
      const titleMatch = raw.match(/<title>([^<]+)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : 'Cloudflare upstream error';
      return `HTTP ${code} (${title})`;
    }
    return raw.length > 240 ? `${raw.slice(0, 240)}...` : raw;
  }

  _isDatabaseConnectionError(error) {
    if (!error) return false;
    const code = String(error.code || '').toUpperCase();
    const status = Number(error.status || error.statusCode || 0);
    const msg = `${error.message || ''} ${error.details || ''} ${error.hint || ''}`.toLowerCase();
    return (
      code === 'PGRST000' ||
      code === 'PGRST001' ||
      code === 'PGRST002' ||
      [502, 503, 504, 520, 521, 522, 523, 524, 525, 526].includes(status) ||
      msg.includes('database connection error') ||
      msg.includes('could not query the database for the schema cache') ||
      msg.includes('connection timed out') ||
      msg.includes('ssl handshake failed') ||
      msg.includes('error code 522') ||
      msg.includes('error code 525') ||
      msg.includes('error code 521') ||
      msg.includes('error code 520') ||
      msg.includes('<!doctype html') ||
      msg.includes('econnrefused') ||
      msg.includes('connection refused') ||
      msg.includes('fetch failed') ||
      msg.includes('enotfound') ||
      msg.includes('etimedout')
    );
  }

  /**
   * Detect storage full, quota exhausted, rate limits, paused project, or max connection limits.
   */
  _isLimitOrCapacityError(error) {
    if (!error) return false;
    const status = Number(error.status || error.statusCode || 0);
    const code = String(error.code || '').toUpperCase();
    const msg = `${error.message || ''} ${error.details || ''} ${error.hint || ''}`.toLowerCase();

    if ([402, 413, 429, 507].includes(status)) return true;
    if (['53100', '53200', '53300', '53400', '54000'].includes(code)) return true;

    return (
      msg.includes('quota') ||
      msg.includes('storage') ||
      msg.includes('disk full') ||
      msg.includes('no space left') ||
      msg.includes('limit exceeded') ||
      msg.includes('row limit') ||
      msg.includes('exceeded') ||
      msg.includes('capacity') ||
      msg.includes('too many requests') ||
      msg.includes('too many connections') ||
      msg.includes('rate limit') ||
      msg.includes('project is paused') ||
      msg.includes('paused') ||
      msg.includes('payment required') ||
      msg.includes('egress') ||
      msg.includes('bandwidth')
    );
  }

  _isNodeQueryReady(node, now = Date.now()) {
    return Boolean(node?.client && now >= node.schemaMissingUntil && now >= node.degradedUntil);
  }

  _canQuery() {
    const now = Date.now();
    return this.nodes.some((n) => this._isNodeQueryReady(n, now));
  }

  /**
   * Returns configured nodes in priority order: active healthy node first, then remaining healthy nodes.
   */
  _getOrderedCandidateNodes() {
    if (this.nodes.length === 0) return [];
    const now = Date.now();
    const active = this.nodes[this.activeIndex];
    const readyOthers = this.nodes.filter((n, idx) => idx !== this.activeIndex && this._isNodeQueryReady(n, now));
    const result = [];

    if (active && this._isNodeQueryReady(active, now)) {
      result.push(active);
    }
    result.push(...readyOthers);

    return result;
  }

  /**
   * Candidate nodes for reads: active node first, plus any schema-ready node including
   * capacity-full nodes so 24h completed match results written before failover remain readable.
   */
  _getReadCandidateNodes() {
    if (this.nodes.length === 0) return [];
    const now = Date.now();
    const eligible = this.nodes.filter(
      (n) => n?.client && now >= n.schemaMissingUntil && (now >= n.degradedUntil || n.degradedIsCapacityOnly)
    );
    const active = eligible.find((n) => n.index === this.activeIndex);
    const others = eligible.filter((n) => n.index !== this.activeIndex);
    if (active) return [active, ...others];
    if (others.length > 0) return others;
    return this._getOrderedCandidateNodes();
  }

  _handleNodeError(node, op, error) {
    if (!error) return;
    node.totalErrors += 1;
    node.consecutiveFailures += 1;

    if (this._isSchemaUnavailableError(error)) {
      node.schemaMissingUntil = Date.now() + SCHEMA_RETRY_MS;
      node.degradedIsCapacityOnly = false;
      if (node.index === 0) this.schemaMissingUntil = node.schemaMissingUntil;
      if (!node.schemaWarned) {
        node.schemaWarned = true;
        console.warn(
          `[Supabase:${node.name}] Schema tables not initialized yet (${op}). Run supabase/migrations/001_betpro_dual_db.sql in Supabase SQL Editor.`
        );
      }
    } else if (this._isLimitOrCapacityError(error)) {
      const wasDegraded = Date.now() < node.degradedUntil;
      node.degradedUntil = Date.now() + LIMIT_COOLDOWN_MS;
      const errMsg = String(error.message || '').toLowerCase();
      node.degradedIsCapacityOnly = !errMsg.includes('paused') && Number(error.status) !== 429;
      node.degradedReason = error.message || 'Quota/storage limit reached';
      if (!wasDegraded) {
        console.warn(`[Supabase:${node.name}] 🔴 Capacity/Limit hit during ${op} (${node.degradedReason}). Failing over!`);
      }
    } else {
      const wasDegraded = Date.now() < node.degradedUntil;
      const isConnErr = this._isDatabaseConnectionError(error);
      const backoffMs = isConnErr
        ? Math.min(10 * 60 * 1000, 60 * 1000 * Math.pow(2, Math.min(4, node.consecutiveFailures - 1)))
        : TRANSIENT_COOLDOWN_MS;
      node.degradedUntil = Date.now() + backoffMs;
      node.degradedIsCapacityOnly = false;
      node.degradedReason = this._summarizeError(error);
      if (!wasDegraded || node.consecutiveFailures === 1) {
        console.warn(`[Supabase:${node.name}] ⚠️ ${op} error: ${node.degradedReason} (backing off ${Math.round(backoffMs / 1000)}s)`);
      }
    }

    // Automatically promote another healthy node if this was the active node
    if (node.index === this.activeIndex && this.nodes.length > 1) {
      const now = Date.now();
      const nextReady = this.nodes.find((n) => n.index !== node.index && this._isNodeQueryReady(n, now))
        || this.nodes.find((n) => n.index !== node.index && n.client && now >= n.schemaMissingUntil);

      if (nextReady) {
        this.activeIndex = nextReady.index;
        this.failoverCount += 1;
        this.lastFailoverReason = `${node.name}: ${node.degradedReason || error.message || 'unavailable'}`;
        this.lastFailoverAt = new Date();
        console.warn(`[Supabase] 🔄 Active DB switched: ${node.name} → ${nextReady.name} (${this.lastFailoverReason})`);
      }
    }
  }

  _recordNodeSuccess(node) {
    node.consecutiveFailures = 0;
    node.degradedUntil = 0;
    node.degradedIsCapacityOnly = false;
    node.degradedReason = null;
    node.schemaMissingUntil = 0;
    node.totalWrites += 1;
  }

  /**
   * Execute a write operation with automatic failover across Primary -> Secondary Supabase DBs.
   */
  async _executeWrite(opName, fn) {
    const candidates = this._getOrderedCandidateNodes();
    if (candidates.length === 0) return { ok: false, skipped: true };

    let lastErr = null;
    for (const node of candidates) {
      try {
        const res = await fn(node.client, node);
        if (res && res.error) {
          this._handleNodeError(node, opName, res.error);
          lastErr = res.error;
          continue;
        }
        this._recordNodeSuccess(node);
        return { ok: true, node: node.name, data: res?.data };
      } catch (err) {
        this._handleNodeError(node, opName, err);
        lastErr = err;
      }
    }

    return { ok: false, error: lastErr?.message || 'All Supabase databases unavailable' };
  }

  /** Verify a Supabase-issued JWT using Primary JWKS with automatic Secondary JWKS fallback. */
  async verifySupabaseJwt(token) {
    if (!token) throw new Error('Supabase JWKS verifier requires a token');
    const ordered = [];
    if (this.nodes[this.activeIndex]?.jwks) ordered.push(this.nodes[this.activeIndex]);
    for (const n of this.nodes) {
      if (n.jwks && n.index !== this.activeIndex) ordered.push(n);
    }
    if (ordered.length === 0 && this.jwks) ordered.push({ jwks: this.jwks });
    if (ordered.length === 0) {
      throw new Error('Supabase JWKS verifier is not configured');
    }

    let lastErr = null;
    for (const node of ordered) {
      try {
        const { payload } = await jwtVerify(token, node.jwks);
        return payload;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Invalid Supabase JWT');
  }

  /** Map a Mongo Match document (or plain object) into the match_results Postgres row. */
  static buildMatchResultRow(matchDoc, now = new Date()) {
    if (!matchDoc || !matchDoc.matchId) return null;
    const completedAt = matchDoc.completedAt ? new Date(matchDoc.completedAt) : now;
    const expiresAt = new Date(completedAt.getTime() + ONE_DAY_MS);
    return {
      match_id: String(matchDoc.matchId),
      team_a: String(matchDoc.teamA || 'Team A'),
      team_b: String(matchDoc.teamB || 'Team B'),
      league: String(matchDoc.league || 'Cricket'),
      status: 'completed',
      winner: matchDoc.winner || null,
      score: matchDoc.score || {},
      start_time: matchDoc.startTime ? new Date(matchDoc.startTime).toISOString() : null,
      completed_at: completedAt.toISOString(),
      expires_at: expiresAt.toISOString(),
      updated_at: now.toISOString(),
    };
  }

  /** Map a settled Bet document into the bet_settlement_archive Postgres row. */
  static buildSettledBetRow(bet) {
    if (!bet) return null;
    const betId = String(bet._id || bet.betId || '');
    if (!betId) return null;
    return {
      bet_id: betId,
      user_id: String(bet.userId || ''),
      match_id: String(bet.matchId || ''),
      match_name: String(bet.matchName || 'Cricket Match'),
      runner: String(bet.runner || ''),
      bet_type: String(bet.type || 'back'),
      market_type: String(bet.marketType || 'match_odds'),
      stake: Number(bet.stake || 0),
      odds: Number(bet.odds || 0),
      effective_odds: bet.effectiveOdds != null ? Number(bet.effectiveOdds) : null,
      closing_odds: bet.closingOdds != null ? Number(bet.closingOdds) : null,
      payout: Number(bet.payout || 0),
      status: String(bet.status || 'settled'),
      result: bet.result || null,
      settled_at: (bet.settledAt ? new Date(bet.settledAt) : new Date()).toISOString(),
      created_at: (bet.createdAt ? new Date(bet.createdAt) : new Date()).toISOString(),
    };
  }

  /** Map a Transaction document into the financial_ledger Postgres row. */
  static buildLedgerRow(tx) {
    if (!tx) return null;
    const mongoId = String(tx._id || tx.mongoTxId || '');
    if (!mongoId) return null;
    return {
      mongo_tx_id: mongoId,
      user_id: String(tx.userId || ''),
      amount: Number(tx.amount || 0),
      tx_type: String(tx.type || 'LOAD_BALANCE'),
      description: tx.description || null,
      match_name: tx.matchName || null,
      selection: tx.selection || null,
      category: tx.category || 'cricket',
      bettor: tx.bettor || null,
      bettor_net: tx.bettorNet != null ? Number(tx.bettorNet) : null,
      downline: tx.downline || null,
      performed_by: tx.performedBy || null,
      created_at: (tx.createdAt ? new Date(tx.createdAt) : new Date()).toISOString(),
    };
  }

  /** Archive a completed match result into active Supabase (with automatic limit failover). */
  async archiveCompletedMatchResult(matchDoc) {
    if (!this._canQuery()) return { ok: false, skipped: true };
    const row = SupabaseService.buildMatchResultRow(matchDoc);
    if (!row) return { ok: false, skipped: true };

    const res = await this._executeWrite('archiveCompletedMatchResult', (client) =>
      client.from('match_results').upsert(row, { onConflict: 'match_id' })
    );
    return res.ok ? { ok: true, node: res.node } : res;
  }

  /** Delete all expired match_results rows (>24h old) across all configured Supabase DBs. */
  async purgeExpiredMatchResults(now = new Date()) {
    const candidates = this._getOrderedCandidateNodes();
    if (candidates.length === 0) return { deletedCount: 0, skipped: true };

    let totalDeleted = 0;
    const nowIso = now.toISOString();

    for (const node of candidates) {
      try {
        const { data, error } = await node.client
          .from('match_results')
          .delete()
          .lte('expires_at', nowIso)
          .select('match_id');
        if (error) {
          this._handleNodeError(node, 'purgeExpiredMatchResults', error);
          continue;
        }
        const count = Array.isArray(data) ? data.length : 0;
        totalDeleted += count;
        this._recordNodeSuccess(node);
        if (count > 0) {
          console.log(`[Supabase:${node.name}] Purged ${count} expired match result(s) (>24h).`);
        }
      } catch (err) {
        this._handleNodeError(node, 'purgeExpiredMatchResults', err);
      }
    }

    return { deletedCount: totalDeleted };
  }

  /** Explicitly delete match_results rows by match_id (used when reopening falsely-completed live matches). */
  async deleteMatchResultsByIds(ids = []) {
    const clean = Array.from(new Set((ids || []).map((id) => String(id || '').trim()).filter(Boolean)));
    if (clean.length === 0) return { deletedCount: 0 };

    const candidates = this._getOrderedCandidateNodes();
    if (candidates.length === 0) return { deletedCount: 0, skipped: true };

    let totalDeleted = 0;
    for (const node of candidates) {
      try {
        const { data, error } = await node.client
          .from('match_results')
          .delete()
          .in('match_id', clean)
          .select('match_id');
        if (error) {
          this._handleNodeError(node, 'deleteMatchResultsByIds', error);
          continue;
        }
        const count = Array.isArray(data) ? data.length : 0;
        totalDeleted += count;
        this._recordNodeSuccess(node);
      } catch (err) {
        this._handleNodeError(node, 'deleteMatchResultsByIds', err);
      }
    }
    return { deletedCount: totalDeleted };
  }

  /**
   * Read non-expired completed match results (<24h old) merged seamlessly across configured DBs
   * so results remain visible even during/after Primary -> Secondary failover.
   */
  async getActiveMatchResults({ limit = 40 } = {}) {
    const candidates = this._getReadCandidateNodes();
    if (candidates.length === 0) return [];

    const nowIso = new Date().toISOString();
    const byMatchId = new Map();

    await Promise.all(
      candidates.map(async (node) => {
        try {
          const { data, error } = await node.client
            .from('match_results')
            .select('*')
            .gt('expires_at', nowIso)
            .order('completed_at', { ascending: false })
            .limit(limit);

          if (error) {
            this._handleNodeError(node, 'getActiveMatchResults', error);
            return;
          }
          for (const r of (data || [])) {
            const mapped = {
              matchId: r.match_id,
              teamA: r.team_a,
              teamB: r.team_b,
              league: r.league,
              status: r.status || 'completed',
              winner: r.winner,
              score: r.score || {},
              startTime: r.start_time,
              completedAt: r.completed_at,
              expiresAt: r.expires_at,
              lastUpdated: r.updated_at || r.completed_at,
              source: `supabase:${node.name}`,
            };
            const prev = byMatchId.get(mapped.matchId);
            if (!prev || new Date(mapped.lastUpdated || 0) >= new Date(prev.lastUpdated || 0)) {
              byMatchId.set(mapped.matchId, mapped);
            }
          }
        } catch (err) {
          this._handleNodeError(node, 'getActiveMatchResults', err);
        }
      })
    );

    return Array.from(byMatchId.values())
      .sort((a, b) => new Date(b.completedAt || 0) - new Date(a.completedAt || 0))
      .slice(0, limit);
  }

  /** Lookup a single non-expired match result by matchId across active/failover Supabase DBs. */
  async getMatchResultById(lookupId) {
    if (!lookupId) return null;
    const candidates = this._getReadCandidateNodes();
    if (candidates.length === 0) return null;

    const raw = String(lookupId).trim();
    const clean = raw.replace(/^id/i, '');
    const prefixed = `id${clean}`;
    const nowIso = new Date().toISOString();

    for (const node of candidates) {
      try {
        const { data, error } = await node.client
          .from('match_results')
          .select('*')
          .in('match_id', Array.from(new Set([raw, clean, prefixed])))
          .gt('expires_at', nowIso)
          .limit(1)
          .maybeSingle();

        if (error) {
          this._handleNodeError(node, 'getMatchResultById', error);
          continue;
        }
        if (data) {
          return {
            matchId: data.match_id,
            teamA: data.team_a,
            teamB: data.team_b,
            league: data.league,
            status: 'completed',
            isCompleted: true,
            winner: data.winner,
            score: data.score || {},
            startTime: data.start_time,
            completedAt: data.completed_at,
            marketStatus: 'CLOSED',
            bookmakerMarketStatus: 'CLOSED',
            tossMarketStatus: 'CLOSED',
            source: `supabase:${node.name}`,
          };
        }
      } catch (err) {
        this._handleNodeError(node, 'getMatchResultById', err);
      }
    }

    return null;
  }

  /** Mirror settled bets to Supabase bet_settlement_archive (with automatic failover). */
  async archiveSettledBets(bets) {
    if (!this._canQuery()) return { ok: false, skipped: true };
    const list = (Array.isArray(bets) ? bets : [bets])
      .map(SupabaseService.buildSettledBetRow)
      .filter(Boolean);
    if (list.length === 0) return { ok: true, count: 0 };

    const res = await this._executeWrite('archiveSettledBets', (client) =>
      client.from('bet_settlement_archive').upsert(list, { onConflict: 'bet_id' })
    );
    return res.ok ? { ok: true, count: list.length, node: res.node } : res;
  }

  /** Mirror financial transactions to Supabase financial_ledger (with automatic failover). */
  async archiveFinancialTransactions(txs) {
    if (!this._canQuery()) return { ok: false, skipped: true };
    const list = (Array.isArray(txs) ? txs : [txs])
      .map(SupabaseService.buildLedgerRow)
      .filter(Boolean);
    if (list.length === 0) return { ok: true, count: 0 };

    const res = await this._executeWrite('archiveFinancialTransactions', (client) =>
      client.from('financial_ledger').upsert(list, { onConflict: 'mongo_tx_id' })
    );
    return res.ok ? { ok: true, count: list.length, node: res.node } : res;
  }

  /** Mirror suspension audit rows to Supabase suspension_audit_log (with automatic failover). */
  async archiveSuspensionAudits(audits) {
    if (!this._canQuery()) return { ok: false, skipped: true };
    const list = (Array.isArray(audits) ? audits : [audits])
      .map((a, idx) => {
        const id = String(a?._id || a?.mongoAuditId || `${a?.matchId || 'm'}_${a?.marketName || 'mkt'}_${a?.stateSeq || Date.now()}_${idx}`);
        if (!id) return null;
        return {
          mongo_audit_id: id,
          match_id: String(a.matchId || ''),
          market_type: String(a.marketType || 'fancy'),
          market_name: a.marketName || null,
          previous_status: a.oldStatus || a.previousStatus || null,
          new_status: String(a.newStatus || 'SUSPENDED'),
          reasons: Array.isArray(a.newReasons) ? a.newReasons : (Array.isArray(a.reasons) ? a.reasons : []),
          created_at: (a.createdAt ? new Date(a.createdAt) : new Date()).toISOString(),
        };
      })
      .filter(Boolean);
    if (list.length === 0) return { ok: true, count: 0 };

    const res = await this._executeWrite('archiveSuspensionAudits', (client) =>
      client.from('suspension_audit_log').upsert(list, { onConflict: 'mongo_audit_id' })
    );
    return res.ok ? { ok: true, count: list.length, node: res.node } : res;
  }

  async _checkSingleNodeHealth(node) {
    if (!node.client) {
      return { name: node.name, configured: false, reachable: false, schemaReady: false, jwksConfigured: Boolean(node.jwks) };
    }
    try {
      const { error } = await node.client
        .from('match_results')
        .select('match_id')
        .limit(1);

      if (!error) {
        node.schemaMissingUntil = 0;
        return {
          name: node.name,
          url: node.url,
          configured: true,
          reachable: true,
          schemaReady: true,
          degraded: Date.now() < node.degradedUntil,
          degradedReason: node.degradedReason,
          totalWrites: node.totalWrites,
          totalErrors: node.totalErrors,
          jwksConfigured: Boolean(node.jwks),
        };
      }
      if (this._isSchemaUnavailableError(error)) {
        return {
          name: node.name,
          url: node.url,
          configured: true,
          reachable: true,
          schemaReady: false,
          jwksConfigured: Boolean(node.jwks),
          notice: 'Run supabase/migrations/001_betpro_dual_db.sql in Supabase SQL Editor',
        };
      }
      const isNetworkErr = this._isDatabaseConnectionError(error);
      return {
        name: node.name,
        url: node.url,
        configured: true,
        reachable: !isNetworkErr,
        schemaReady: false,
        jwksConfigured: Boolean(node.jwks),
        error: error.message,
      };
    } catch (err) {
      return {
        name: node.name,
        url: node.url,
        configured: true,
        reachable: false,
        schemaReady: false,
        jwksConfigured: Boolean(node.jwks),
        error: err.message,
      };
    }
  }

  /** Dual-DB health diagnostic reported via /health and /api/pool-status. */
  async healthCheck() {
    if (!this.isConfigured()) {
      return { configured: false, reachable: false, schemaReady: false, jwksConfigured: Boolean(this.jwks), nodes: [] };
    }

    const nodeReports = await Promise.all(this.nodes.map((n) => this._checkSingleNodeHealth(n)));
    const activeNode = this.nodes[this.activeIndex];
    const anyReachable = nodeReports.some((r) => r.reachable);
    const anySchemaReady = nodeReports.some((r) => r.schemaReady);

    return {
      configured: true,
      reachable: anyReachable,
      schemaReady: anySchemaReady,
      jwksConfigured: nodeReports.some((r) => r.jwksConfigured),
      activeNode: activeNode?.name || 'primary',
      failoverActive: this.activeIndex > 0,
      failoverCount: this.failoverCount,
      lastFailoverReason: this.lastFailoverReason,
      lastFailoverAt: this.lastFailoverAt ? this.lastFailoverAt.toISOString() : null,
      nodes: nodeReports,
    };
  }
}

module.exports = new SupabaseService();
module.exports.SupabaseService = SupabaseService;
