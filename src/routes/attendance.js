const express = require('express');
const { pool, withTransaction } = require('../db');
const { audit } = require('../audit');
const { requireAuth, requirePasswordChanged } = require('../auth');
const {
  localDate, localHour, LATE_AFTER_HOUR,
  isMember, canManageBrand, parseBrandId
} = require('../scope');

const router = express.Router();
router.use(requireAuth, requirePasswordChanged);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REQUEST_TYPES = ['explanation', 'correction'];

// My records for today, and the brands I can check in to
router.get('/today', async (req, res) => {
  const today = localDate();
  const { rows: records } = await pool.query(
    `SELECT a.id, a.brand_id, b.name AS brand_name, a.check_in, a.check_out, a.status
     FROM attendance_records a JOIN brands b ON b.id = a.brand_id
     WHERE a.user_id = $1 AND a.work_date = $2
     ORDER BY b.name`,
    [req.user.id, today]
  );
  const { rows: brands } = await pool.query(
    `SELECT b.id, b.name FROM user_brand_assignments a
     JOIN brands b ON b.id = a.brand_id
     WHERE a.user_id = $1 ORDER BY b.name`,
    [req.user.id]
  );
  res.json({ today, records, brands });
});

router.post('/check-in', async (req, res) => {
  const brandId = parseBrandId(req.body.brand_id);
  if (!brandId) return res.status(400).json({ error: 'Choose a brand' });
  if (!(await isMember(req.user.id, brandId))) {
    return res.status(403).json({ error: 'You are not assigned to this brand' });
  }

  const now = new Date();
  const status = localHour(now) >= LATE_AFTER_HOUR ? 'late' : 'present';
  try {
    const { rows } = await pool.query(
      `INSERT INTO attendance_records (user_id, brand_id, work_date, check_in, status)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, brand_id, check_in, status`,
      [req.user.id, brandId, localDate(now), now, status]
    );
    await audit(null, req.user.id, 'check_in', 'attendance', rows[0].id, { brand_id: brandId, status });
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'You have already checked in to this brand today' });
    }
    throw err;
  }
});

router.post('/check-out', async (req, res) => {
  const brandId = parseBrandId(req.body.brand_id);
  if (!brandId) return res.status(400).json({ error: 'Choose a brand' });

  const now = new Date();
  const { rows } = await pool.query(
    `UPDATE attendance_records SET check_out = $4
     WHERE user_id = $1 AND brand_id = $2 AND work_date = $3 AND check_out IS NULL
     RETURNING id, brand_id, check_in, check_out, status`,
    [req.user.id, brandId, localDate(now), now]
  );
  if (!rows[0]) return res.status(400).json({ error: 'No open check-in found for this brand today' });

  await audit(null, req.user.id, 'check_out', 'attendance', rows[0].id, { brand_id: brandId });
  res.json(rows[0]);
});

// My history for the last 30 days, or a range I choose
router.get('/mine', async (req, res) => {
  const to = DATE_RE.test(req.query.to) ? req.query.to : localDate();
  const from = DATE_RE.test(req.query.from)
    ? req.query.from
    : localDate(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));

  const { rows } = await pool.query(
    `SELECT a.id, b.name AS brand_name, to_char(a.work_date, 'YYYY-MM-DD') AS work_date,
            a.check_in, a.check_out, a.status
     FROM attendance_records a JOIN brands b ON b.id = a.brand_id
     WHERE a.user_id = $1 AND a.work_date BETWEEN $2 AND $3
     ORDER BY a.work_date DESC, b.name`,
    [req.user.id, from, to]
  );
  res.json(rows);
});

// Staff ask for an explanation (late or absent) or a correction (wrong times)
router.post('/requests', async (req, res) => {
  const b = req.body;
  const brandId = parseBrandId(b.brand_id);
  const workDate = String(b.work_date || '');
  const reason = String(b.reason || '').trim();

  if (!brandId || !DATE_RE.test(workDate)) return res.status(400).json({ error: 'Choose a brand and a valid date' });
  if (!REQUEST_TYPES.includes(b.request_type)) return res.status(400).json({ error: 'Invalid request type' });
  if (reason.length < 10) return res.status(400).json({ error: 'Please give a reason (at least 10 characters)' });
  if (b.request_type === 'correction' && !b.requested_check_in) {
    return res.status(400).json({ error: 'For a correction, enter the correct check-in time' });
  }
  if (workDate > localDate()) return res.status(400).json({ error: 'You cannot request for a future date' });
  if (!(await isMember(req.user.id, brandId))) {
    return res.status(403).json({ error: 'You are not assigned to this brand' });
  }

  const { rows } = await pool.query(
    `INSERT INTO attendance_requests
       (user_id, brand_id, work_date, request_type, reason, requested_check_in, requested_check_out)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, status`,
    [req.user.id, brandId, workDate, b.request_type, reason,
     b.requested_check_in || null, b.requested_check_out || null]
  );
  await audit(null, req.user.id, 'attendance_request_created', 'attendance_request', rows[0].id,
    { request_type: b.request_type, work_date: workDate });
  res.status(201).json(rows[0]);
});

router.get('/requests/mine', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.id, b.name AS brand_name, to_char(r.work_date, 'YYYY-MM-DD') AS work_date,
            r.request_type, r.reason, r.status, r.decision_note
     FROM attendance_requests r JOIN brands b ON b.id = r.brand_id
     WHERE r.user_id = $1
     ORDER BY r.created_at DESC LIMIT 50`,
    [req.user.id]
  );
  res.json(rows);
});

// Pending requests for brands I manage
router.get('/requests/to-review', async (req, res) => {
  const { managedBrandIds } = require('../scope');
  const brandIds = await managedBrandIds(req.user);
  if (!brandIds.length) return res.json([]);

  const { rows } = await pool.query(
    `SELECT r.id, u.full_name, b.name AS brand_name, to_char(r.work_date, 'YYYY-MM-DD') AS work_date,
            r.request_type, r.reason, r.requested_check_in, r.requested_check_out
     FROM attendance_requests r
     JOIN users u ON u.id = r.user_id
     JOIN brands b ON b.id = r.brand_id
     WHERE r.brand_id = ANY($1::int[]) AND r.status = 'pending'
     ORDER BY r.created_at`,
    [brandIds]
  );
  res.json(rows);
});

// Approve or reject a request. Approved corrections update the attendance record.
router.post('/requests/:id/decide', async (req, res) => {
  const decision = req.body.decision;
  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ error: 'Decision must be approved or rejected' });
  }
  const note = String(req.body.note || '').trim() || null;

  const { rows } = await pool.query(
    `SELECT id, user_id, brand_id, to_char(work_date, 'YYYY-MM-DD') AS work_date,
            request_type, requested_check_in, requested_check_out, status
     FROM attendance_requests WHERE id = $1`,
    [req.params.id]
  );
  const request = rows[0];
  if (!request) return res.status(404).json({ error: 'Request not found' });
  if (request.status !== 'pending') return res.status(400).json({ error: 'This request has already been decided' });
  if (!(await canManageBrand(req.user, request.brand_id))) {
    return res.status(403).json({ error: 'You can only decide requests for brands you manage' });
  }

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE attendance_requests
       SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4
       WHERE id = $1`,
      [request.id, decision, req.user.id, note]
    );

    if (decision === 'approved' && request.request_type === 'correction') {
      await client.query(
        `INSERT INTO attendance_records (user_id, brand_id, work_date, check_in, check_out, status)
         VALUES ($1, $2, $3, $4, $5, 'present')
         ON CONFLICT (user_id, brand_id, work_date) DO UPDATE SET
           check_in = EXCLUDED.check_in,
           check_out = COALESCE(EXCLUDED.check_out, attendance_records.check_out)`,
        [request.user_id, request.brand_id, request.work_date,
         request.requested_check_in, request.requested_check_out]
      );
    }

    await audit(client, req.user.id, `attendance_request_${decision}`, 'attendance_request', request.id, { note });
  });

  res.json({ success: true });
});

// Staff in a brand with no attendance record for a date
router.get('/missing', async (req, res) => {
  const brandId = parseBrandId(req.query.brand_id);
  const date = DATE_RE.test(req.query.date) ? req.query.date : localDate();
  if (!brandId) return res.status(400).json({ error: 'Choose a brand' });
  if (!(await canManageBrand(req.user, brandId))) {
    return res.status(403).json({ error: 'You can only view brands you manage' });
  }

  const { rows } = await pool.query(
    `SELECT u.id, u.full_name
     FROM user_brand_assignments a JOIN users u ON u.id = a.user_id
     WHERE a.brand_id = $1 AND u.active = TRUE
       AND NOT EXISTS (
         SELECT 1 FROM attendance_records r
         WHERE r.user_id = u.id AND r.brand_id = $1 AND r.work_date = $2
       )
     ORDER BY u.full_name`,
    [brandId, date]
  );
  res.json({ date, missing: rows });
});

// Weekly or monthly summary per person for one brand
router.get('/summary', async (req, res) => {
  const brandId = parseBrandId(req.query.brand_id);
  const to = DATE_RE.test(req.query.to) ? req.query.to : localDate();
  const from = DATE_RE.test(req.query.from) ? req.query.from : to;
  if (!brandId) return res.status(400).json({ error: 'Choose a brand' });
  if (!(await canManageBrand(req.user, brandId))) {
    return res.status(403).json({ error: 'You can only view brands you manage' });
  }

  const { rows } = await pool.query(
    `SELECT u.id, u.full_name,
            COUNT(r.id) AS days_checked_in,
            COUNT(r.id) FILTER (WHERE r.status = 'late') AS late_days,
            COUNT(r.id) FILTER (WHERE r.check_out IS NULL) AS missing_checkout
     FROM user_brand_assignments a
     JOIN users u ON u.id = a.user_id
     LEFT JOIN attendance_records r
       ON r.user_id = u.id AND r.brand_id = a.brand_id AND r.work_date BETWEEN $2 AND $3
     WHERE a.brand_id = $1 AND u.active = TRUE
     GROUP BY u.id, u.full_name
     ORDER BY u.full_name`,
    [brandId, from, to]
  );
  res.json({ from, to, rows });
});

module.exports = router;