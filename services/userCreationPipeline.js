'use strict';

const redisCache = require('./upstashRedisCache');

const PENDING_USER_TTL_MS = 120000; // 2 minutes in cache until DB write confirms
const DOWNLINE_PENDING_TTL_MS = 120000;
const MAX_PERSIST_RETRIES = 3;

const USER_PROFILE_KEY = (username) => `bpx:user:profile:${String(username || '').toLowerCase().trim()}`;
const DOWNLINE_PENDING_KEY = (parentId) => `bpx:downline:pending:${String(parentId || '')}`;

class UserCreationPipeline {
  constructor() {
    this.pendingUsersByUsername = new Map(); // lowerUsername -> { userDoc, expiresAt }
    this.pendingUsersByParent = new Map();   // parentIdStr -> Map(lowerUsername -> userDoc)
    this.writeQueue = [];
    this.activeFlushPromise = null;
  }

  /**
   * Store newly created user record in L1 memory + Redis cache immediately
   * so reads (downline listing, auth login, profile lookup, bet limits) reflect it with ~0ms lag.
   */
  async cacheNewUser(userRecord) {
    if (!userRecord || !userRecord.username) return;
    const lowerUsername = String(userRecord.username).toLowerCase().trim();
    const parentIdStr = userRecord.parentId ? String(userRecord.parentId) : null;
    const expiresAt = Date.now() + PENDING_USER_TTL_MS;

    this.pendingUsersByUsername.set(lowerUsername, { userDoc: userRecord, expiresAt });

    if (parentIdStr) {
      if (!this.pendingUsersByParent.has(parentIdStr)) {
        this.pendingUsersByParent.set(parentIdStr, new Map());
      }
      this.pendingUsersByParent.get(parentIdStr).set(lowerUsername, userRecord);
    }

    // Best-effort L2 cache write (do not block on network if Redis is unreachable)
    const tasks = [
      redisCache.set(USER_PROFILE_KEY(lowerUsername), userRecord, PENDING_USER_TTL_MS).catch(() => {}),
    ];
    if (parentIdStr) {
      const parentList = this.getPendingChildrenSync(parentIdStr);
      tasks.push(
        redisCache.set(DOWNLINE_PENDING_KEY(parentIdStr), parentList, DOWNLINE_PENDING_TTL_MS).catch(() => {})
      );
    }
    await Promise.race([
      Promise.all(tasks),
      new Promise((resolve) => setTimeout(resolve, 25)),
    ]);
  }

  hasCachedUsername(username) {
    if (!username) return false;
    const lower = String(username).toLowerCase().trim();
    const entry = this.pendingUsersByUsername.get(lower);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
      this.pendingUsersByUsername.delete(lower);
      return false;
    }
    return true;
  }

  async getCachedUser(username) {
    if (!username) return null;
    const lower = String(username).toLowerCase().trim();
    const entry = this.pendingUsersByUsername.get(lower);
    if (entry && Date.now() <= entry.expiresAt) {
      return entry.userDoc;
    }
    if (entry) this.pendingUsersByUsername.delete(lower);
    try {
      const fromRedis = await redisCache.get(USER_PROFILE_KEY(lower));
      if (fromRedis) return fromRedis;
    } catch (_) {}
    return null;
  }

  getPendingChildrenSync(parentId) {
    if (!parentId) return [];
    const parentMap = this.pendingUsersByParent.get(String(parentId));
    if (!parentMap) return [];
    const now = Date.now();
    const valid = [];
    for (const [uname, doc] of parentMap.entries()) {
      const entry = this.pendingUsersByUsername.get(uname);
      if (entry && now <= entry.expiresAt) {
        valid.push(doc);
      } else {
        parentMap.delete(uname);
      }
    }
    return valid;
  }

  async getPendingChildren(parentId) {
    const syncList = this.getPendingChildrenSync(parentId);
    if (syncList.length > 0) return syncList;
    if (!parentId) return [];
    try {
      const fromRedis = await redisCache.get(DOWNLINE_PENDING_KEY(parentId));
      return Array.isArray(fromRedis) ? fromRedis : [];
    } catch (_) {
      return [];
    }
  }

  markPersisted(userRecord) {
    if (!userRecord || !userRecord.username) return;
    const lower = String(userRecord.username).toLowerCase().trim();
    const parentIdStr = userRecord.parentId ? String(userRecord.parentId) : null;
    this.pendingUsersByUsername.delete(lower);
    if (parentIdStr && this.pendingUsersByParent.has(parentIdStr)) {
      this.pendingUsersByParent.get(parentIdStr).delete(lower);
    }
  }

  /**
   * Cache-first + write-behind algorithm:
   * 1. Stores complete user object into L1/Redis cache immediately.
   * 2. Enqueues durable MongoDB write (User + Transactions + UserProfitLimit) to background worker.
   * 3. Retries transient DB failures with backoff; refunds parent balance on permanent failure.
   */
  async createAndQueueUser({
    userData,
    txsToInsert = [],
    parent = null,
    deductedBalance = 0,
    models = {},
    syncProfitLimitFn = null,
  }) {
    const cacheDoc = {
      ...userData,
      createdAt: userData.createdAt || new Date(),
      status: userData.status || 'active',
    };

    await this.cacheNewUser(cacheDoc);

    const job = {
      userData: cacheDoc,
      txsToInsert,
      parent,
      deductedBalance: Number(deductedBalance) || 0,
      models,
      syncProfitLimitFn,
      attempts: 0,
    };

    this.writeQueue.push(job);
    this._scheduleFlush();

    return cacheDoc;
  }

  _scheduleFlush() {
    if (this.activeFlushPromise) return;
    setImmediate(() => {
      if (!this.activeFlushPromise) {
        this.activeFlushPromise = this._drainQueue().finally(() => {
          this.activeFlushPromise = null;
          if (this.writeQueue.length > 0) {
            this._scheduleFlush();
          }
        });
      }
    });
  }

  async _persistJob(job) {
    const {
      User = require('../models/User'),
      Transaction = require('../models/Transaction'),
    } = job.models || {};

    const syncFn = job.syncProfitLimitFn || require('./limitService').syncUserProfitLimitRecord;

    const userDoc = new User(job.userData);
    await userDoc.save();

    await Promise.all([
      job.txsToInsert.length > 0 ? Transaction.insertMany(job.txsToInsert) : Promise.resolve(),
      typeof syncFn === 'function'
        ? syncFn(userDoc, job.parent, job.parent?.username || 'system')
        : Promise.resolve(),
    ]);

    this.markPersisted(job.userData);
  }

  async _drainQueue() {
    while (this.writeQueue.length > 0) {
      const job = this.writeQueue.shift();
      job.attempts += 1;
      try {
        await this._persistJob(job);
      } catch (err) {
        // Duplicate key means another worker/call already persisted this user
        if (err && err.code === 11000) {
          this.markPersisted(job.userData);
          continue;
        }
        if (job.attempts < MAX_PERSIST_RETRIES) {
          const delayMs = 200 * Math.pow(2, job.attempts - 1);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          this.writeQueue.unshift(job);
        } else {
          console.error(
            `[UserCreationPipeline] ❌ Permanent DB persistence failure for "${job.userData.username}":`,
            err.message
          );
          this.markPersisted(job.userData);
          // Compensating rollback for deducted parent balance if non-superadmin
          if (job.deductedBalance > 0 && job.parent?._id) {
            try {
              const User = job.models?.User || require('../models/User');
              const { isSuperAdminRole } = require('../utils/superAdminWallet');
              if (!isSuperAdminRole(job.parent)) {
                await User.updateOne(
                  { _id: job.parent._id },
                  { $inc: { walletBalance: job.deductedBalance } }
                );
              }
            } catch (rbErr) {
              console.error('[UserCreationPipeline] ❌ Refund rollback failed:', rbErr.message);
            }
          }
        }
      }
    }
  }

  /**
   * Awaits any queued write-behind jobs (used in tests and graceful shutdown).
   */
  async waitForFlush() {
    if (this.activeFlushPromise) {
      await this.activeFlushPromise;
    }
    if (this.writeQueue.length > 0) {
      await this._drainQueue();
    }
  }
}

module.exports = new UserCreationPipeline();
module.exports.UserCreationPipeline = UserCreationPipeline;
