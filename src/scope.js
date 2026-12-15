const { pool } = require('./db');
const { isGroupWide } = require('./auth');

const TZ = process.env.LOCAL_TIMEZONE || 'Africa/Lagos';
const LATE_AFTER_HOUR = Number(process.env.LATE_AFTER_HOUR || 9);

// Today's date in company time, as YYYY-MM-DD
function localDate(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(d);
}

// Current hour in company time (0 to 23)
function localHour(d = new Date()) {
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, hour: '2-digit', hourCycle: 'h23'
  }).format(d));
}

async function isMember(userId, brandId) {
  const { rowCount } = await pool.query(
    'SELECT 1 FROM user_brand_assignments WHERE user_id = $1 AND brand_id = $2',
    [userId, brandId]
  );
  return rowCount > 0;
}

// CEO and General Manager manage every brand. Others only manage brands where they are brand_manager.
async function canManageBrand(user, brandId) {
  if (isGroupWide(user)) return true;
  const { rowCount } = await pool.query(
    `SELECT 1 FROM user_brand_assignments
     WHERE user_id = $1 AND brand_id = $2 AND brand_role = 'brand_manager'`,
    [user.id, brandId]
  );
  return rowCount > 0;
}

async function managedBrandIds(user) {
  if (isGroupWide(user)) {
    const { rows } = await pool.query('SELECT id FROM brands');
    return rows.map(r => r.id);
  }
  const { rows } = await pool.query(
    `SELECT brand_id FROM user_brand_assignments
     WHERE user_id = $1 AND brand_role = 'brand_manager'`,
    [user.id]
  );
  return rows.map(r => r.brand_id);
}

// Accepts only a whole number greater than zero
function parseBrandId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

module.exports = {
  localDate, localHour, LATE_AFTER_HOUR,
  isMember, canManageBrand, managedBrandIds, parseBrandId
};