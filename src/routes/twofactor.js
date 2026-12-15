const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const QRCode = require('qrcode');
const rateLimit = require('express-rate-limit');
const { authenticator } = require('otplib');
const { pool } = require('../db');
const { audit } = require('../audit');
const {
  COOKIE, PENDING_COOKIE, MANDATORY_2FA_ROLES, signToken, requireAuth
} = require('../auth');

const router = express.Router();
const ISSUER = 'PINOK STAKE Portal';

// Allows one time step either side, so a phone clock a little out of sync still works
authenticator.options = { window: 1 };

const verifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many verification attempts. Please wait 15 minutes and try again.' }
});

const secure = () => process.env.NODE_ENV === 'production';
const sessionOptions = () => ({ httpOnly: true, sameSite: 'strict', secure: secure(), maxAge: 8 * 60 * 60 * 1000 });

// Eight one-time codes such as "3fa9-c210"
function newRecoveryCodes() {
  return Array.from({ length: 8 }, () => {
    const hex = crypto.randomBytes(4).toString('hex');
    return `${hex.slice(0, 4)}-${hex.slice(4)}`;
  });
}

// Accepts a 6-digit app code, or a one-time recovery code
async function checkCode(user, input) {
  const code = String(input || '').trim().toLowerCase().replace(/\s+/g, '');

  if (/^\d{6}$/.test(code)) {
    return { ok: authenticator.check(code, user.totp_secret) };
  }

  if (/^[0-9a-f]{4}-[0-9a-f]{4}$/.test(code)) {
    const hashes = user.recovery_hashes || [];
    for (const stored of hashes) {
      if (await bcrypt.compare(code, stored)) {
        // Each recovery code works once
        await pool.query(
          'UPDATE users SET recovery_hashes = array_remove(recovery_hashes, $2) WHERE id = $1',
          [user.id, stored]
        );
        return { ok: true, usedRecovery: true };
      }
    }
  }
  return { ok: false };
}

// Step 1 of setup: create a secret and show the QR code
router.post('/setup', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT email, totp_enabled FROM users WHERE id = $1', [req.user.id]);
  if (rows[0].totp_enabled) return res.status(400).json({ error: 'Two-factor login is already on' });

  const secret = authenticator.generateSecret();
  await pool.query('UPDATE users SET totp_secret = $2 WHERE id = $1', [req.user.id, secret]);

  const uri = authenticator.keyuri(rows[0].email, ISSUER, secret);
  res.json({ secret, qr: await QRCode.toDataURL(uri) });
});

// Step 2 of setup: check the first code, turn the feature on, and show recovery codes once
router.post('/confirm', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
  const user = rows[0];

  if (user.totp_enabled) return res.status(400).json({ error: 'Two-factor login is already on' });
  if (!user.totp_secret) return res.status(400).json({ error: 'Start the setup first' });

  const code = String(req.body.code || '').replace(/\s+/g, '');
  if (!authenticator.check(code, user.totp_secret)) {
    return res.status(400).json({ error: 'The code is not correct. Check the code is current, then try again.' });
  }

  const codes = newRecoveryCodes();
  const hashes = await Promise.all(codes.map(c => bcrypt.hash(c, 10)));
  await pool.query(
    'UPDATE users SET totp_enabled = TRUE, recovery_hashes = $2, updated_at = NOW() WHERE id = $1',
    [user.id, hashes]
  );
  await audit(null, user.id, 'two_factor_enabled', 'user', user.id);

  // Upgrade this session so the person stays logged in
  res.cookie(COOKIE, signToken(user, true), sessionOptions());
  res.json({ success: true, recovery_codes: codes });
});

// Login step 2: exchange the pending sign-in and a code for a full session
router.post('/verify', verifyLimiter, async (req, res) => {
  const expired = () => res.status(401).json({ error: 'Your sign-in has expired. Enter your email and password again.' });

  let payload;
  try {
    payload = jwt.verify(req.cookies[PENDING_COOKIE] || '', process.env.JWT_SECRET);
  } catch (err) {
    return expired();
  }
  if (payload.purpose !== '2fa') return expired();

  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [payload.uid]);
  const user = rows[0];
  if (!user || !user.active || !user.totp_enabled) return expired();

  const result = await checkCode(user, req.body.code);
  if (!result.ok) {
    await audit(null, user.id, 'login_2fa_failed', 'user', user.id);
    return res.status(401).json({ error: 'The code is not correct. Try again.' });
  }

  res.clearCookie(PENDING_COOKIE, { httpOnly: true, sameSite: 'strict', secure: secure() });
  res.cookie(COOKIE, signToken(user, true), sessionOptions());
  await audit(null, user.id, result.usedRecovery ? 'login_recovery_code_used' : 'login_success', 'user', user.id);
  res.json({ success: true });
});

// Turn off two-factor login. Not allowed for CEO, General Manager, or Accountant.
router.post('/disable', requireAuth, async (req, res) => {
  if (MANDATORY_2FA_ROLES.includes(req.user.group_role)) {
    return res.status(403).json({ error: 'Two-factor login is required for your role and cannot be turned off' });
  }

  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
  const user = rows[0];
  if (!user.totp_enabled) return res.status(400).json({ error: 'Two-factor login is not on' });

  const result = await checkCode(user, req.body.code);
  if (!result.ok) return res.status(400).json({ error: 'The code is not correct' });

  await pool.query(
    'UPDATE users SET totp_enabled = FALSE, totp_secret = NULL, recovery_hashes = NULL, updated_at = NOW() WHERE id = $1',
    [user.id]
  );
  await audit(null, user.id, 'two_factor_disabled', 'user', user.id);
  res.json({ success: true });
});

module.exports = router;