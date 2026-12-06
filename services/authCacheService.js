'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const redisCache = require('./upstashRedisCache');
const userCreationPipeline = require('./userCreationPipeline');

const JWT_SECRET = process.env.JWT_SECRET || 'a7df1cecb1c78b4b7bab8261102f22ab98715c8877cccacc392786588d189e15';
const AUTH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function normalizeUsername(username) {
  return String(username || '').toLowerCase().trim();
}

function computeFastVerifier(username, plainPassword, passwordHash) {
  if (!username || !plainPassword || !passwordHash) return null;
  const lower = normalizeUsername(username);
  return crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${lower}:${String(passwordHash)}:${String(plainPassword)}`)
    .digest('hex');
}

function verifyFastVerifier(username, plainPassword, cachedRecord) {
  if (!cachedRecord?.fastVerifier || !cachedRecord?.password || !plainPassword) return false;
  const expected = computeFastVerifier(username, plainPassword, cachedRecord.password);
  if (!expected || expected.length !== cachedRecord.fastVerifier.length) return false;
  try {
    return crypto.timingSafeEqual(
      Buffer.from(expected, 'hex'),
      Buffer.from(cachedRecord.fastVerifier, 'hex')
    );
  } catch {
    return false;
  }
}

function toAuthRecord(userDoc, fastVerifier = null) {
  if (!userDoc || !userDoc.username) return null;
  const plain = userDoc.toObject ? userDoc.toObject() : userDoc;
  return {
    _id: plain._id?.toString ? plain._id.toString() : plain._id,
    username: plain.username,
    role: plain.role,
    share: plain.share || 0,
    status: plain.status || 'active',
    settings: plain.settings,
    walletBalance: plain.walletBalance || 0,
    creditLimit: plain.creditLimit || 0,
    exposure: plain.exposure || 0,
    parentId: plain.parentId ? (plain.parentId.toString ? plain.parentId.toString() : plain.parentId) : null,
    password: plain.password,
    fastVerifier: fastVerifier || plain.fastVerifier || null,
  };
}

/**
 * Store user credentials & profile in L1 + Redis Cache DB for instant <1ms login.
 * Never stores plaintext passwords — only bcrypt hash + keyed SHA-256 fastVerifier.
 */
async function cacheUserAuth(userDoc, plainPassword = null) {
  if (!userDoc || !userDoc.username || !userDoc.password) return null;
  const lower = normalizeUsername(userDoc.username);
  const existing = await redisCache.getAuthUser(lower).catch(() => null);
  let fastVerifier = null;
  if (plainPassword) {
    fastVerifier = computeFastVerifier(lower, plainPassword, userDoc.password);
  } else if (existing?.fastVerifier && existing.password === userDoc.password) {
    fastVerifier = existing.fastVerifier;
  }
  const record = toAuthRecord(userDoc, fastVerifier);
  await Promise.race([
    redisCache.setAuthUser(lower, record, AUTH_CACHE_TTL_MS).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 20)),
  ]);
  return record;
}

/**
 * Authenticate a user checking Cache DB first (<1ms), falling back to indexed DB lookup only on cold miss.
 */
async function verifyAndResolveUser(username, password, deps = {}) {
  const UserModel = deps.User || require('../models/User');
  const lower = normalizeUsername(username);
  if (!lower || !password) {
    return { status: 400, error: 'Username and password are required' };
  }

  // 1. Check L1/Redis Auth Cache DB & pending creation pipeline first
  let cached = await redisCache.getAuthUser(lower).catch(() => null);
  if (!cached) {
    cached = await userCreationPipeline.getCachedUser(lower).catch(() => null);
  }

  if (cached && cached.password) {
    if (cached.status === 'inactive') {
      return { status: 403, error: 'Account is inactive. Please contact support.' };
    }

    if (verifyFastVerifier(lower, password, cached)) {
      return { ok: true, user: cached, source: 'auth-cache-fast' };
    }

    const isMatch = await bcrypt.compare(password, cached.password);
    if (isMatch) {
      // Promote to fast SHA-256 HMAC verifier in background so future logins skip bcrypt too
      setImmediate(() => {
        cacheUserAuth(cached, password).catch(() => {});
      });
      return { ok: true, user: cached, source: 'auth-cache-bcrypt' };
    }

    // Password mismatch against cache: double-check DB once in case password was updated out-of-band
    if (UserModel.db?.readyState === 1) {
      const freshDbUser = await UserModel.findOne({ username: lower }).lean().catch(() => null);
      if (freshDbUser && freshDbUser.password !== cached.password) {
        if (freshDbUser.status === 'inactive') {
          await cacheUserAuth(freshDbUser).catch(() => {});
          return { status: 403, error: 'Account is inactive. Please contact support.' };
        }
        const freshMatch = await bcrypt.compare(password, freshDbUser.password);
        if (freshMatch) {
          await cacheUserAuth(freshDbUser, password).catch(() => {});
          return { ok: true, user: freshDbUser, source: 'db-refreshed' };
        }
      }
    }

    return { status: 400, error: 'Invalid credentials' };
  }

  // 2. Cache miss -> fast exact B-tree index lookup first, then case-insensitive fallback
  const safeUsername = String(username).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let user = await UserModel.findOne({ username: lower }).lean();
  if (!user && safeUsername) {
    user = await UserModel.findOne({ username: { $regex: new RegExp(`^${safeUsername}$`, 'i') } }).lean();
  }

  if (!user) {
    return { status: 400, error: 'Invalid credentials' };
  }
  if (user.status === 'inactive') {
    await cacheUserAuth(user).catch(() => {});
    return { status: 403, error: 'Account is inactive. Please contact support.' };
  }

  const isMatch = await bcrypt.compare(password, user.password);
  if (!isMatch) {
    return { status: 400, error: 'Invalid credentials' };
  }

  // Cache immediately (L1 synchronous + best-effort Redis) for instant future logins
  setImmediate(() => {
    cacheUserAuth(user, password).catch(() => {});
  });

  return { ok: true, user, source: 'db-warmed' };
}

/**
 * Background pre-warm of existing user credentials on server startup after DB connect.
 */
async function warmAllUsersAuthCache(deps = {}) {
  try {
    const UserModel = deps.User || require('../models/User');
    if (UserModel.db?.readyState !== 1) return 0;
    const users = await UserModel.find({})
      .select('_id username role share status settings walletBalance creditLimit exposure parentId password')
      .lean();

    for (const u of users) {
      if (!u?.username || !u?.password) continue;
      await redisCache.setAuthUser(u.username, toAuthRecord(u), AUTH_CACHE_TTL_MS).catch(() => {});
    }
    if (users.length > 0) {
      console.log(`[AuthCache] ⚡ Pre-warmed ${users.length} user credential entries in Cache DB`);
    }
    return users.length;
  } catch (err) {
    console.warn('[AuthCache] Startup pre-warm warning:', err.message);
    return 0;
  }
}

module.exports = {
  computeFastVerifier,
  verifyFastVerifier,
  toAuthRecord,
  cacheUserAuth,
  verifyAndResolveUser,
  warmAllUsersAuthCache,
};
