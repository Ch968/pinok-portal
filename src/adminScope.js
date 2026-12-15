const { pool } = require('./db');

const GROUP_WIDE = ['ceo', 'general_manager'];
const SECRETARY_DOC_CATEGORIES = ['cac_policy', 'contract', 'minutes_letter', 'other'];
const ACCOUNTANT_DOC_CATEGORIES = ['financial', 'contract', 'cac_policy', 'other'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isGroupWide = u => GROUP_WIDE.includes(u.group_role);
const isSecretary = u => u.group_role === 'secretary';
const isAccountant = u => u.group_role === 'accountant';
const canRunAdmin = u => isGroupWide(u) || isSecretary(u);

// Brands an admin can monitor. CEO and GM: all brands. Secretary: brands they are assigned to.
async function monitorBrandIds(user) {
  if (isGroupWide(user)) {
    const { rows } = await pool.query('SELECT id FROM brands');
    return rows.map(r => r.id);
  }
  if (isSecretary(user)) {
    const { rows } = await pool.query('SELECT brand_id FROM user_brand_assignments WHERE user_id = $1', [user.id]);
    return rows.map(r => r.brand_id);
  }
  return [];
}

// Brands where this person is a brand manager
async function managerBrandIds(user) {
  const { rows } = await pool.query(
    "SELECT brand_id FROM user_brand_assignments WHERE user_id = $1 AND brand_role = 'brand_manager'",
    [user.id]
  );
  return rows.map(r => r.brand_id);
}

// Document categories by role. null means all categories.
function docCategoriesFor(user) {
  if (isGroupWide(user)) return null;
  if (isSecretary(user)) return SECRETARY_DOC_CATEGORIES;
  if (isAccountant(user)) return ACCOUNTANT_DOC_CATEGORIES;
  return [];
}

function parseId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

module.exports = {
  isGroupWide, isSecretary, isAccountant, canRunAdmin,
  monitorBrandIds, managerBrandIds, docCategoriesFor, parseId, DATE_RE
};