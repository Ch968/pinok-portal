const express = require('express');
const { pool } = require('../db');
const { audit } = require('../audit');
const { requireAuth, requirePasswordChanged, isGroupWide } = require('../auth');
const { localDate, localHour, LATE_AFTER_HOUR } = require('../scope');
const {
  isSecretary, isAccountant, monitorBrandIds, managerBrandIds, parseId, DATE_RE
} = require('../adminScope');
const { REPORT_TYPES, performanceFor, buildReport } = require('../reportData');
const { toPdf, toXlsx } = require('../exporter');

const router = express.Router();
router.use(requireAuth, requirePasswordChanged);

// ---------- helpers ----------
const shiftDate = (date, days) => {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const isWeekday = date => {
  const day = new Date(date + 'T12:00:00Z').getUTCDay();
  return day !== 0 && day !== 6;
};

// Date range from the query. Defaults to the start of this month until today.
function rangeFrom(query) {
  const to = DATE_RE.test(query.to) ? query.to : localDate();
  const from = DATE_RE.test(query.from) ? query.from : localDate().slice(0, 8) + '01';
  return { from, to, valid: from <= to };
}

async function allBrandIds() {
  const { rows } = await pool.query('SELECT id FROM brands');
  return rows.map(r => r.id);
}

// Which brands a person may see for each kind of data
async function scopeFor(user, kind) {
  if (isGroupWide(user)) return allBrandIds();
  if (kind === 'finance' && isAccountant(user)) return allBrandIds();
  if (kind === 'ops' && isSecretary(user)) return monitorBrandIds(user);
  return managerBrandIds(user);
}

// ---------- alerts for one person ----------
async function alertsFor(user) {
  const alerts = [];
  const today = localDate();
  const yesterday = shiftDate(today, -1);
  const hour = localHour();
  const groupWide = isGroupWide(user);
  const managed = await managerBrandIds(user);
  const watched = isSecretary(user) ? await monitorBrandIds(user) : managed;
  const reviewIds = groupWide ? await allBrandIds() : managed;
  const finApprover = ['ceo', 'general_manager', 'accountant'].includes(user.group_role);
  const finPayer = ['ceo', 'accountant'].includes(user.group_role);

  // Items about this person
  const { rows: [m] } = await pool.query(`
    SELECT
      EXISTS (SELECT 1 FROM user_brand_assignments WHERE user_id = $1) AS has_brands,
      NOT EXISTS (SELECT 1 FROM attendance_records WHERE user_id = $1 AND work_date = $2::date) AS no_checkin_today,
      (SELECT COUNT(*)::int FROM tasks t JOIN task_assignees ta ON ta.task_id = t.id
        WHERE ta.user_id = $1 AND t.status <> 'completed' AND t.due_date < $2::date) AS overdue,
      (SELECT COUNT(*)::int FROM tasks t JOIN task_assignees ta ON ta.task_id = t.id
        WHERE ta.user_id = $1 AND t.status <> 'completed'
          AND t.due_date BETWEEN $2::date AND ($2::date + 2)) AS due_soon,
      (SELECT COUNT(*)::int FROM daily_reports
        WHERE user_id = $1 AND status = 'correction_requested') AS report_corrections,
      (SELECT COUNT(*)::int FROM attendance_requests
        WHERE user_id = $1 AND status <> 'pending' AND decided_at > NOW() - INTERVAL '7 days') AS decided_requests,
      (SELECT COUNT(*)::int FROM leave_requests
        WHERE user_id = $1 AND status <> 'pending' AND decided_at > NOW() - INTERVAL '7 days') AS decided_leave,
      (SELECT COUNT(*)::int FROM announcement_recipients
        WHERE user_id = $1 AND read_at IS NULL) AS unread_announcements,
      (SELECT COUNT(*)::int FROM meeting_attendees ma JOIN meetings m ON m.id = ma.meeting_id
        WHERE ma.user_id = $1 AND m.status = 'scheduled'
          AND m.meeting_at BETWEEN NOW() AND NOW() + INTERVAL '2 days') AS meetings_soon
  `, [user.id, today]);

  if (m.has_brands && m.no_checkin_today && hour >= LATE_AFTER_HOUR && isWeekday(today)) {
    alerts.push({ level: 'warning', message: 'You have not checked in today.', link: 'operations.html' });
  }
  if (m.overdue) alerts.push({ level: 'urgent', message: `${m.overdue} of your task(s) are overdue.`, link: 'operations.html' });
  if (m.due_soon) alerts.push({ level: 'info', message: `${m.due_soon} task(s) are due in the next 2 days.`, link: 'operations.html' });
  if (m.report_corrections) alerts.push({ level: 'warning', message: `${m.report_corrections} daily report(s) need correcting.`, link: 'operations.html' });
  if (m.decided_requests) alerts.push({ level: 'info', message: `${m.decided_requests} attendance request(s) were decided in the last 7 days.`, link: 'operations.html' });
  if (m.decided_leave) alerts.push({ level: 'info', message: `${m.decided_leave} leave request(s) were decided in the last 7 days.`, link: 'admin.html' });
  if (m.unread_announcements) alerts.push({ level: 'info', message: `${m.unread_announcements} unread announcement(s).`, link: 'admin.html' });
  if (m.meetings_soon) alerts.push({ level: 'info', message: `${m.meetings_soon} meeting(s) in the next 2 days.`, link: 'admin.html' });

  if (isWeekday(yesterday)) {
    const { rows } = await pool.query(`
      SELECT DISTINCT b.name
      FROM attendance_records r JOIN brands b ON b.id = r.brand_id
      WHERE r.user_id = $1 AND r.work_date = $2::date
        AND NOT EXISTS (SELECT 1 FROM daily_reports d
          WHERE d.user_id = r.user_id AND d.brand_id = r.brand_id AND d.report_date = $2::date)`,
      [user.id, yesterday]);
    if (rows.length) {
      alerts.push({ level: 'warning', message: `Yesterday's report is missing for: ${rows.map(r => r.name).join(', ')}.`, link: 'operations.html' });
    }
  }

  // Staff gaps in the brands this person watches
  if (watched.length) {
    const { rows: [w] } = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM user_brand_assignments a JOIN users u ON u.id = a.user_id
          WHERE a.brand_id = ANY($1::int[]) AND u.active
            AND NOT EXISTS (SELECT 1 FROM attendance_records r
              WHERE r.user_id = a.user_id AND r.brand_id = a.brand_id AND r.work_date = $2::date)) AS no_checkin,
        (SELECT COUNT(*)::int FROM user_brand_assignments a JOIN users u ON u.id = a.user_id
          WHERE a.brand_id = ANY($1::int[]) AND u.active AND $3::boolean
            AND NOT EXISTS (SELECT 1 FROM daily_reports r
              WHERE r.user_id = a.user_id AND r.brand_id = a.brand_id AND r.report_date = $4::date)) AS no_report`,
      [watched, today, isWeekday(yesterday), yesterday]);

    if (hour >= LATE_AFTER_HOUR && isWeekday(today) && w.no_checkin) {
      alerts.push({ level: 'warning', message: `${w.no_checkin} staff-brand check-in(s) are missing today.`, link: 'admin.html' });
    }
    if (w.no_report) {
      alerts.push({ level: 'warning', message: `${w.no_report} daily report(s) are missing for ${yesterday}.`, link: 'admin.html' });
    }
  }

  // Things waiting for a decision or review
  if (reviewIds.length) {
    const { rows: [r] } = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM attendance_requests WHERE status = 'pending' AND brand_id = ANY($1::int[])) AS att_requests,
        (SELECT COUNT(*)::int FROM daily_reports WHERE status = 'submitted' AND brand_id = ANY($1::int[])) AS reports,
        (SELECT COUNT(*)::int FROM tasks WHERE status = 'under_review' AND brand_id = ANY($1::int[])) AS tasks_review,
        (SELECT COUNT(*)::int FROM tasks WHERE status <> 'completed' AND due_date < $2::date
          AND brand_id = ANY($1::int[])) AS tasks_overdue,
        (SELECT COUNT(*)::int FROM leave_requests l WHERE l.status = 'pending'
          AND ($3::boolean OR l.user_id IN (SELECT user_id FROM user_brand_assignments
                                            WHERE brand_id = ANY($1::int[])))) AS leave_pending`,
      [reviewIds, today, groupWide]);

    if (r.att_requests) alerts.push({ level: 'warning', message: `${r.att_requests} attendance request(s) need your decision.`, link: 'operations.html' });
    if (r.reports) alerts.push({ level: 'info', message: `${r.reports} daily report(s) are waiting for review.`, link: 'operations.html' });
    if (r.tasks_review) alerts.push({ level: 'info', message: `${r.tasks_review} task(s) are waiting for review.`, link: 'operations.html' });
    if (r.tasks_overdue) alerts.push({ level: 'warning', message: `${r.tasks_overdue} overdue task(s) in your brands.`, link: 'operations.html' });
    if (r.leave_pending) alerts.push({ level: 'warning', message: `${r.leave_pending} leave request(s) are waiting for approval.`, link: 'admin.html' });
  }

  // Finance approvals and reconciliation
  if (finApprover || finPayer) {
    const { rows: [f] } = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM expenses WHERE status = 'pending_approval') AS pending,
        (SELECT COUNT(*)::int FROM expenses WHERE status = 'approved' AND payment_status = 'unpaid') AS unpaid,
        (SELECT COUNT(*)::int FROM income_records WHERE status = 'recorded') AS income_unverified,
        (SELECT COUNT(*)::int FROM expenses e WHERE e.payment_status = 'paid'
          AND NOT EXISTS (SELECT 1 FROM reconciliations r
            WHERE r.record_type = 'expense' AND r.record_id = e.id)) AS unreconciled_exp,
        (SELECT COUNT(*)::int FROM income_records i WHERE i.status = 'verified'
          AND NOT EXISTS (SELECT 1 FROM reconciliations r
            WHERE r.record_type = 'income' AND r.record_id = i.id)) AS unreconciled_inc`);

    if (finApprover && f.pending) alerts.push({ level: 'warning', message: `${f.pending} expense(s) are waiting for approval.`, link: 'finance.html' });
    if (finPayer && f.unpaid) alerts.push({ level: 'warning', message: `${f.unpaid} approved expense(s) are waiting to be paid.`, link: 'finance.html' });
    if (finPayer && f.income_unverified) alerts.push({ level: 'info', message: `${f.income_unverified} income record(s) are waiting to be verified.`, link: 'finance.html' });
    if (finPayer && (f.unreconciled_exp + f.unreconciled_inc) > 0) {
      alerts.push({ level: 'info', message: `${f.unreconciled_exp + f.unreconciled_inc} item(s) are waiting to be reconciled.`, link: 'finance.html' });
    }
  }

  return alerts;
}

// ---------- ROUTES ----------

// What this person may open on the management page
router.get('/me', async (req, res) => {
  const user = req.user;
  const ops = await scopeFor(user, 'ops');
  const fin = await scopeFor(user, 'finance');
  const perf = await scopeFor(user, 'performance');
  const scopes = { ops, finance: fin, performance: perf };

  const export_types = Object.entries(REPORT_TYPES)
    .filter(([, spec]) => scopes[spec.kind].length > 0)
    .map(([key, spec]) => ({ key, label: spec.title }));

  res.json({
    group_wide: isGroupWide(user),
    can_dashboard: isGroupWide(user),
    can_audit: isGroupWide(user),
    can_performance: perf.length > 0,
    can_reports: export_types.length > 0,
    brand_ids: [...new Set([...ops, ...fin, ...perf])],
    export_types
  });
});

router.get('/alerts', async (req, res) => {
  res.json(await alertsFor(req.user));
});

// Group-wide dashboard for the CEO and General Manager
router.get('/dashboard', async (req, res) => {
  if (!isGroupWide(req.user)) {
    return res.status(403).json({ error: 'Only the CEO and General Manager can open the dashboard' });
  }

  const day = DATE_RE.test(req.query.date) ? req.query.date : localDate();
  const { from, to, valid } = rangeFrom(req.query);
  if (!valid) return res.status(400).json({ error: 'The end date cannot be before the start date' });

  const brandFilter = parseId(req.query.brand_id);
  const all = await allBrandIds();
  const ids = brandFilter ? all.filter(id => id === brandFilter) : all;
  const dept = String(req.query.department || '').trim() || null;
  if (!ids.length) return res.json({ date: day, from, to, empty: true });

  // Each row is one person in one brand
  const pairFilter = `
    FROM user_brand_assignments a
    JOIN users u ON u.id = a.user_id
    JOIN brands b ON b.id = a.brand_id
    WHERE a.brand_id = ANY($1::int[]) AND u.active
      AND ($2::text IS NULL OR u.department = $2::text)`;

  const [pairs, notIn, missing, pending, meetings, activity, announcements, perf] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS n ${pairFilter}`, [ids, dept]),
    pool.query(`
      SELECT u.full_name, b.name AS brand_name, COALESCE(u.department, '') AS department
      ${pairFilter}
        AND NOT EXISTS (SELECT 1 FROM attendance_records r
          WHERE r.user_id = a.user_id AND r.brand_id = a.brand_id AND r.work_date = $3::date)
      ORDER BY u.full_name, b.name`, [ids, dept, day]),
    pool.query(`
      SELECT u.full_name, b.name AS brand_name, COALESCE(u.department, '') AS department
      ${pairFilter}
        AND NOT EXISTS (SELECT 1 FROM daily_reports r
          WHERE r.user_id = a.user_id AND r.brand_id = a.brand_id AND r.report_date = $3::date)
      ORDER BY u.full_name, b.name`, [ids, dept, day]),
    pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM expenses WHERE status = 'pending_approval' AND brand_id = ANY($1::int[])) AS expenses_pending,
        (SELECT COUNT(*)::int FROM expenses WHERE status = 'approved' AND payment_status = 'unpaid'
          AND brand_id = ANY($1::int[])) AS payments_due,
        (SELECT COUNT(*)::int FROM income_records WHERE status = 'recorded' AND brand_id = ANY($1::int[])) AS income_unverified,
        (SELECT COUNT(*)::int FROM attendance_requests WHERE status = 'pending' AND brand_id = ANY($1::int[])) AS attendance_requests,
        (SELECT COUNT(*)::int FROM leave_requests WHERE status = 'pending') AS leave_pending,
        (SELECT COUNT(*)::int FROM tasks WHERE status <> 'completed' AND brand_id = ANY($1::int[])) AS tasks_outstanding,
        (SELECT COUNT(*)::int FROM tasks WHERE status <> 'completed' AND due_date < $2::date
          AND brand_id = ANY($1::int[])) AS tasks_overdue`,
      [ids, day]),
    pool.query(`
      SELECT m.id, m.title, m.meeting_at, m.location, b.name AS brand_name
      FROM meetings m LEFT JOIN brands b ON b.id = m.brand_id
      WHERE m.status = 'scheduled' AND m.meeting_at >= NOW()
        AND (m.brand_id IS NULL OR m.brand_id = ANY($1::int[]))
      ORDER BY m.meeting_at LIMIT 5`, [ids]),
    pool.query(`
      SELECT a.created_at, COALESCE(u.full_name, 'System') AS actor, a.action, a.entity
      FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
      ORDER BY a.id DESC LIMIT 15`),
    pool.query('SELECT id, title, created_at FROM announcements ORDER BY created_at DESC LIMIT 5'),
    performanceFor(ids, from, to)
  ]);

  const total = pairs.rows[0].n;
  const sum = key => perf.reduce((s, r) => s + Number(r[key] || 0), 0);

  res.json({
    date: day,
    from,
    to,
    workday: isWeekday(day),
    pairs: total,
    checked_in: total - notIn.rows.length,
    not_checked_in: notIn.rows,
    reports_missing: missing.rows,
    brands: perf,
    totals: {
      income_recorded: sum('income_recorded'),
      income_verified: sum('income_verified'),
      expenses_recorded: sum('expenses_recorded'),
      expenses_paid: sum('expenses_paid'),
      expenses_outstanding: sum('expenses_outstanding'),
      tasks_total: sum('tasks_total'),
      tasks_completed: sum('tasks_completed'),
      tasks_overdue: sum('tasks_overdue')
    },
    pending: pending.rows[0],
    upcoming_meetings: meetings.rows,
    recent_activity: activity.rows,
    recent_announcements: announcements.rows
  });
});

// Brand performance for a period
router.get('/performance', async (req, res) => {
  const ids = await scopeFor(req.user, 'performance');
  if (!ids.length) return res.status(403).json({ error: 'You do not have access to brand performance' });

  const { from, to, valid } = rangeFrom(req.query);
  if (!valid) return res.status(400).json({ error: 'The end date cannot be before the start date' });

  const brandFilter = parseId(req.query.brand_id);
  const scoped = brandFilter ? ids.filter(id => id === brandFilter) : ids;
  const rows = await performanceFor(scoped, from, to);
  res.json({ from, to, rows });
});

// Download a report as Excel or PDF
router.get('/export', async (req, res) => {
  const type = req.query.type;
  if (!Object.prototype.hasOwnProperty.call(REPORT_TYPES, type)) {
    return res.status(400).json({ error: 'Choose a report type' });
  }
  const spec = REPORT_TYPES[type];

  const { from, to, valid } = rangeFrom(req.query);
  if (!valid) return res.status(400).json({ error: 'The end date cannot be before the start date' });

  const scope = await scopeFor(req.user, spec.kind);
  if (!scope.length) return res.status(403).json({ error: 'You do not have access to this report' });

  const brandFilter = parseId(req.query.brand_id);
  const ids = brandFilter ? scope.filter(id => id === brandFilter) : scope;
  if (!ids.length) return res.status(403).json({ error: 'You do not have access to that brand' });

  const format = req.query.format === 'pdf' ? 'pdf' : 'xlsx';
  const report = await buildReport(type, ids, from, to);
  const file = format === 'pdf' ? await toPdf(report) : await toXlsx(report);

  await audit(null, req.user.id, 'report_exported', 'report', type, { format, from, to, brands: ids.length });

  res.setHeader('Content-Type', format === 'pdf'
    ? 'application/pdf'
    : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${type}_${from}_to_${to}.${format}"`);
  res.send(file);
});

// Audit log, read only, for the CEO and General Manager
router.get('/audit', async (req, res) => {
  if (!isGroupWide(req.user)) {
    return res.status(403).json({ error: 'Only the CEO and General Manager can view the audit log' });
  }

  const params = [];
  const where = [];
  if (DATE_RE.test(req.query.from)) {
    params.push(req.query.from);
    where.push(`a.created_at >= $${params.length}::date`);
  }
  if (DATE_RE.test(req.query.to)) {
    params.push(req.query.to);
    where.push(`a.created_at < ($${params.length}::date + INTERVAL '1 day')`);
  }
  const actor = parseId(req.query.actor_id);
  if (actor) {
    params.push(actor);
    where.push(`a.actor_id = $${params.length}`);
  }
  if (req.query.action) {
    params.push(`%${String(req.query.action).trim()}%`);
    where.push(`a.action ILIKE $${params.length}`);
  }
  if (req.query.entity) {
    params.push(String(req.query.entity));
    where.push(`a.entity = $${params.length}`);
  }

  const { rows } = await pool.query(`
    SELECT a.id, a.created_at, COALESCE(u.full_name, 'System') AS actor,
           a.action, a.entity, a.entity_id, a.details
    FROM audit_log a
    LEFT JOIN users u ON u.id = a.actor_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY a.id DESC
    LIMIT 300`, params);
  res.json(rows);
});

module.exports = router;