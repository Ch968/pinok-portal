require('dotenv').config();
const { Pool } = require('pg');

// SSL can be switched off from Railway if the database connection refuses it
const sslSetting = process.env.DATABASE_SSL === 'false'
  ? false
  : (process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslSetting
});

// Runs several database steps together. If any step fails, all of them are undone.
async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, withTransaction };