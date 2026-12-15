const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool, withTransaction } = require('../db');
const { audit } = require('../audit');
const {
  requireAuth,
  requireGroupRole,
  requirePasswordChanged,
  isGroupWide,
  getBrandRoles
} = require('../auth');

const router = express.Router();
router.use(requireAuth, requirePasswordChanged);

const ADMIN_ROLES = ['ceo', 'general_manager'];
const BRAND_ROLES = ['brand_manager', 'staff'];
const GROUP_ROLES = ['general_manager', 'secretary', 'accountant'];

const STAFF_SELECT = `
  SELECT u.id, u.full_name, u.email, u.phone, u.position, u.department,
         u.employment_date, u.group_role, u.active,
         COALESCE((
           SELECT json_agg(json_build_object('brand_id', b.id, 'name', b.name, 'brand_role', a.brand_role) ORDER BY b.name)
           FROM user_brand_assignments a
           JOIN brands b ON b.id = a.brand_id
           WHERE a.user_id = u.id
         ), '[]') AS brands
  FROM users u`;

function generateTempPassword() {
  return crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, '').slice(0, 12);
}

function validBrandList(list) {
  return list.every(x => BRAND_ROLES.includes(x.brand_role) && Number.isInteger(Number(x.brand_id)));
}

async function managedBrandIds(user) {
  const roles = await getBrandRoles(user.id);
  return roles.filter(r => r.brand_role === 'brand_manager').map(r => r.brand_id);
}

// List staff. CEO and General Manager see everyone. Brand managers see their own brands only.
router.get('/', async (req, res) => {
  if (isGroupWide(req.user)) {
    const { rows } = await pool.query(`${STAFF_SELECT} ORDER BY u.full_name`);
    return res.json(rows);
  }

  const brandIds = await managedBrandIds(req.user);
  if (!brandIds.length) {
    return res.status(403).json({ error: 'You do not have permission to view staff records' });
  }

  const { rows } = await pool.query(
    `${STAFF_SELECT}
     WHERE u.id IN (SELECT user_id FROM user_brand_assignments WHERE brand_id = ANY($1::int[]))
     ORDER BY u.full_name`,
    [brandIds]
  );
  // Show only the brands this manager looks after
  rows.forEach(r => { r.brands = r.brands.filter(b => brandIds.includes(b.brand_id)); });
  res.json(rows);
});

// Add a new staff member with a temporary password
router.post('/', requireGroupRole(...ADMIN_ROLES), async (req, res) => {
  const b = req.body;
  const fullName = String(b.full_name || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  if (!fullName || !email) return res.status(400).json({ error: 'Full name and email are required' });

  if (b.group_role && req.user.group_role !== 'ceo') {
    return res.status(403).json({ error: 'Only the CEO can assign group-wide roles' });
  }
  if (b.group_role && !GROUP_ROLES.includes(b.group_role)) {
    return res.status(400).json({ error: 'Invalid group role' });
  }

  const brands = Array.isArray(b.brands) ? b.brands : [];
  if (!validBrandList(brands)) return res.status(400).json({ error: 'Invalid brand selection' });

  const temp = generateTempPassword();
  const hash = await bcrypt.hash(temp, 12);

  const created = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO users (full_name, email, phone, position, department, employment_date, group_role, password_hash, must_change_password)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE)
       RETURNING id, full_name, email`,
      [fullName, email, b.phone || null, b.position || null, b.department || null,
       b.employment_date || null, b.group_role || null, hash]
    );
    const id = rows[0].id;

    for (const x of brands) {
      await client.query(
        'INSERT INTO user_brand_assignments (user_id, brand_id, brand_role) VALUES ($1, $2, $3)',
        [id, Number(x.brand_id), x.brand_role]
      );
    }

    await audit(client, req.user.id, 'staff_created', 'user', id, {
      email,
      group_role: b.group_role || null,
      brands: brands.map(x => ({ brand_id: Number(x.brand_id), brand_role: x.brand_role }))
    });
    return rows[0];
  });

  res.status(201).json({ ...created, temporary_password: temp });
});

// Update details, brand assignments, or activate/deactivate
router.patch('/:id', requireGroupRole(...ADMIN_ROLES), async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body;

  if (id === req.user.id && b.active === false) {
    return res.status(400).json({ error: 'You cannot deactivate your own account' });
  }
  if (Array.isArray(b.brands) && !validBrandList(b.brands)) {
    return res.status(400).json({ error: 'Invalid brand selection' });
  }

  const updated = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE users SET
         full_name = COALESCE($2, full_name),
         phone = COALESCE($3, phone),
         position = COALESCE($4, position),
         department = COALESCE($5, department),
         active = COALESCE($6, active),
         updated_at = NOW()
       WHERE id = $1
       RETURNING id, full_name, active`,
      [id, b.full_name ?? null, b.phone ?? null, b.position ?? null, b.department ?? null,
       typeof b.active === 'boolean' ? b.active : null]
    );
    if (!rows[0]) return null;

    if (Array.isArray(b.brands)) {
      await client.query('DELETE FROM user_brand_assignments WHERE user_id = $1', [id]);
      for (const x of b.brands) {
        await client.query(
          'INSERT INTO user_brand_assignments (user_id, brand_id, brand_role) VALUES ($1, $2, $3)',
          [id, Number(x.brand_id), x.brand_role]
        );
      }
    }

    await audit(client, req.user.id, 'staff_updated', 'user', id, {
      changed: Object.keys(b)
    });
    return rows[0];
  });

  if (!updated) return res.status(404).json({ error: 'Staff member not found' });
  res.json(updated);
});

// Gives a new temporary password when someone forgets theirs
router.post('/:id/reset-password', requireGroupRole(...ADMIN_ROLES), async (req, res) => {
  const id = Number(req.params.id);
  const temp = generateTempPassword();
  const hash = await bcrypt.hash(temp, 12);

  const { rowCount } = await pool.query(
    `UPDATE users SET password_hash = $2, must_change_password = TRUE,
       failed_logins = 0, locked_until = NULL, updated_at = NOW()
     WHERE id = $1`,
    [id, hash]
  );
  if (!rowCount) return res.status(404).json({ error: 'Staff member not found' });

  await audit(null, req.user.id, 'password_reset', 'user', id);
  res.json({ temporary_password: temp });
});

// Turns off two-factor login so the person can set it up again at next login
router.post('/:id/reset-2fa', requireGroupRole(...ADMIN_ROLES), async (req, res) => {
  const id = Number(req.params.id);
  const { rowCount } = await pool.query(
    `UPDATE users SET totp_secret = NULL, totp_enabled = FALSE, recovery_hashes = NULL, updated_at = NOW()
     WHERE id = $1`,
    [id]
  );
  if (!rowCount) return res.status(404).json({ error: 'Staff member not found' });

  await audit(null, req.user.id, 'two_factor_reset', 'user', id);
  res.json({ success: true });
});

module.exports = router;