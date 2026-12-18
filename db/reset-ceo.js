require('dotenv').config();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('../src/db');

(async () => {
  const email = (process.env.FIRST_ADMIN_EMAIL || '').trim().toLowerCase();
  if (!email) throw new Error('FIRST_ADMIN_EMAIL is not set in Railway Variables');

  const temp = crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, '').slice(0, 12);
  const hash = await bcrypt.hash(temp, 12);

  const { rowCount } = await pool.query(
    `UPDATE users SET password_hash = $2, must_change_password = TRUE,
       failed_logins = 0, locked_until = NULL, active = TRUE, updated_at = NOW()
     WHERE email = $1 AND group_role = 'ceo'`,
    [email, hash]
  );

  if (!rowCount) {
    console.log('No CEO account found for ' + email + '.');
    console.log('Check FIRST_ADMIN_EMAIL, or run "npm run init-db" once.');
  } else {
    console.log('CEO password reset for: ' + email);
    console.log('NEW TEMPORARY PASSWORD: ' + temp);
  }
  await pool.end();
})().catch(err => {
  console.error('Reset failed: ' + err.message);
  process.exit(1);
});