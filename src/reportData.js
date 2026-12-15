const { pool } = require('./db');

const TZ = process.env.LOCAL_TIMEZONE || 'Africa/Lagos';
const LIMIT = 5000;

const REPORT_TYPES = {
  attendance: { kind: 'ops', title: 'Attendance records' },
  daily_reports: { kind: 'ops', title: 'Daily staff reports' },
  tasks: { kind: 'ops', title: 'Tasks' },
  finance: { kind: 'finance', title: 'Income and expenses' },
  brand_performance: { kind: 'performance', title: 'Brand performance' }
};

const round2 = n => Math.round(Number(n || 0) * 100) / 100;

// Monday to Friday days between two dates, including both
function weekdaysBetween(from, to) {
  let count = 0;
  const d = new Date(from + 'T00:00:00Z');
  const end = new Date(to + 'T00:00:00Z');
  while (d <= end) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) count++;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return count;
}

// Brand-by-brand figures for a date range. Used by the dashboard, performance page and exports.
async function performanceFor(brandIds, from, to) {
  if (!brandIds.length) return [];
  const days = weekdaysBetween(from, to);
  const fromMonth = from.slice(0, 7);
  const toMonth = to.slice(0, 7);

  const [brands, staff, att, rep, tasks, inc, exp, budget] = await Promise.all([
    pool.query('SELECT id, name FROM brands WHERE id = ANY($1::int[]) ORDER BY name', [brandIds]),
    pool.query(`
      SELECT a.brand_id, COUNT(*)::int AS n
      FROM user_brand_assignments a JOIN users u ON u.id = a.user_id
      WHERE a.brand_id = ANY($1::int[]) AND u.active
      GROUP BY a.brand_id`, [brandIds]),
    pool.query(`
      SELECT brand_id, COUNT(*)::int AS checkins,
             COUNT(*) FILTER (WHERE status = 'late')::int AS late
      FROM attendance_records
      WHERE brand_id = ANY($1::int[]) AND work_date BETWEEN $2::date AND $3::date
      GROUP BY brand_id`, [brandIds, from, to]),
    pool.query(`
      SELECT brand_id, COUNT(*)::int AS reports
      FROM daily_reports
      WHERE brand_id = ANY($1::int[]) AND report_date BETWEEN $2::date AND $3::date
      GROUP BY brand_id`, [brandIds, from, to]),
    pool.query(`
      SELECT brand_id, COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
             COUNT(*) FILTER (WHERE status <> 'completed' AND due_date < CURRENT_DATE)::int AS overdue
      FROM tasks
      WHERE brand_id = ANY($1::int[]) AND created_at::date BETWEEN $2::date AND $3::date
      GROUP BY brand_id`, [brandIds, from, to]),
    pool.query(`
      SELECT brand_id,
             COALESCE(SUM(amount), 0)::float AS recorded,
             COALESCE(SUM(amount) FILTER (WHERE status = 'verified'), 0)::float AS verified
      FROM income_records
      WHERE brand_id = ANY($1::int[]) AND income_date BETWEEN $2::date AND $3::date
      GROUP BY brand_id`, [brandIds, from, to]),
    pool.query(`
      SELECT brand_id,
             COALESCE(SUM(amount) FILTER (WHERE status <> 'rejected'), 0)::float AS recorded,
             COALESCE(SUM(amount) FILTER (WHERE payment_status = 'paid'), 0)::float AS paid,
             COALESCE(SUM(amount) FILTER (WHERE status = 'approved' AND payment_status = 'unpaid'), 0)::float AS outstanding
      FROM expenses
      WHERE brand_id = ANY($1::int[]) AND expense_date BETWEEN $2::date AND $3::date
      GROUP BY brand_id`, [brandIds, from, to]),
    pool.query(`
      SELECT brand_id, COALESCE(SUM(amount), 0)::float AS amount
      FROM budgets
      WHERE brand_id = ANY($1::int[]) AND period_month BETWEEN $2 AND $3
      GROUP BY brand_id`, [brandIds, fromMonth, toMonth])
  ]);

  const byBrand = result => Object.fromEntries(result.rows.map(r => [r.brand_id, r]));
  const S = byBrand(staff), A = byBrand(att), R = byBrand(rep), T = byBrand(tasks);
  const I = byBrand(inc), E = byBrand(exp), B = byBrand(budget);

  return brands.rows.map(b => {
    const people = S[b.id] ? S[b.id].n : 0;
    const expected = people * days;
    const rate = n => (expected ? Math.min(100, Math.round((n / expected) * 100)) : null);
    const paid = E[b.id] ? E[b.id].paid : 0;
    const budgetAmount = B[b.id] ? B[b.id].amount : 0;

    return {
      brand_id: b.id,
      brand_name: b.name,
      staff: people,
      working_days: days,
      attendance_rate: rate(A[b.id] ? A[b.id].checkins : 0),
      late_checkins: A[b.id] ? A[b.id].late : 0,
      report_rate: rate(R[b.id] ? R[b.id].reports : 0),
      tasks_total: T[b.id] ? T[b.id].total : 0,
      tasks_completed: T[b.id] ? T[b.id].completed : 0,
      tasks_overdue: T[b.id] ? T[b.id].overdue : 0,
      income_recorded: round2(I[b.id] ? I[b.id].recorded : 0),
      income_verified: round2(I[b.id] ? I[b.id].verified : 0),
      expenses_recorded: round2(E[b.id] ? E[b.id].recorded : 0),
      expenses_paid: round2(paid),
      expenses_outstanding: round2(E[b.id] ? E[b.id].outstanding : 0),
      budget: round2(budgetAmount),
      budget_used_pct: budgetAmount ? Math.round((paid / budgetAmount) * 100) : null
    };
  });
}

// Turns query results into { title, subtitle, columns, rows } for the exporter
function pack(title, subtitle, columns, objects) {
  return {
    title,
    subtitle,
    columns,
    rows: objects.map(o => columns.map(c => (o[c.key] === undefined || o[c.key] === null ? '' : o[c.key])))
  };
}

async function buildReport(type, brandIds, from, to) {
  const subtitle = `Period: ${from} to ${to}`;

  if (type === 'attendance') {
    const { rows } = await pool.query(`
      SELECT to_char(a.work_date, 'YYYY-MM-DD') AS date, u.full_name AS staff, b.name AS brand,
             COALESCE(u.department, '') AS department,
             to_char(a.check_in AT TIME ZONE $4::text, 'HH24:MI') AS check_in,
             COALESCE(to_char(a.check_out AT TIME ZONE $4::text, 'HH24:MI'), '') AS check_out,
             CASE WHEN a.status = 'late' THEN 'Late' ELSE 'On time' END AS status
      FROM attendance_records a
      JOIN users u ON u.id = a.user_id
      JOIN brands b ON b.id = a.brand_id
      WHERE a.brand_id = ANY($1::int[]) AND a.work_date BETWEEN $2::date AND $3::date
      ORDER BY a.work_date DESC, b.name, u.full_name
      LIMIT ${LIMIT}`, [brandIds, from, to, TZ]);

    return pack('Attendance records', subtitle, [
      { key: 'date', label: 'Date', width: 10 },
      { key: 'staff', label: 'Staff', width: 22 },
      { key: 'brand', label: 'Brand', width: 16 },
      { key: 'department', label: 'Department', width: 14 },
      { key: 'check_in', label: 'In', width: 8 },
      { key: 'check_out', label: 'Out', width: 8 },
      { key: 'status', label: 'Status', width: 10 }
    ], rows);
  }

  if (type === 'daily_reports') {
    const { rows } = await pool.query(`
      SELECT to_char(r.report_date, 'YYYY-MM-DD') AS date, u.full_name AS staff, b.name AS brand,
             CASE r.status WHEN 'submitted' THEN 'Submitted'
                           WHEN 'correction_requested' THEN 'Correction requested'
                           ELSE 'Reviewed' END AS status,
             r.tasks_done, COALESCE(r.work_not_done, '') AS work_not_done,
             COALESCE(r.manager_comment, '') AS manager_comment
      FROM daily_reports r
      JOIN users u ON u.id = r.user_id
      JOIN brands b ON b.id = r.brand_id
      WHERE r.brand_id = ANY($1::int[]) AND r.report_date BETWEEN $2::date AND $3::date
      ORDER BY r.report_date DESC, b.name, u.full_name
      LIMIT ${LIMIT}`, [brandIds, from, to]);

    return pack('Daily staff reports', subtitle, [
      { key: 'date', label: 'Date', width: 10 },
      { key: 'staff', label: 'Staff', width: 18 },
      { key: 'brand', label: 'Brand', width: 14 },
      { key: 'status', label: 'Status', width: 12 },
      { key: 'tasks_done', label: 'Tasks completed', width: 30 },
      { key: 'work_not_done', label: 'Not completed', width: 20 },
      { key: 'manager_comment', label: 'Manager comment', width: 20 }
    ], rows);
  }

  if (type === 'tasks') {
    const { rows } = await pool.query(`
      SELECT t.title, b.name AS brand, t.priority,
             COALESCE(to_char(t.due_date, 'YYYY-MM-DD'), '') AS due,
             CASE t.status WHEN 'pending' THEN 'Pending'
                           WHEN 'in_progress' THEN 'In progress'
                           WHEN 'under_review' THEN 'Under review'
                           ELSE 'Completed' END AS status,
             COALESCE((
               SELECT string_agg(u.full_name, ', ' ORDER BY u.full_name)
               FROM task_assignees ta JOIN users u ON u.id = ta.user_id
               WHERE ta.task_id = t.id
             ), '') AS assignees,
             CASE WHEN t.due_date < CURRENT_DATE AND t.status <> 'completed' THEN 'Yes' ELSE 'No' END AS overdue
      FROM tasks t
      JOIN brands b ON b.id = t.brand_id
      WHERE t.brand_id = ANY($1::int[]) AND t.created_at::date BETWEEN $2::date AND $3::date
      ORDER BY t.created_at DESC
      LIMIT ${LIMIT}`, [brandIds, from, to]);

    return pack('Tasks', subtitle, [
      { key: 'title', label: 'Task', width: 26 },
      { key: 'brand', label: 'Brand', width: 14 },
      { key: 'priority', label: 'Priority', width: 9 },
      { key: 'due', label: 'Due', width: 10 },
      { key: 'status', label: 'Status', width: 13 },
      { key: 'assignees', label: 'Assigned to', width: 22 },
      { key: 'overdue', label: 'Overdue', width: 8 }
    ], rows);
  }

  if (type === 'finance') {
    const expenses = await pool.query(`
      SELECT to_char(e.expense_date, 'YYYY-MM-DD') AS date, e.description, b.name AS brand,
             e.amount::float AS amount,
             CASE WHEN e.status = 'rejected' THEN 'Rejected'
                  WHEN e.status = 'pending_approval' THEN 'Awaiting approval'
                  WHEN e.payment_status = 'paid' THEN 'Paid'
                  ELSE 'Approved, unpaid' END AS status,
             CASE WHEN EXISTS (SELECT 1 FROM reconciliations r
                               WHERE r.record_type = 'expense' AND r.record_id = e.id)
                  THEN 'Yes' ELSE 'No' END AS reconciled
      FROM expenses e
      JOIN brands b ON b.id = e.brand_id
      WHERE e.brand_id = ANY($1::int[]) AND e.expense_date BETWEEN $2::date AND $3::date
      ORDER BY e.expense_date DESC
      LIMIT ${LIMIT}`, [brandIds, from, to]);

    const income = await pool.query(`
      SELECT to_char(i.income_date, 'YYYY-MM-DD') AS date, i.source AS description, b.name AS brand,
             i.amount::float AS amount,
             CASE WHEN i.status = 'verified' THEN 'Verified' ELSE 'Recorded' END AS status,
             CASE WHEN EXISTS (SELECT 1 FROM reconciliations r
                               WHERE r.record_type = 'income' AND r.record_id = i.id)
                  THEN 'Yes' ELSE 'No' END AS reconciled
      FROM income_records i
      JOIN brands b ON b.id = i.brand_id
      WHERE i.brand_id = ANY($1::int[]) AND i.income_date BETWEEN $2::date AND $3::date
      ORDER BY i.income_date DESC
      LIMIT ${LIMIT}`, [brandIds, from, to]);

    const all = [
      ...expenses.rows.map(r => ({ ...r, type: 'Expense' })),
      ...income.rows.map(r => ({ ...r, type: 'Income' }))
    ].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

    return pack('Income and expenses', subtitle, [
      { key: 'type', label: 'Type', width: 9 },
      { key: 'date', label: 'Date', width: 10 },
      { key: 'description', label: 'Description', width: 28 },
      { key: 'brand', label: 'Brand', width: 16 },
      { key: 'amount', label: 'Amount', width: 12, fmt: 'money' },
      { key: 'status', label: 'Status', width: 16 },
      { key: 'reconciled', label: 'Reconciled', width: 10 }
    ], all);
  }

  if (type === 'brand_performance') {
    const rows = await performanceFor(brandIds, from, to);
    return pack('Brand performance', subtitle, [
      { key: 'brand_name', label: 'Brand', width: 16 },
      { key: 'staff', label: 'Staff', width: 7 },
      { key: 'working_days', label: 'Working days', width: 9 },
      { key: 'attendance_rate', label: 'Attendance', width: 10, fmt: 'pct' },
      { key: 'late_checkins', label: 'Late', width: 7 },
      { key: 'report_rate', label: 'Reports', width: 9, fmt: 'pct' },
      { key: 'tasks_total', label: 'Tasks', width: 7 },
      { key: 'tasks_completed', label: 'Done', width: 7 },
      { key: 'tasks_overdue', label: 'Overdue', width: 8 },
      { key: 'income_recorded', label: 'Income recorded', width: 12, fmt: 'money' },
      { key: 'income_verified', label: 'Income verified', width: 12, fmt: 'money' },
      { key: 'expenses_recorded', label: 'Expenses recorded', width: 12, fmt: 'money' },
      { key: 'expenses_paid', label: 'Paid', width: 11, fmt: 'money' },
      { key: 'expenses_outstanding', label: 'Outstanding', width: 11, fmt: 'money' },
      { key: 'budget', label: 'Budget', width: 11, fmt: 'money' },
      { key: 'budget_used_pct', label: 'Budget used', width: 9, fmt: 'pct' }
    ], rows);
  }

  throw new Error('Unknown report type');
}

module.exports = { REPORT_TYPES, performanceFor, buildReport };