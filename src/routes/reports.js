const express = require('express');
const { pool } = require('../db');
const { audit } = require('../audit');
const { requireAuth, requirePasswordChanged } = require('../auth');
const {
  localDate, isMember, canManageBrand, managedBrandIds, parseBrandId
} = require('../scope');

const router = express.Router();
router.use(requireAuth, requirePasswordChanged);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Submit my report for one brand and day. Resubmitting before review updates it.
router.post('/', async (req, res) => {
  const b = req.body;
  const brandId = parseBrandId(b.brand_id);
  const reportDate = DATE_RE.test(b.report_date) ? b.report_date : localDate();
  const tasksDone = String(b.tasks_done || '').trim();

  if (!brandId) return res.status(400).json({ error: 'Choose a brand' });
  if (tasksDone.length < 10) {
    return res.status(400).json({ error: 'Describe the work you completed (at least 10 characters)' });
  }
  if (reportDate > localDate()) return res.status(400).json({ error: 'You cannot submit a report for a future date' });
  if (!(await isMember(req.user.id, brandId))) {
    return res.status(403).json({ error: 'You are not assigned to this brand' });
  }

  const { rows: existing } = await pool.query(
    'SELECT id, status FROM daily_reports WHERE user_id = $1 AND brand_id = $2 AND report_date = $3',
    [req.user.id, brandId, reportDate]
  );
  if (existing[0] && existing[0].status === 'reviewed') {
    return res.status(409).json({ error: 'This report has been reviewed and can no longer be changed' });
  }

  const { rows } = await pool.query(
    `INSERT INTO daily_reports (user_id, brand_id, report_date, tasks_done, work_not_done, challenges, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'submitted')
     ON CONFLICT (user_id, brand_id, report_date) DO UPDATE SET
       tasks_done = EXCLUDED.tasks_done,
       work_not_done = EXCLUDED.work_not_done,
       challenges = EXCLUDED.challenges,
       status = 'submitted',
       updated_at = NOW()
     RETURNING id, status`,
    [req.user.id, brandId, reportDate, tasksDone, b.work_not_done || null, b.challenges || null]
  );

  await audit(null, req.user.id, existing[0] ? 'report_updated' : 'report_submitted',
    'daily_report', rows[0].id, { brand_id: brandId, report_date: reportDate });
  res.status(existing[0] ? 200 : 201).json(rows[0]);
});

// My recent reports, including manager comments
router.get('/mine', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.id, b.name AS brand_name, to_char(r.report_date, 'YYYY-MM-DD') AS report_date,
            r.tasks_done, r.work_not_done, r.challenges, r.status, r.manager_comment
     FROM daily_reports r JOIN brands b ON b.id = r.brand_id
     WHERE r.user_id = $1
     ORDER BY r.report_date DESC, b.name
     LIMIT 60`,
    [req.user.id]
  );
  res.json(rows);
});

// Reports for brands I manage on one date
router.get('/review', async (req, res) => {
  const date = DATE_RE.test(req.query.date) ? req.query.date : localDate();
  const brandIds = await managedBrandIds(req.user);
  const filter = parseBrandId(req.query.brand_id);
  const ids = filter ? brandIds.filter(id => id === filter) : brandIds;
  if (!ids.length) return res.json({ date, reports: [] });

  const { rows } = await pool.query(
    `SELECT r.id, u.full_name, b.name AS brand_name, to_char(r.report_date, 'YYYY-MM-DD') AS report_date,
            r.tasks_done, r.work_not_done, r.challenges, r.status, r.manager_comment
     FROM daily_reports r
     JOIN users u ON u.id = r.user_id
     JOIN brands b ON b.id = r.brand_id
     WHERE r.brand_id = ANY($1::int[]) AND r.report_date = $2
     ORDER BY u.full_name`,
    [ids, date]
  );
  res.json({ date, reports: rows });
});

// Staff in a brand who have not submitted a report for a date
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
         SELECT 1 FROM daily_reports r
         WHERE r.user_id = u.id AND r.brand_id = $1 AND r.report_date = $2
       )
     ORDER BY u.full_name`,
    [brandId, date]
  );
  res.json({ date, missing: rows });
});

// Manager action: comment, request correction, or mark reviewed
router.post('/:id/review', async (req, res) => {
  const action = req.body.action;
  const comment = String(req.body.comment || '').trim() || null;

  if (!['comment', 'request_correction', 'mark_reviewed'].includes(action)) {
    return res.status(400).json({ error: 'Invalid action' });
  }
  if (action === 'request_correction' && !comment) {
    return res.status(400).json({ error: 'Explain what needs correcting' });
  }

  const { rows } = await pool.query(
    'SELECT id, brand_id, status FROM daily_reports WHERE id = $1',
    [req.params.id]
  );
  const report = rows[0];
  if (!report) return res.status(404).json({ error: 'Report not found' });
  if (!(await canManageBrand(req.user, report.brand_id))) {
    return res.status(403).json({ error: 'You can only review reports for brands you manage' });
  }

  const newStatus = action === 'request_correction' ? 'correction_requested'
    : action === 'mark_reviewed' ? 'reviewed'
    : report.status;

  await pool.query(
    `UPDATE daily_reports
     SET status = $2,
         manager_comment = COALESCE($3, manager_comment),
         reviewed_by = $4,
         reviewed_at = NOW(),
         updated_at = NOW()
     WHERE id = $1`,
    [report.id, newStatus, comment, req.user.id]
  );

  await audit(null, req.user.id, `report_${action}`, 'daily_report', report.id, { comment });
  res.json({ success: true, status: newStatus });
});

module.exports = router;