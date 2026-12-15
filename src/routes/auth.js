const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { pool } = require('../db');
const { audit } = require('../audit');
const {
  COOKIE, PENDING_COOKIE, MANDATORY_2FA_ROLES,
  signToken, signPending, requireAuth, getBrandRoles, isGroupWide
} = require('../auth');

const router = express.Router();
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please wait 15 minutes and try again.' }
});

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000
  };
}

function pendingOptions() {
  return {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 5 * 60 * 1000
  };
}

async function profile(user) {
  const required = MANDATORY_2FA_ROLES.includes(user.group_role);
  return {
    id: user.id,
    full_name: user.full_name,
    email: user.email,
    group_role: user.group_role,
    group_wide: isGroupWide(user),
    must_change_password: user.must_change_password,
    two_factor_required: required,
    two_factor_enabled: !!user.totp_enabled,
    two_factor_setup_required: required && !user.totp_enabled,
    brands: await getBrandRoles(user.id)
  };
}

router.post('/login', loginLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
  const user = rows[0];
  // Same message for unknown email and wrong password, so nobody can check which emails exist
  const refuse = () => res.status(401).json({ error: 'Email or password is incorrect' });

  if (!user || !user.active) return refuse();

  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    return res.status(423).json({ error: 'This account is temporarily locked. Try again in 15 minutes.' });
  }

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    const fails = user.failed_logins + 1;
    const lockedUntil = fails >= MAX_FAILS ? new Date(Date.now() + LOCK_MINUTES * 60 * 1000) : null;
    await pool.query(
      'UPDATE users SET failed_logins = $2, locked_until = $3 WHERE id = $1',
      [user.id, lockedUntil ? 0 : fails, lockedUntil]
    );
    await audit(null, user.id, 'login_failed', 'user', user.id, { attempts: fails });
    return refuse();
  }

  await pool.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [user.id]);

  // Accounts with two-factor login get a short window to enter the code
  if (user.totp_enabled) {
    res.cookie(PENDING_COOKIE, signPending(user), pendingOptions());
    await audit(null, user.id, 'login_password_ok', 'user', user.id);
    return res.json({ need_code: true });
  }

  await audit(null, user.id, 'login_success', 'user', user.id);
  res.cookie(COOKIE, signToken(user, false), cookieOptions());
  res.json(await profile(user));
});

router.post('/logout', (req, res) => {
  const opts = { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production' };
  res.clearCookie(COOKIE, opts);
  res.clearCookie(PENDING_COOKIE, opts);
  res.json({ success: true });
});

router.get('/me', requireAuth, async (req, res) => {
  res.json(await profile(req.user));
});

router.post('/change-password', requireAuth, async (req, res) => {
  const current = String(req.body.current || '');
  const newPassword = String(req.body.new || '');

  if (newPassword.length < 10) {
    return res.status(400).json({ error: 'The new password must be at least 10 characters' });
  }
  if (newPassword === current) {
    return res.status(400).json({ error: 'Choose a password that is different from the current one' });
  }

  const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  const matches = await bcrypt.compare(current, rows[0].password_hash);
  if (!matches) return res.status(400).json({ error: 'The current password is incorrect' });

  const hash = await bcrypt.hash(newPassword, 12);
  await pool.query(
    'UPDATE users SET password_hash = $2, must_change_password = FALSE, updated_at = NOW() WHERE id = $1',
    [req.user.id, hash]
  );
  await audit(null, req.user.id, 'password_changed', 'user', req.user.id);
  res.json({ success: true });
});

module.exports = router;