const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { pool, withTransaction } = require('../db');
const { audit } = require('../audit');
const { requireAuth, requirePasswordChanged } = require('../auth');
const { localDate } = require('../scope');
const { managerBrandIds, parseId, DATE_RE } = require('../adminScope');

const router = express.Router();
router.use(requireAuth, requirePasswordChanged);

const THRESHOLD = Number(process.env.FIN_SECOND_APPROVAL_OVER || 500000);
const REQUIRE_PROOF = process.env.FIN_REQUIRE_PROOF !== 'false';
const PAYMENT_METHODS = ['Cash', 'Bank transfer', 'POS', 'Cheque', 'Mobile money', 'Other'];
const FINANCE_ROLES = ['ceo', 'general_manager', 'accountant'];
const APPROVER_ROLES = ['ceo', 'general_manager', 'accountant'];
const PAYER_ROLES = ['ceo', 'accountant'];

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data'));
const RECEIPT_DIR = path.join(DATA_DIR, 'receipts');

const hasRole = (u, roles) => roles.includes(u.group_role);
const canApprove = u => hasRole(u, APPROVER_ROLES);
const canPay = u => hasRole(u, PAYER_ROLES);
const today = () => localDate();

// Brands this person can see financial records for
async function financeScope(user) {
  if (hasRole(user, FINANCE_ROLES)) {
    const { rows } = await pool.query('SELECT id FROM brands');
    return rows.map(r => r.id);
  }
  return managerBrandIds(user);
}

async function canRecordFor(user, brandId) {
  if (hasRole(user, FINANCE_ROLES)) return true;
  return (await managerBrandIds(user)).includes(brandId);
}

function parseAmount(value) {
  const n = Math.round(Number(value) * 100) / 100;
  return n > 0 && n <= 1e12 ? n : null;
}

// Only finance roles and brand managers may use this area
router.use(async (req, res, next) => {
  const scope = await financeScope(req.user);
  if (!scope.length) return res.status(403).json({ error: 'You do not have access to financial records' });
  next();
});

// ---------- FILE UPLOADS (receipts and proof of payment) ----------
const ALLOWED_EXT = ['.pdf', '.jpg', '.jpeg', '.png'];
const receiptUpload = multer({
  storage: multer.diskStorage({
    destination: RECEIPT_DIR,
    filename: (req, file, cb) =>
      cb(null, crypto.randomBytes(16).toString('hex') + path.extname(file.originalname).toLowerCase())
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_EXT.includes(path.extname(file.originalname).toLowerCase())) {
      return cb(new Error('Receipts must be PDF, JPG, or PNG'));
    }
    cb(null, true);
  }
});

function receiptMiddleware(req, res, next) {
  receiptUpload.single('receipt')(req, res, err => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? 'The receipt is larger than 10 MB' : err.message;
      return res.status(400).json({ error: msg });
    }
    next();
  });
}

// Removes a file that was uploaded but not used, when validation fails
function discard(req) {
  if (req.file) fs.unlink(req.file.path, () => {});
}

// ---------- SELECT STATEMENTS ----------
const EXP_SELECT = `
  SELECT e.id, e.description, e.amount::float AS amount,
         to_char(e.expense_date, 'YYYY-MM-DD') AS expense_date,
         e.brand_id, b.name AS brand_name, e.department, e.payment_method, e.payment_reference,
         e.remarks, e.status, e.payment_status, to_char(e.paid_at, 'YYYY-MM-DD') AS paid_on,
         e.created_by, rec.full_name AS recorded_by, resp.full_name AS responsible,
         (e.receipt_file IS NOT NULL) AS has_receipt,
         COALESCE((
           SELECT json_agg(json_build_object('approver', u.full_name, 'decision', a.decision, 'remarks', a.remarks)
                           ORDER BY a.decided_at)
           FROM approvals a JOIN users u ON u.id = a.approver_id
           WHERE a.record_type = 'expense' AND a.record_id = e.id
         ), '[]') AS approvals
  FROM expenses e
  JOIN brands b ON b.id = e.brand_id
  LEFT JOIN users rec ON rec.id = e.created_by
  LEFT JOIN users resp ON resp.id = e.responsible_user_id`;

const INC_SELECT = `
  SELECT i.id, i.source, i.amount::float AS amount,
         to_char(i.income_date, 'YYYY-MM-DD') AS income_date,
         i.brand_id, b.name AS brand_name, i.payment_method, i.transaction_reference, i.remarks,
         i.status, i.created_by, rec.full_name AS recorded_by, ver.full_name AS verified_by,
         (i.receipt_file IS NOT NULL) AS has_receipt
  FROM income_records i
  JOIN brands b ON b.id = i.brand_id
  LEFT JOIN users rec ON rec.id = i.created_by
  LEFT JOIN users ver ON ver.id = i.verified_by`;

// ---------- ACCESS INFO AND PEOPLE ----------

// Tells the page what this person is allowed to do
router.get('/me', async (req, res) => {
  const scope = await financeScope(req.user);
  res.json({
    brand_ids: scope,
    group_role: req.user.group_role,
    can_approve: canApprove(req.user),
    can_pay: canPay(req.user),
    can_reconcile: canPay(req.user),
    can_budget: canApprove(req.user),
    second_approval_over: THRESHOLD,
    require_proof: REQUIRE_PROOF
  });
});

// Names only, for choosing the person responsible
router.get('/people', async (req, res) => {
  const { rows } = await pool.query('SELECT id, full_name FROM users WHERE active = TRUE ORDER BY full_name');
  res.json(rows);
});

// ---------- EXPENSES ----------

router.get('/expenses', async (req, res) => {
  const scope = await financeScope(req.user);
  const params = [scope];
  let where = 'e.brand_id = ANY($1::int[])';

  if (['pending_approval', 'approved', 'rejected'].includes(req.query.status)) {
    params.push(req.query.status);
    where += ` AND e.status = $${params.length}`;
  }
  if (req.query.payment === 'unpaid') {
    where += " AND e.status = 'approved' AND e.payment_status = 'unpaid'";
  }
  if (DATE_RE.test(req.query.from)) {
    params.push(req.query.from);
    where += ` AND e.expense_date >= $${params.length}::date`;
  }
  if (DATE_RE.test(req.query.to)) {
    params.push(req.query.to);
    where += ` AND e.expense_date <= $${params.length}::date`;
  }

  const { rows } = await pool.query(
    `${EXP_SELECT} WHERE ${where} ORDER BY e.expense_date DESC, e.id DESC LIMIT 300`,
    params
  );
  res.json(rows);
});

// Recording an expense does not approve or pay it
router.post('/expenses', receiptMiddleware, async (req, res) => {
  const b = req.body;
  const brandId = parseId(b.brand_id);
  const description = String(b.description || '').trim();
  const amount = parseAmount(b.amount);
  const method = String(b.payment_method || '').trim();

  const problem =
    !brandId ? 'Choose a brand' :
    description.length < 3 ? 'Describe the expense' :
    !amount ? 'Enter a valid amount' :
    !DATE_RE.test(b.expense_date) || b.expense_date > today() ? 'Enter a valid date (not in the future)' :
    !PAYMENT_METHODS.includes(method) ? 'Choose a payment method' : null;
  if (problem) {
    discard(req);
    return res.status(400).json({ error: problem });
  }
  if (!(await canRecordFor(req.user, brandId))) {
    discard(req);
    return res.status(403).json({ error: 'You can only record finances for brands you manage' });
  }

  const { rows } = await pool.query(
    `INSERT INTO expenses (description, amount, expense_date, brand_id, department, responsible_user_id,
       payment_method, remarks, receipt_file, receipt_original, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id`,
    [description, amount, b.expense_date, brandId,
     String(b.department || '').trim() || null,
     parseId(b.responsible_user_id) || req.user.id,
     method, String(b.remarks || '').trim() || null,
     req.file ? req.file.filename : null,
     req.file ? req.file.originalname : null,
     req.user.id]
  );
  await audit(null, req.user.id, 'expense_recorded', 'expense', rows[0].id, { brand_id: brandId, amount });
  res.status(201).json(rows[0]);
});

// Approve or reject. Expenses above the threshold need two different approvers.
router.post('/expenses/:id/decide', async (req, res) => {
  if (!canApprove(req.user)) {
    return res.status(403).json({ error: 'Only the accountant, General Manager or CEO can approve expenses' });
  }
  const id = parseId(req.params.id);
  const decision = req.body.decision;
  const remarks = String(req.body.remarks || '').trim() || null;

  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ error: 'Decision must be approved or rejected' });
  }
  if (decision === 'rejected' && !remarks) {
    return res.status(400).json({ error: 'Give a reason for rejecting' });
  }

  const result = await withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT amount::float AS amount, status, created_by FROM expenses WHERE id = $1 FOR UPDATE', [id]);
    const e = rows[0];
    if (!e) return { error: [404, 'Expense not found'] };
    if (e.status !== 'pending_approval') return { error: [400, 'This expense has already been decided'] };
    if (e.created_by === req.user.id) return { error: [403, 'You cannot approve an expense you recorded'] };

    const { rowCount } = await client.query(
      "SELECT 1 FROM approvals WHERE record_type = 'expense' AND record_id = $1 AND approver_id = $2",
      [id, req.user.id]);
    if (rowCount) return { error: [400, 'You have already decided on this expense'] };

    await client.query(
      "INSERT INTO approvals (record_type, record_id, approver_id, decision, remarks) VALUES ('expense', $1, $2, $3, $4)",
      [id, req.user.id, decision, remarks]);

    let status = 'pending_approval';
    if (decision === 'rejected') {
      status = 'rejected';
    } else {
      const { rows: [c] } = await client.query(
        "SELECT COUNT(*)::int AS n FROM approvals WHERE record_type = 'expense' AND record_id = $1 AND decision = 'approved'",
        [id]);
      if (c.n >= (e.amount > THRESHOLD ? 2 : 1)) status = 'approved';
    }

    if (status !== 'pending_approval') {
      await client.query('UPDATE expenses SET status = $2, decided_at = NOW() WHERE id = $1', [id, status]);
    }
    await audit(client, req.user.id, `expense_${decision}`, 'expense', id, { remarks, status });
    return { status };
  });

  if (result.error) return res.status(result.error[0]).json({ error: result.error[1] });
  res.json({ success: true, status: result.status });
});

// Confirm payment. Only approved expenses, and only with proof if the setting requires it.
router.post('/expenses/:id/pay', async (req, res) => {
  if (!canPay(req.user)) return res.status(403).json({ error: 'Only the accountant or CEO can confirm payments' });
  const id = parseId(req.params.id);
  const method = String(req.body.payment_method || '').trim();
  const reference = String(req.body.payment_reference || '').trim();

  if (!PAYMENT_METHODS.includes(method)) return res.status(400).json({ error: 'Choose a payment method' });
  if (reference.length < 3) return res.status(400).json({ error: 'Enter the payment reference or transaction number' });

  const result = await withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT status, payment_status, created_by, receipt_file FROM expenses WHERE id = $1 FOR UPDATE', [id]);
    const e = rows[0];
    if (!e) return { error: [404, 'Expense not found'] };
    if (e.status !== 'approved') return { error: [400, 'Only approved expenses can be paid'] };
    if (e.payment_status === 'paid') return { error: [400, 'This expense has already been paid'] };
    if (e.created_by === req.user.id) return { error: [403, 'You cannot confirm payment of an expense you recorded'] };
    if (REQUIRE_PROOF && !e.receipt_file) {
      return { error: [400, 'Attach the proof of payment or receipt before confirming payment'] };
    }

    await client.query(
      `UPDATE expenses SET payment_status = 'paid', payment_method = $2, payment_reference = $3,
         paid_at = NOW(), paid_by = $4
       WHERE id = $1`,
      [id, method, reference, req.user.id]);
    await audit(client, req.user.id, 'expense_paid', 'expense', id, { method, reference });
    return {};
  });

  if (result.error) return res.status(result.error[0]).json({ error: result.error[1] });
  res.json({ success: true });
});

// ---------- INCOME ----------

router.get('/income', async (req, res) => {
  const scope = await financeScope(req.user);
  const params = [scope];
  let where = 'i.brand_id = ANY($1::int[])';

  if (['recorded', 'verified'].includes(req.query.status)) {
    params.push(req.query.status);
    where += ` AND i.status = $${params.length}`;
  }

  const { rows } = await pool.query(
    `${INC_SELECT} WHERE ${where} ORDER BY i.income_date DESC, i.id DESC LIMIT 300`,
    params
  );
  res.json(rows);
});

router.post('/income', receiptMiddleware, async (req, res) => {
  const b = req.body;
  const brandId = parseId(b.brand_id);
  const source = String(b.source || '').trim();
  const amount = parseAmount(b.amount);
  const method = String(b.payment_method || '').trim();

  const problem =
    !brandId ? 'Choose a brand' :
    source.length < 3 ? 'Describe the source of the income' :
    !amount ? 'Enter a valid amount' :
    !DATE_RE.test(b.income_date) || b.income_date > today() ? 'Enter a valid date (not in the future)' :
    !PAYMENT_METHODS.includes(method) ? 'Choose a payment method' : null;
  if (problem) {
    discard(req);
    return res.status(400).json({ error: problem });
  }
  if (!(await canRecordFor(req.user, brandId))) {
    discard(req);
    return res.status(403).json({ error: 'You can only record finances for brands you manage' });
  }

  const { rows } = await pool.query(
    `INSERT INTO income_records (source, amount, income_date, brand_id, payment_method,
       transaction_reference, remarks, receipt_file, receipt_original, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [source, amount, b.income_date, brandId, method,
     String(b.transaction_reference || '').trim() || null,
     String(b.remarks || '').trim() || null,
     req.file ? req.file.filename : null,
     req.file ? req.file.originalname : null,
     req.user.id]
  );
  await audit(null, req.user.id, 'income_recorded', 'income', rows[0].id, { brand_id: brandId, amount });
  res.status(201).json(rows[0]);
});

// Verifying means someone other than the recorder has checked the income against its receipt or bank
router.post('/income/:id/verify', async (req, res) => {
  if (!canPay(req.user)) return res.status(403).json({ error: 'Only the accountant or CEO can verify income' });
  const id = parseId(req.params.id);

  const { rows } = await pool.query('SELECT status, created_by FROM income_records WHERE id = $1', [id]);
  const inc = rows[0];
  if (!inc) return res.status(404).json({ error: 'Income record not found' });
  if (inc.status === 'verified') return res.status(400).json({ error: 'This income is already verified' });
  if (inc.created_by === req.user.id) return res.status(403).json({ error: 'You cannot verify income you recorded' });

  await pool.query(
    "UPDATE income_records SET status = 'verified', verified_by = $2, verified_at = NOW() WHERE id = $1",
    [id, req.user.id]);
  await audit(null, req.user.id, 'income_verified', 'income', id);
  res.json({ success: true });
});

// ---------- RECEIPTS AND PROOF ----------

async function sendReceipt(req, res, table) {
  const id = parseId(req.params.id);
  const { rows } = await pool.query(
    `SELECT brand_id, receipt_file, receipt_original FROM ${table} WHERE id = $1`, [id]);
  const r = rows[0];
  if (!r || !r.receipt_file) return res.status(404).json({ error: 'No receipt is attached' });

  const scope = await financeScope(req.user);
  if (!scope.includes(r.brand_id)) return res.status(403).json({ error: 'You cannot view this receipt' });

  const file = path.join(RECEIPT_DIR, path.basename(r.receipt_file));
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'The receipt file is missing on the server' });

  await audit(null, req.user.id, 'receipt_viewed', table, id);
  res.download(file, r.receipt_original || 'receipt');
}

router.get('/expenses/:id/receipt', (req, res) => sendReceipt(req, res, 'expenses'));
router.get('/income/:id/receipt', (req, res) => sendReceipt(req, res, 'income_records'));

// Attach or replace a receipt or proof of payment (not allowed once an expense is paid)
router.post('/:kind(expenses|income)/:id/attach', receiptMiddleware, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a file to attach' });

  const table = req.params.kind === 'expenses' ? 'expenses' : 'income_records';
  const id = parseId(req.params.id);
  const { rows } = await pool.query(`SELECT brand_id, payment_status FROM ${table} WHERE id = $1`, [id]);
  const r = rows[0];
  if (!r) {
    discard(req);
    return res.status(404).json({ error: 'Record not found' });
  }
  if (!(await canRecordFor(req.user, r.brand_id))) {
    discard(req);
    return res.status(403).json({ error: 'You can only attach files to brands you manage' });
  }
  if (table === 'expenses' && r.payment_status === 'paid') {
    discard(req);
    return res.status(400).json({ error: 'Paid expenses can no longer change their proof' });
  }

  await pool.query(
    `UPDATE ${table} SET receipt_file = $2, receipt_original = $3 WHERE id = $1`,
    [id, req.file.filename, req.file.originalname]);
  await audit(null, req.user.id, 'receipt_attached', table, id);
  res.json({ success: true });
});

// ---------- RECONCILIATION ----------

// Verified income and paid expenses that still need matching to a bank line
router.get('/reconciliation/pending', async (req, res) => {
  if (!canPay(req.user)) return res.status(403).json({ error: 'Only the accountant or CEO can reconcile' });

  const { rows } = await pool.query(`
    SELECT 'income' AS type, i.id, i.source AS label, i.amount::float AS amount,
           to_char(i.income_date, 'YYYY-MM-DD') AS record_date, b.name AS brand_name,
           i.transaction_reference AS reference
    FROM income_records i JOIN brands b ON b.id = i.brand_id
    WHERE i.status = 'verified'
      AND NOT EXISTS (SELECT 1 FROM reconciliations r WHERE r.record_type = 'income' AND r.record_id = i.id)
    UNION ALL
    SELECT 'expense', e.id, e.description, e.amount::float,
           to_char(e.expense_date, 'YYYY-MM-DD'), b.name, e.payment_reference
    FROM expenses e JOIN brands b ON b.id = e.brand_id
    WHERE e.payment_status = 'paid'
      AND NOT EXISTS (SELECT 1 FROM reconciliations r WHERE r.record_type = 'expense' AND r.record_id = e.id)
    ORDER BY record_date`);
  res.json(rows);
});

// Match a record to a bank statement line. The amounts must agree exactly.
router.post('/reconciliation', async (req, res) => {
  if (!canPay(req.user)) return res.status(403).json({ error: 'Only the accountant or CEO can reconcile' });

  const type = req.body.type;
  const id = parseId(req.body.record_id);
  const bankRef = String(req.body.bank_reference || '').trim();
  const bankAmount = parseAmount(req.body.bank_amount);
  const bankDate = req.body.bank_date;

  if (!['income', 'expense'].includes(type) || !id) return res.status(400).json({ error: 'Choose the record to reconcile' });
  if (bankRef.length < 3) return res.status(400).json({ error: 'Enter the bank reference from the statement' });
  if (!bankAmount) return res.status(400).json({ error: 'Enter the amount shown on the bank statement' });
  if (!DATE_RE.test(bankDate)) return res.status(400).json({ error: 'Enter the date on the bank statement' });

  const table = type === 'income' ? 'income_records' : 'expenses';
  const { rows } = await pool.query(
    `SELECT amount::float AS amount, status, payment_status FROM ${table} WHERE id = $1`, [id]);
  const rec = rows[0];
  if (!rec) return res.status(404).json({ error: 'Record not found' });
  if (type === 'income' && rec.status !== 'verified') {
    return res.status(400).json({ error: 'Verify this income before reconciling it' });
  }
  if (type === 'expense' && rec.payment_status !== 'paid') {
    return res.status(400).json({ error: 'Only paid expenses can be reconciled' });
  }
  if (Math.abs(rec.amount - bankAmount) > 0.005) {
    return res.status(400).json({
      error: `The bank amount (${bankAmount}) does not match the recorded amount (${rec.amount}). Investigate before reconciling.`
    });
  }

  try {
    await pool.query(
      `INSERT INTO reconciliations (record_type, record_id, bank_reference, bank_amount, bank_date, note, reconciled_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [type, id, bankRef, bankAmount, bankDate, String(req.body.note || '').trim() || null, req.user.id]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'This item has already been reconciled' });
    throw err;
  }

  await audit(null, req.user.id, 'reconciled', type, id, { bank_reference: bankRef, bank_amount: bankAmount });
  res.status(201).json({ success: true });
});

// ---------- REPORTS AND BUDGETS ----------

// Totals per brand per day or per month, for a date range
router.get('/reports/summary', async (req, res) => {
  const scope = await financeScope(req.user);
  const group = req.query.group === 'month' ? 'month' : 'day';
  const fmt = group === 'month' ? 'YYYY-MM' : 'YYYY-MM-DD';
  const from = DATE_RE.test(req.query.from) ? req.query.from : `${today().slice(0, 8)}01`;
  const to = DATE_RE.test(req.query.to) ? req.query.to : today();
  const only = parseId(req.query.brand_id);
  const ids = only ? scope.filter(id => id === only) : scope;
  if (!ids.length) return res.json({ from, to, group, rows: [] });

  // fmt is chosen from a fixed list above, so it is safe to place in the query
  const income = await pool.query(`
    SELECT i.brand_id, b.name AS brand_name, to_char(i.income_date, '${fmt}') AS period,
           COALESCE(SUM(i.amount), 0)::float AS recorded,
           COALESCE(SUM(i.amount) FILTER (WHERE i.status = 'verified'), 0)::float AS verified,
           COALESCE(SUM(i.amount) FILTER (WHERE r.id IS NOT NULL), 0)::float AS reconciled
    FROM income_records i
    JOIN brands b ON b.id = i.brand_id
    LEFT JOIN reconciliations r ON r.record_type = 'income' AND r.record_id = i.id
    WHERE i.brand_id = ANY($1::int[]) AND i.income_date BETWEEN $2::date AND $3::date
    GROUP BY i.brand_id, b.name, to_char(i.income_date, '${fmt}')`, [ids, from, to]);

  const expenses = await pool.query(`
    SELECT e.brand_id, b.name AS brand_name, to_char(e.expense_date, '${fmt}') AS period,
           COALESCE(SUM(e.amount) FILTER (WHERE e.status <> 'rejected'), 0)::float AS recorded,
           COALESCE(SUM(e.amount) FILTER (WHERE e.status = 'pending_approval'), 0)::float AS awaiting,
           COALESCE(SUM(e.amount) FILTER (WHERE e.status = 'approved'), 0)::float AS approved,
           COALESCE(SUM(e.amount) FILTER (WHERE e.status = 'approved' AND e.payment_status = 'unpaid'), 0)::float AS outstanding,
           COALESCE(SUM(e.amount) FILTER (WHERE e.payment_status = 'paid'), 0)::float AS paid,
           COALESCE(SUM(e.amount) FILTER (WHERE r.id IS NOT NULL), 0)::float AS reconciled
    FROM expenses e
    JOIN brands b ON b.id = e.brand_id
    LEFT JOIN reconciliations r ON r.record_type = 'expense' AND r.record_id = e.id
    WHERE e.brand_id = ANY($1::int[]) AND e.expense_date BETWEEN $2::date AND $3::date
    GROUP BY e.brand_id, b.name, to_char(e.expense_date, '${fmt}')`, [ids, from, to]);

  const map = new Map();
  const slot = (brandId, brandName, period) => {
    const key = `${brandId}|${period}`;
    if (!map.has(key)) {
      map.set(key, {
        brand_id: brandId, brand_name: brandName, period,
        income_recorded: 0, income_verified: 0, income_reconciled: 0,
        expenses_recorded: 0, expenses_awaiting: 0, expenses_approved: 0,
        expenses_outstanding: 0, expenses_paid: 0, expenses_reconciled: 0,
        budget: null
      });
    }
    return map.get(key);
  };

  for (const r of income.rows) {
    Object.assign(slot(r.brand_id, r.brand_name, r.period), {
      income_recorded: r.recorded, income_verified: r.verified, income_reconciled: r.reconciled
    });
  }
  for (const r of expenses.rows) {
    Object.assign(slot(r.brand_id, r.brand_name, r.period), {
      expenses_recorded: r.recorded, expenses_awaiting: r.awaiting, expenses_approved: r.approved,
      expenses_outstanding: r.outstanding, expenses_paid: r.paid, expenses_reconciled: r.reconciled
    });
  }

  if (group === 'month') {
    const { rows: names } = await pool.query('SELECT id, name FROM brands WHERE id = ANY($1::int[])', [ids]);
    const nameOf = Object.fromEntries(names.map(n => [n.id, n.name]));
    const { rows: budgets } = await pool.query(
      `SELECT brand_id, period_month, amount::float AS amount FROM budgets
       WHERE brand_id = ANY($1::int[]) AND period_month BETWEEN $2 AND $3`,
      [ids, from.slice(0, 7), to.slice(0, 7)]);
    for (const bu of budgets) {
      slot(bu.brand_id, nameOf[bu.brand_id], bu.period_month).budget = bu.amount;
    }
  }

  const rows = [...map.values()].sort((a, b) =>
    b.period.localeCompare(a.period) || a.brand_name.localeCompare(b.brand_name));
  res.json({ from, to, group, rows });
});

router.get('/budgets', async (req, res) => {
  const scope = await financeScope(req.user);
  const month = /^\d{4}-\d{2}$/.test(req.query.month) ? req.query.month : today().slice(0, 7);
  const { rows } = await pool.query(
    `SELECT bu.brand_id, b.name AS brand_name, bu.period_month, bu.amount::float AS amount
     FROM budgets bu JOIN brands b ON b.id = bu.brand_id
     WHERE bu.brand_id = ANY($1::int[]) AND bu.period_month = $2
     ORDER BY b.name`,
    [scope, month]);
  res.json({ month, budgets: rows });
});

router.post('/budgets', async (req, res) => {
  if (!canApprove(req.user)) {
    return res.status(403).json({ error: 'Only the accountant, General Manager or CEO can set budgets' });
  }
  const brandId = parseId(req.body.brand_id);
  const month = String(req.body.period_month || '');
  const amount = parseAmount(req.body.amount);

  if (!brandId || !/^\d{4}-\d{2}$/.test(month) || !amount) {
    return res.status(400).json({ error: 'Choose a brand, a month, and an amount' });
  }

  await pool.query(
    `INSERT INTO budgets (brand_id, period_month, amount, set_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (brand_id, period_month)
     DO UPDATE SET amount = EXCLUDED.amount, set_by = EXCLUDED.set_by, updated_at = NOW()`,
    [brandId, month, amount, req.user.id]);
  await audit(null, req.user.id, 'budget_set', 'budget', brandId, { month, amount });
  res.status(201).json({ success: true });
});

module.exports = router;