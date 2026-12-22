const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const auth = require('../middleware/auth');
const { getEffectiveWalletBalance, isSuperAdminRole } = require('../utils/superAdminWallet');
const userCreationPipeline = require('../services/userCreationPipeline');
const authCacheService = require('../services/authCacheService');
const reportCacheService = require('../services/reportCacheService');

const JWT_SECRET = process.env.JWT_SECRET || 'a7df1cecb1c78b4b7bab8261102f22ab98715c8877cccacc392786588d189e15';
const SESSION_TTL_SECONDS = 30 * 60; // 30 minutes absolute session lifetime
const SESSION_TTL_STR = '30m';

// Register User
router.post('/register', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const normalizedUsername = String(username).toLowerCase().trim();
    let user = await User.findOne({ username: normalizedUsername });
    if (user) return res.status(400).json({ error: 'User already exists' });

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    user = new User({
      username: normalizedUsername,
      password: hashedPassword
    });

    await user.save();

    authCacheService.cacheUserAuth(user, password).catch(() => {});

    const payload = { userId: user.username, role: user.role };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: SESSION_TTL_STR });
    const expiresAt = Date.now() + SESSION_TTL_SECONDS * 1000;

    res.json({ token, expiresAt, user: { username: user.username, balance: user.walletBalance, role: user.role } });
  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Login User (Cache-DB-first <1ms credential verification + instant workspace pre-warm)
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const authResult = await authCacheService.verifyAndResolveUser(username, password, { User });
    if (!authResult.ok) {
      return res.status(authResult.status || 400).json({ error: authResult.error || 'Invalid credentials' });
    }

    const user = authResult.user;
    const payload = { userId: user.username, role: user.role };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: SESSION_TTL_STR });
    const expiresAt = Date.now() + SESSION_TTL_SECONDS * 1000;

    // Non-blocking background workspace pre-warm so Accounts, Final Sheet, Daily Report & Bet Limits are ready immediately
    setImmediate(() => {
      reportCacheService.warmAdminWorkspace(user).catch(() => {});
      require('../services/limitService').resolveUserEffectiveLimits(user.username).catch(() => {});
    });

    res.json({
      token,
      expiresAt,
      cachedAuth: authResult.source !== 'db-warmed',
      user: {
        username: user.username,
        balance: getEffectiveWalletBalance(user),
        settings: user.settings,
        role: user.role,
        share: user.share || 0
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get Current User
router.get('/me', auth, async (req, res) => {
  try {
    let user = await User.findOne({ username: req.user.userId }).select('-password');
    if (!user) {
      const cached = await userCreationPipeline.getCachedUser(req.user.userId);
      if (cached) {
        const { password: _pw, ...safeCached } = cached;
        user = safeCached;
      }
    }
    if (user && isSuperAdminRole(user)) {
      const obj = user.toObject ? user.toObject() : { ...user };
      obj.walletBalance = getEffectiveWalletBalance(user);
      return res.json(obj);
    }
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Change Password
router.post('/change-password', auth, async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body || {};
    if (!oldPassword || !newPassword) {
      return res.status(400).json({ error: 'Old and new passwords are required' });
    }
    const user = await User.findOne({ username: req.user.userId });

    const isMatch = await bcrypt.compare(oldPassword, user.password);
    if (!isMatch) return res.status(400).json({ error: 'Incorrect old password' });

    const salt = await bcrypt.genSalt(10);
    user.password = await bcrypt.hash(newPassword, salt);
    await user.save();

    await authCacheService.cacheUserAuth(user, newPassword).catch(() => {});

    res.json({ success: true, message: 'Password changed successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Save Settings
router.post('/settings', auth, async (req, res) => {
  try {
    const raw = (req.body && req.body.settings) || {};
    const settingKeys = ['stake1', 'stake2', 'stake3', 'stake4', 'plus1', 'plus2', 'plus3', 'plus4'];
    const defaults = {
      stake1: 2000, stake2: 5000, stake3: 10000, stake4: 25000,
      plus1: 1000, plus2: 5000, plus3: 10000, plus4: 25000,
    };
    const sanitizedSettings = {};
    for (const key of settingKeys) {
      const val = Number(raw[key]);
      sanitizedSettings[key] = Number.isFinite(val) && val >= 0 ? Math.round(val) : defaults[key];
    }

    const user = await User.findOneAndUpdate(
      { username: req.user.userId },
      { $set: { settings: sanitizedSettings } },
      { new: true }
    );
    if (user) {
      authCacheService.cacheUserAuth(user).catch(() => {});
    }
    res.json({ success: true, settings: user?.settings || sanitizedSettings });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
