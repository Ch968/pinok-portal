require('dotenv').config();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('../src/db');

(async () => {
  const newEmail = (process.env.FIRST_ADMIN_EMAIL || '').trim().toLowerCase();
  if (!newEmail) throw new Error('FIRST_ADMIN_EMAIL is not set in Railway Variables');

  const temp = crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, '').slice(0, 12);
  const hash = await bcrypt.hash(temp, 12);

  // Updates the first CEO account: new email, new temporary password, unlocked
  const { rows } = await pool.query(
    `UPDATE users SET email = $1, password_hash = $2, must_change_password = TRUE,
       failed_logins = 0, locked_until = NULL, active = TRUE, updated_at = NOW()
     WHERE id = (SELECT id FROM users WHERE group_role = 'ceo' ORDER BY id LIMIT 1)
     RETURNING email`,
    [newEmail, hash]
  );

  if (!rows.length) {
    console.log('No CEO account found. Run "npm run init-db" once instead.');
  } else {
    console.log('CEO account now uses: ' + rows[0].email);
    console.log('NEW TEMPORARY PASSWORD: ' + temp);
  }
  await pool.end();
})().catch(err => {
  console.error('Reset failed: ' + err.message);
  process.exit(1);
});