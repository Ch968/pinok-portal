const express = require('express');
const { pool } = require('../db');
const { audit } = require('../audit');
const { requireAuth, requirePasswordChanged } = require('../auth');
const { isGroupWide, managerBrandIds, parseId, DATE_RE } = require('../adminScope');

const router = express.Router();
router.use(requireAuth, requirePasswordChanged);

// Staff request leave
router.post('/', async (req, res) => {
  const b = req.body;
  const type = String(b.leave_type || '').trim();
  const reason = String(b.reason || '').trim();

  if (!type) return res.status(400).json({ error: 'Choose the type of leave' });
  if (!DATE_RE.test(b.start_date) || !DATE_RE.test(b.end_date)) {
    return res.status(400).json({ error: 'Choose a start and end date' });
  }
  if (b.end_date < b.start_date) return res.status(400).json({ error: 'The end date cannot be before the start date' });
  if (reason.length < 10) return res.status(400).json({ error: 'Please give a reason (at least 10 characters)' });

  const { rows } = await pool.query(
    `INSERT INTO leave_requests (user_id, leave_type, start_date, end_date, reason)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [req.user.id, type, b.start_date, b.end_date, reason]
  );
  await audit(null, req.user.id, 'leave_requested', 'leave_request', rows[0].id, { leave_type: type });
  res.status(201).json(rows[0]);
});

router.get('/mine', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, leave_type, to_char(start_date, 'YYYY-MM-DD') AS start_date,
            to_char(end_date, 'YYYY-MM-DD') AS end_date, reason, status, decision_note
     FROM leave_requests WHERE user_id = $1
     ORDER BY created_at DESC LIMIT 50`,
    [req.user.id]
  );
  res.json(rows);
});

// Pending leave I can approve: everything for CEO/GM, or for staff in brands I manage
router.get('/to-review', async (req, res) => {
  const base = `SELECT l.id, u.full_name, l.leave_type,
                       to_char(l.start_date, 'YYYY-MM-DD') AS start_date,
                       to_char(l.end_date, 'YYYY-MM-DD') AS end_date, l.reason
                FROM leave_requests l JOIN users u ON u.id = l.user_id
                WHERE l.status = 'pending'`;

  if (isGroupWide(req.user)) {
    const { rows } = await pool.query(`${base} ORDER BY l.created_at`);
    return res.json(rows);
  }

  const brands = await managerBrandIds(req.user);
  if (!brands.length) return res.json([]);
  const { rows } = await pool.query(
    `${base} AND l.user_id IN (SELECT user_id FROM user_brand_assignments WHERE brand_id = ANY($1::int[]))
     ORDER BY l.created_at`,
    [brands]
  );
  res.json(rows);
});

router.post('/:id/decide', async (req, res) => {
  const id = parseId(req.params.id);
  const decision = req.body.decision;
  const note = String(req.body.note || '').trim() || null;

  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ error: 'Decision must be approved or rejected' });
  }

  const { rows } = await pool.query('SELECT id, user_id, status FROM leave_requests WHERE id = $1', [id]);
  const leave = rows[0];
  if (!leave) return res.status(404).json({ error: 'Leave request not found' });
  if (leave.status !== 'pending') return res.status(400).json({ error: 'This request has already been decided' });
  if (leave.user_id === req.user.id) return res.status(403).json({ error: 'You cannot approve your own leave' });

  if (!isGroupWide(req.user)) {
    const brands = await managerBrandIds(req.user);
    const { rowCount } = await pool.query(
      'SELECT 1 FROM user_brand_assignments WHERE user_id = $1 AND brand_id = ANY($2::int[])',
      [leave.user_id, brands]
    );
    if (!rowCount) return res.status(403).json({ error: 'You can only decide leave for staff in brands you manage' });
  }

  await pool.query(
    `UPDATE leave_requests SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4
     WHERE id = $1`,
    [id, decision, req.user.id, note]
  );
  await audit(null, req.user.id, `leave_${decision}`, 'leave_request', id, { note });
  res.json({ success: true });
});

module.exports = router;