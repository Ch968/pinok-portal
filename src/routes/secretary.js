const express = require('express');
const { pool, withTransaction } = require('../db');
const { audit } = require('../audit');
const { requireAuth, requirePasswordChanged } = require('../auth');
const { localDate } = require('../scope');
const { canRunAdmin, monitorBrandIds, parseId, DATE_RE } = require('../adminScope');

const router = express.Router();
const TZ = process.env.LOCAL_TIMEZONE || 'Africa/Lagos';
const VISIT_STATUSES = ['scheduled', 'arrived', 'completed', 'cancelled'];
const DECISION_STATUSES = ['open', 'in_progress', 'done'];

router.use(requireAuth, requirePasswordChanged);
router.use((req, res, next) => {
  if (!canRunAdmin(req.user)) {
    return res.status(403).json({ error: 'Only the Secretary, General Manager, or CEO can use this area' });
  }
  next();
});

// Names only, for choosing attendees and hosts. No contact details.
router.get('/people', async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, full_name, department FROM users WHERE active = TRUE ORDER BY full_name'
  );
  res.json(rows);
});

// Secretary dashboard for one day
router.get('/overview', async (req, res) => {
  const date = DATE_RE.test(req.query.date) ? req.query.date : localDate();
  const brandIds = await monitorBrandIds(req.user);
  if (!brandIds.length) {
    return res.json({
      date, brands: [], pending: null,
      message: 'No brands are assigned to you yet. Ask the CEO to assign the brands you monitor.'
    });
  }

  const { rows: brands } = await pool.query(
    `SELECT b.id, b.name,
       (SELECT COUNT(*) FROM user_brand_assignments a JOIN users u ON u.id = a.user_id
          WHERE a.brand_id = b.id AND u.active) AS staff_count,
       (SELECT COUNT(*) FROM attendance_records r JOIN users u ON u.id = r.user_id
          WHERE r.brand_id = b.id AND r.work_date = $2 AND u.active) AS checked_in,
       (SELECT COUNT(*) FROM daily_reports r JOIN users u ON u.id = r.user_id
          WHERE r.brand_id = b.id AND r.report_date = $2 AND u.active) AS reports_in
     FROM brands b WHERE b.id = ANY($1::int[]) ORDER BY b.name`,
    [brandIds, date]
  );

  const { rows: [pending] } = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM attendance_requests WHERE brand_id = ANY($1::int[]) AND status = 'pending') AS attendance_requests,
       (SELECT COUNT(*) FROM leave_requests WHERE status = 'pending') AS leave_requests,
       (SELECT COUNT(*) FROM tasks WHERE brand_id = ANY($1::int[]) AND status <> 'completed' AND due_date < $2::date) AS overdue_tasks`,
    [brandIds, date]
  );

  res.json({
    date,
    brands: brands.map(b => ({
      id: b.id,
      name: b.name,
      staff: Number(b.staff_count),
      checked_in: Number(b.checked_in),
      missing_checkin: Math.max(0, Number(b.staff_count) - Number(b.checked_in)),
      reports_in: Number(b.reports_in),
      missing_reports: Math.max(0, Number(b.staff_count) - Number(b.reports_in))
    })),
    pending: {
      attendance_requests: Number(pending.attendance_requests),
      leave_requests: Number(pending.leave_requests),
      overdue_tasks: Number(pending.overdue_tasks)
    }
  });
});

// ---------- MEETINGS ----------

router.get('/meetings', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT m.id, m.title, m.meeting_at, m.location, m.status, b.name AS brand_name,
            (m.minutes IS NOT NULL AND m.minutes <> '') AS has_minutes
     FROM meetings m LEFT JOIN brands b ON b.id = m.brand_id
     ORDER BY m.meeting_at DESC LIMIT 100`
  );
  res.json(rows);
});

router.post('/meetings', async (req, res) => {
  const b = req.body;
  const title = String(b.title || '').trim();
  const when = b.meeting_at ? new Date(b.meeting_at) : null;
  const brandId = b.brand_id ? parseId(b.brand_id) : null;
  const attendees = [...new Set((Array.isArray(b.attendee_ids) ? b.attendee_ids : []).map(parseId).filter(Boolean))];

  if (!title) return res.status(400).json({ error: 'Meeting title is required' });
  if (!when || isNaN(when)) return res.status(400).json({ error: 'Choose a valid date and time' });
  if (brandId && !(await monitorBrandIds(req.user)).includes(brandId)) {
    return res.status(403).json({ error: 'You do not monitor this brand' });
  }

  const meeting = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO meetings (title, meeting_at, location, brand_id, created_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, title, meeting_at`,
      [title, when, b.location || null, brandId, req.user.id]
    );
    for (const uid of attendees) {
      await client.query('INSERT INTO meeting_attendees (meeting_id, user_id) VALUES ($1, $2)', [rows[0].id, uid]);
    }
    await audit(client, req.user.id, 'meeting_created', 'meeting', rows[0].id, { attendees: attendees.length });
    return rows[0];
  });
  res.status(201).json(meeting);
});

router.get('/meetings/:id', async (req, res) => {
  const id = parseId(req.params.id);
  const { rows } = await pool.query(
    'SELECT id, title, meeting_at, location, status, minutes, minutes_recorded_at FROM meetings WHERE id = $1',
    [id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Meeting not found' });

  const { rows: attendees } = await pool.query(
    `SELECT u.id, u.full_name, a.attended
     FROM meeting_attendees a JOIN users u ON u.id = a.user_id
     WHERE a.meeting_id = $1 ORDER BY u.full_name`,
    [id]
  );
  const { rows: decisions } = await pool.query(
    `SELECT d.id, d.description, d.status, to_char(d.deadline, 'YYYY-MM-DD') AS deadline,
            u.full_name AS responsible
     FROM meeting_decisions d LEFT JOIN users u ON u.id = d.responsible_user_id
     WHERE d.meeting_id = $1 ORDER BY d.id`,
    [id]
  );
  res.json({ ...rows[0], attendees, decisions });
});

// Saves minutes and marks who attended. Minutes cannot be blank.
router.post('/meetings/:id/minutes', async (req, res) => {
  const id = parseId(req.params.id);
  const minutes = String(req.body.minutes || '').trim();
  const attendedIds = (Array.isArray(req.body.attended_ids) ? req.body.attended_ids : [])
    .map(parseId).filter(Boolean);

  if (minutes.length < 20) return res.status(400).json({ error: 'Minutes must be at least 20 characters' });

  const saved = await withTransaction(async (client) => {
    const { rowCount } = await client.query(
      `UPDATE meetings SET minutes = $2, minutes_recorded_by = $3, minutes_recorded_at = NOW(), status = 'held'
       WHERE id = $1`,
      [id, minutes, req.user.id]
    );
    if (!rowCount) return false;
    await client.query(
      'UPDATE meeting_attendees SET attended = (user_id = ANY($2::int[])) WHERE meeting_id = $1',
      [id, attendedIds]
    );
    await audit(client, req.user.id, 'minutes_recorded', 'meeting', id, { attended: attendedIds.length });
    return true;
  });
  if (!saved) return res.status(404).json({ error: 'Meeting not found' });
  res.json({ success: true });
});

router.post('/meetings/:id/decisions', async (req, res) => {
  const id = parseId(req.params.id);
  const description = String(req.body.description || '').trim();
  const responsible = parseId(req.body.responsible_user_id);
  const deadline = DATE_RE.test(req.body.deadline) ? req.body.deadline : null;

  if (!description) return res.status(400).json({ error: 'Describe the decision or instruction' });

  const { rows } = await pool.query(
    `INSERT INTO meeting_decisions (meeting_id, description, responsible_user_id, deadline)
     SELECT id, $2, $3, $4 FROM meetings WHERE id = $1
     RETURNING id`,
    [id, description, responsible, deadline]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Meeting not found' });

  await audit(null, req.user.id, 'decision_added', 'meeting', id, { decision_id: rows[0].id });
  res.status(201).json(rows[0]);
});

router.patch('/decisions/:id', async (req, res) => {
  const id = parseId(req.params.id);
  const status = req.body.status;
  if (!DECISION_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });

  const { rows } = await pool.query(
    'UPDATE meeting_decisions SET status = $2, updated_at = NOW() WHERE id = $1 RETURNING id',
    [id, status]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Decision not found' });

  await audit(null, req.user.id, 'decision_updated', 'meeting_decision', id, { status });
  res.json({ success: true });
});

// ---------- VISITORS ----------

router.get('/visitors', async (req, res) => {
  const date = DATE_RE.test(req.query.date) ? req.query.date : localDate();
  const { rows } = await pool.query(
    `SELECT v.id, v.visitor_name, v.contact, v.purpose, v.status, v.remarks,
            to_char(v.visit_at AT TIME ZONE $2, 'HH24:MI') AS visit_time,
            u.full_name AS host, b.name AS brand_name
     FROM visitors v
     LEFT JOIN users u ON u.id = v.host_user_id
     LEFT JOIN brands b ON b.id = v.brand_id
     WHERE (v.visit_at AT TIME ZONE $2)::date = $1::date
     ORDER BY v.visit_at`,
    [date, TZ]
  );
  res.json({ date, visitors: rows });
});

router.post('/visitors', async (req, res) => {
  const b = req.body;
  const name = String(b.visitor_name || '').trim();
  const purpose = String(b.purpose || '').trim();
  const when = b.visit_at ? new Date(b.visit_at) : null;
  const host = parseId(b.host_user_id);
  const brandId = b.brand_id ? parseId(b.brand_id) : null;

  if (!name || !purpose) return res.status(400).json({ error: 'Visitor name and purpose are required' });
  if (!when || isNaN(when)) return res.status(400).json({ error: 'Choose a valid visit date and time' });
  if (brandId && !(await monitorBrandIds(req.user)).includes(brandId)) {
    return res.status(403).json({ error: 'You do not monitor this brand' });
  }

  const { rows } = await pool.query(
    `INSERT INTO visitors (visitor_name, contact, purpose, host_user_id, brand_id, visit_at, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [name, b.contact || null, purpose, host, brandId, when, req.user.id]
  );
  await audit(null, req.user.id, 'visitor_recorded', 'visitor', rows[0].id, { purpose });
  res.status(201).json(rows[0]);
});

router.patch('/visitors/:id', async (req, res) => {
  const id = parseId(req.params.id);
  const status = req.body.status;
  if (!VISIT_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const remarks = req.body.remarks ? String(req.body.remarks).trim() : null;

  const { rows } = await pool.query(
    `UPDATE visitors SET status = $2, remarks = COALESCE($3, remarks), updated_at = NOW()
     WHERE id = $1 RETURNING id, status`,
    [id, status, remarks]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Visitor not found' });

  await audit(null, req.user.id, 'visitor_updated', 'visitor', id, { status });
  res.json(rows[0]);
});

module.exports = router;