const jwt = require('jsonwebtoken');
const { pool } = require('./db');

const COOKIE = 'portal_session';
const PENDING_COOKIE = 'portal_pending';
const GROUP_WIDE_ROLES = ['ceo', 'general_manager'];
const MANDATORY_2FA_ROLES = ['ceo', 'general_manager', 'accountant'];

// Paths a person may use before two-factor login is set up
const SETUP_ALLOWED = ['/api/auth/2fa', '/api/auth/me', '/api/auth/logout', '/api/auth/change-password'];

function signToken(user, mfa) {
  return jwt.sign({ uid: user.id, mfa: mfa === true }, process.env.JWT_SECRET, { expiresIn: '8h' });
}

// Short-lived proof that the password was correct, while the code is being entered
function signPending(user) {
  return jwt.sign({ uid: user.id, purpose: '2fa' }, process.env.JWT_SECRET, { expiresIn: '5m' });
}

// Checks the login cookie on every protected request
async function requireAuth(req, res, next) {
  try {
    const token = req.cookies[COOKIE];
    if (!token) return res.status(401).json({ error: 'Please log in' });

    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const { rows } = await pool.query(
      `SELECT id, full_name, email, group_role, must_change_password, active, totp_enabled
       FROM users WHERE id = $1`,
      [payload.uid]
    );
    const user = rows[0];
    if (!user || !user.active) return res.status(401).json({ error: 'This account is not active' });

    // Accounts with two-factor login must have passed the code step in this session
    if (user.totp_enabled && payload.mfa !== true) {
      return res.status(401).json({ error: 'Please enter your verification code' });
    }

    // Required roles must set up two-factor login before using anything else
    const onSetupPath = SETUP_ALLOWED.some(p => req.originalUrl.startsWith(p));
    if (!user.totp_enabled && MANDATORY_2FA_ROLES.includes(user.group_role) && !onSetupPath) {
      return res.status(403).json({ error: 'Set up two-factor login before using the portal', setup_2fa: true });
    }

    req.user = user;
    next();
  } catch (err) {
    res.status(401).json({ error: 'Your session has expired. Please log in again.' });
  }
}

async function getBrandRoles(userId) {
  const { rows } = await pool.query(
    `SELECT b.id AS brand_id, b.name, a.brand_role
     FROM user_brand_assignments a
     JOIN brands b ON b.id = a.brand_id
     WHERE a.user_id = $1
     ORDER BY b.name`,
    [userId]
  );
  return rows;
}

function isGroupWide(user) {
  return GROUP_WIDE_ROLES.includes(user.group_role);
}

function requireGroupRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.group_role)) {
      return res.status(403).json({ error: 'You do not have permission to do this' });
    }
    next();
  };
}

// Users with a temporary password can only change it until they set their own
function requirePasswordChanged(req, res, next) {
  if (req.user.must_change_password) {
    return res.status(403).json({ error: 'Please set a new password first' });
  }
  next();
}

module.exports = {
  COOKIE,
  PENDING_COOKIE,
  MANDATORY_2FA_ROLES,
  signToken,
  signPending,
  requireAuth,
  getBrandRoles,
  isGroupWide,
  requireGroupRole,
  requirePasswordChanged
};