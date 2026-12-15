require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('../src/db');

const BRANDS = [
  'PINOK247',
  'PINOK Marketplace',
  'Aspire Nations',
  'HomeFix',
  'MONIVAULT PAY',
  'Future Ventures'
];

(async () => {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  console.log('Tables ready.');

  for (const name of BRANDS) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    await pool.query(
      'INSERT INTO brands (name, slug) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING',
      [name, slug]
    );
  }
  console.log('Brands ready.');

  const email = (process.env.FIRST_ADMIN_EMAIL || '').trim().toLowerCase();
  const name = (process.env.FIRST_ADMIN_NAME || '').trim();
  if (!email || !name) throw new Error('Set FIRST_ADMIN_NAME and FIRST_ADMIN_EMAIL in your .env file');

  const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
  if (existing.rows.length) {
    console.log('First CEO account already exists. Nothing changed.');
  } else {
    const temp = crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, '').slice(0, 12);
    const hash = await bcrypt.hash(temp, 12);
    await pool.query(
      `INSERT INTO users (full_name, email, group_role, password_hash, must_change_password)
       VALUES ($1, $2, 'ceo', $3, TRUE)`,
      [name, email, hash]
    );
    console.log('\nFirst CEO account created.');
    console.log('Email:', email);
    console.log('Temporary password (shown ONCE, write it down):', temp, '\n');
  }

  await pool.end();
  console.log('Database setup complete.');
})().catch(err => {
  console.error('Setup failed:', err.message);
  process.exit(1);
});