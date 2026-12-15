const express = require('express');
const { pool, withTransaction } = require('../db');
const { audit } = require('../audit');
const { requireAuth, requirePasswordChanged } = require('../auth');
const { canRunAdmin, monitorBrandIds, parseId } = require('../adminScope');

const router = express.Router();
router.use(requireAuth, requirePasswordChanged);

const AUDIENCES = ['all', 'brand', 'department', 'selected'];

// Announcements sent to me
router.get('/mine', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT a.id, a.title, a.body, a.created_at, (r.read_at IS NOT NULL) AS is_read
     FROM announcement_recipients r
     JOIN announcements a ON a.id = r.announcement_id
     WHERE r.user_id = $1
     ORDER BY a.created_at DESC LIMIT 50`,
    [req.user.id]
  );
  res.json(rows);
});

router.post('/:id/read', async (req, res) => {
  const id = parseId(req.params.id);
  await pool.query(
    'UPDATE announcement_recipients SET read_at = COALESCE(read_at, NOW()) WHERE announcement_id = $1 AND user_id = $2',
    [id, req.user.id]
  );
  res.json({ success: true });
});

// Everything sent, with read counts (admins only)
router.get('/manage', async (req, res) => {
  if (!canRunAdmin(req.user)) return res.status(403).json({ error: 'Not allowed' });
  const { rows } = await pool.query(
    `SELECT a.id, a.title, a.audience, a.department, a.created_at, b.name AS brand_name,
            COUNT(r.user_id) AS recipients, COUNT(r.read_at) AS read_count
     FROM announcements a
     LEFT JOIN brands b ON b.id = a.brand_id
     LEFT JOIN announcement_recipients r ON r.announcement_id = a.id
     GROUP BY a.id, b.name
     ORDER BY a.created_at DESC LIMIT 50`
  );
  res.json(rows);
});

// Publish to a group. Recipients are stored so each person's read status can be tracked.
router.post('/', async (req, res) => {
  if (!canRunAdmin(req.user)) {
    return res.status(403).json({ error: 'Only the Secretary, General Manager, or CEO can publish announcements' });
  }

  const b = req.body;
  const title = String(b.title || '').trim();
  const body = String(b.body || '').trim();
  const audience = b.audience;
  const brandId = b.brand_id ? parseId(b.brand_id) : null;
  const department = String(b.department || '').trim() || null;
  const selected = (Array.isArray(b.user_ids) ? b.user_ids : []).map(parseId).filter(Boolean);

  if (!title || !body) return res.status(400).json({ error: 'Title and message are required' });
  if (!AUDIENCES.includes(audience)) return res.status(400).json({ error: 'Choose who should receive this' });
  if (audience === 'brand' && !brandId) return res.status(400).json({ error: 'Choose a brand' });
  if (audience === 'department' && !department) return res.status(400).json({ error: 'Enter a department' });
  if (audience === 'selected' && !selected.length) return res.status(400).json({ error: 'Choose at least one person' });
  if (brandId && !(await monitorBrandIds(req.user)).includes(brandId)) {
    return res.status(403).json({ error: 'You do not monitor this brand' });
  }

  let sql;
  let params = [];
  if (audience === 'all') {
    sql = 'SELECT id FROM users WHERE active = TRUE';
  } else if (audience === 'brand') {
    sql = `SELECT u.id FROM users u JOIN user_brand_assignments a ON a.user_id = u.id
           WHERE u.active = TRUE AND a.brand_id = $1`;
    params = [brandId];
  } else if (audience === 'department') {
    sql = 'SELECT id FROM users WHERE active = TRUE AND department = $1';
    params = [department];
  } else {
    sql = 'SELECT id FROM users WHERE active = TRUE AND id = ANY($1::int[])';
    params = [selected];
  }

  const { rows: recipients } = await pool.query(sql, params);
  if (!recipients.length) return res.status(400).json({ error: 'No active staff match that choice' });

  await withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO announcements (title, body, audience, brand_id, department, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [title, body, audience, audience === 'brand' ? brandId : null,
       audience === 'department' ? department : null, req.user.id]
    );
    for (const r of recipients) {
      await client.query(
        'INSERT INTO announcement_recipients (announcement_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [rows[0].id, r.id]
      );
    }
    await audit(client, req.user.id, 'announcement_published', 'announcement', rows[0].id,
      { audience, recipients: recipients.length });
  });

  res.status(201).json({ success: true, recipients: recipients.length });
});

module.exports = router;