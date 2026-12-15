const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const $ = id => document.getElementById(id);
const METHODS = ['Cash', 'Bank transfer', 'POS', 'Cheque', 'Mobile money', 'Other'];
const money = n => '₦' + Number(n || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const todayStr = () => new Date().toLocaleDateString('en-CA');
const label = s => String(s || '').replace(/_/g, ' ');
const table = (heads, body) => `<div class="table-wrap"><table>
    <thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${body}</tbody></table></div>`;

let me = null;
let brands = [];
let people = [];

async function api(url, options = {}) {
    const isForm = options.form instanceof FormData;
    const res = await fetch(url, {
        method: options.method || 'GET',
        headers: isForm ? {} : { 'Content-Type': 'application/json' },
        body: isForm ? options.form : (options.body ? JSON.stringify(options.body) : undefined)
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
        window.location.href = '/login.html';
        throw new Error('Please log in again');
    }
    if (!res.ok) throw new Error(data.error || 'Something went wrong');
    return data;
}

function say(id, text, isError = false) {
    const el = $(id);
    el.textContent = text;
    el.className = isError ? 'error' : 'muted';
}

function fillSelects() {
    const brandOpts = brands.map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
    document.querySelectorAll('.brand-select').forEach(s => s.innerHTML = brandOpts);
    document.querySelectorAll('.method-select').forEach(s =>
        s.innerHTML = METHODS.map(m => `<option>${m}</option>`).join(''));
    document.querySelectorAll('.people-select').forEach(s =>
        s.innerHTML = '<option value="">Me (default)</option>' +
            people.map(p => `<option value="${p.id}">${esc(p.full_name)}</option>`).join(''));
}

// Opens a file picker and passes the chosen file to a callback
function pickFile(onPick) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,.jpg,.jpeg,.png';
    input.onchange = () => { if (input.files[0]) onPick(input.files[0]); };
    input.click();
}

async function downloadReceipt(kind, id) {
    const res = await fetch(`/api/finance/${kind}/${id}/receipt`);
    if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || 'Could not open the receipt');
    }
    const blob = await res.blob();
    const match = (res.headers.get('Content-Disposition') || '').match(/filename="?([^";]+)"?/);
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement('a'), { href: url, download: match ? match[1] : 'receipt' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

// ---------- TABS ----------
const loaders = {
    record: () => {},
    approvals: loadApprovals,
    payments: loadPayments,
    reconciliation: loadRecon,
    reports: runReport,
    records: loadRecords
};

function showTab(name) {
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.tab-panel').forEach(p => p.hidden = p.id !== 'tab-' + name);
    Promise.resolve(loaders[name]()).catch(err => alert(err.message));
}

// ---------- RECORDING ----------
$('expForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
        await api('/api/finance/expenses', { method: 'POST', form: new FormData(e.target) });
        e.target.reset();
        e.target.elements.expense_date.value = todayStr();
        say('expMsg', 'Expense recorded. It is now waiting for approval.');
    } catch (err) {
        say('expMsg', err.message, true);
    }
});

$('incForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
        await api('/api/finance/income', { method: 'POST', form: new FormData(e.target) });
        e.target.reset();
        e.target.elements.income_date.value = todayStr();
        say('incMsg', 'Income recorded. It is waiting to be verified.');
    } catch (err) {
        say('incMsg', err.message, true);
    }
});

// ---------- APPROVALS ----------
async function loadApprovals() {
    if (me.can_approve) {
        const rows = await api('/api/finance/expenses?status=pending_approval');
        $('approvalList').innerHTML = rows.length ? rows.map(e => `
            <div class="item-row">
                <strong>${esc(e.description)}</strong> · ${money(e.amount)} · ${esc(e.brand_name)} · ${esc(e.expense_date)}<br>
                <span class="muted">Recorded by ${esc(e.recorded_by)} · ${esc(e.payment_method)}${e.remarks ? ' · ' + esc(e.remarks) : ''}</span><br>
                ${e.amount > me.second_approval_over ? '<span class="pill">Needs two approvals</span> ' : ''}
                <span class="muted">${e.approvals.map(a => `${esc(a.approver)}: ${esc(a.decision)}`).join(' · ')}</span>
                <div class="inline">
                    ${e.has_receipt ? `<button class="btn btn-small" data-action="receipt" data-kind="expenses" data-id="${e.id}" type="button">View receipt</button>` : '<span class="muted">No receipt attached</span>'}
                    <button class="btn btn-small" data-action="decide" data-id="${e.id}" data-decision="approved" type="button">Approve</button>
                    <button class="btn btn-small btn-danger" data-action="decide" data-id="${e.id}" data-decision="rejected" type="button">Reject</button>
                </div>
            </div>`).join('') : '<p class="muted">No expenses are waiting for approval.</p>';
    }

    $('verifyCard').hidden = !me.can_pay;
    if (me.can_pay) {
        const rows = await api('/api/finance/income?status=recorded');
        $('verifyList').innerHTML = rows.length ? rows.map(i => `
            <div class="item-row">
                <strong>${esc(i.source)}</strong> · ${money(i.amount)} · ${esc(i.brand_name)} · ${esc(i.income_date)}<br>
                <span class="muted">Recorded by ${esc(i.recorded_by)} · ${esc(i.payment_method)}${i.transaction_reference ? ' · Ref ' + esc(i.transaction_reference) : ''}</span>
                <div class="inline">
                    ${i.has_receipt ? `<button class="btn btn-small" data-action="receipt" data-kind="income" data-id="${i.id}" type="button">View receipt</button>` : ''}
                    <button class="btn btn-small" data-action="verify" data-id="${i.id}" type="button">Verify</button>
                </div>
            </div>`).join('') : '<p class="muted">No income is waiting to be verified.</p>';
    }
}

// ---------- PAYMENTS ----------
async function loadPayments() {
    const rows = await api('/api/finance/expenses?payment=unpaid');
    $('payList').innerHTML = rows.length ? table(['Expense', 'Brand', 'Amount', 'Date', 'Proof', ''], rows.map(e => `<tr>
        <td>${esc(e.description)}<br><span class="muted">${esc(e.recorded_by)}</span></td>
        <td>${esc(e.brand_name)}</td>
        <td>${money(e.amount)}</td>
        <td>${esc(e.expense_date)}</td>
        <td>${e.has_receipt ? 'Attached' : '<span class="error">Missing</span>'}</td>
        <td class="actions">
            ${e.has_receipt ? `<button class="btn btn-small" data-action="receipt" data-kind="expenses" data-id="${e.id}" type="button">View proof</button>` : ''}
            <button class="btn btn-small" data-action="attach" data-kind="expenses" data-id="${e.id}" type="button">Attach proof</button>
            ${me.can_pay ? `<button class="btn btn-small" data-action="pay" data-id="${e.id}" type="button">Confirm payment</button>` : ''}
        </td>
    </tr>`).join('')) : '<p class="muted">Nothing is waiting to be paid.</p>';
}

// ---------- RECONCILIATION ----------
async function loadRecon() {
    const rows = await api('/api/finance/reconciliation/pending');
    $('reconList').innerHTML = rows.length ? table(['Date', 'Type', 'Item', 'Brand', 'Amount', 'Reference', ''], rows.map(r => `<tr>
        <td>${esc(r.record_date)}</td>
        <td>${esc(r.type)}</td>
        <td>${esc(r.label)}</td>
        <td>${esc(r.brand_name)}</td>
        <td>${money(r.amount)}</td>
        <td>${esc(r.reference || '—')}</td>
        <td><button class="btn btn-small" data-action="reconcile" data-type="${r.type}" data-id="${r.id}" data-amount="${r.amount}" type="button">Reconcile</button></td>
    </tr>`).join('')) : '<p class="muted">Everything is reconciled.</p>';
}

// ---------- REPORTS ----------
async function runReport() {
    const f = $('repForm').elements;
    const params = new URLSearchParams({
        group: f.group.value, from: f.from.value, to: f.to.value, brand_id: f.brand_id.value
    });
    const data = await api(`/api/finance/reports/summary?${params}`);
    const monthly = data.group === 'month';

    const heads = ['Period', 'Brand', 'Income recorded', 'Income verified', 'Income reconciled',
        'Expenses approved', 'Paid', 'Outstanding'];
    if (monthly) heads.push('Budget', 'Remaining');

    $('reportBox').innerHTML = data.rows.length
        ? `<p class="muted">Only reconciled income is confirmed against the bank.</p>` + table(heads, data.rows.map(r => `<tr>
            <td>${esc(r.period)}</td>
            <td>${esc(r.brand_name)}</td>
            <td>${money(r.income_recorded)}</td>
            <td>${money(r.income_verified)}</td>
            <td>${money(r.income_reconciled)}</td>
            <td>${money(r.expenses_approved)}</td>
            <td>${money(r.expenses_paid)}</td>
            <td>${money(r.expenses_outstanding)}</td>
            ${monthly ? `<td>${r.budget === null ? '—' : money(r.budget)}</td>
                         <td>${r.budget === null ? '—' : money(r.budget - r.expenses_approved)}</td>` : ''}
        </tr>`).join(''))
        : '<p class="muted">No figures for this period.</p>';
}

// ---------- ALL RECORDS ----------
async function loadRecords() {
    const status = $('expFilter').value;
    const exp = await api(`/api/finance/expenses${status ? '?status=' + status : ''}`);
    $('expList').innerHTML = exp.length ? table(['Date', 'Description', 'Brand', 'Amount', 'Status', 'Payment', 'Receipt'], exp.map(e => `<tr>
        <td>${esc(e.expense_date)}</td>
        <td>${esc(e.description)}<br><span class="muted">${esc(e.recorded_by)}</span></td>
        <td>${esc(e.brand_name)}</td>
        <td>${money(e.amount)}</td>
        <td>${esc(label(e.status))}</td>
        <td>${esc(label(e.payment_status))}${e.paid_on ? `<br><span class="muted">${esc(e.paid_on)}</span>` : ''}</td>
        <td>${e.has_receipt ? `<button class="btn btn-small" data-action="receipt" data-kind="expenses" data-id="${e.id}" type="button">Open</button>` : '—'}</td>
    </tr>`).join('')) : '<p class="muted">No expenses yet.</p>';

    const inc = await api('/api/finance/income');
    $('incList').innerHTML = inc.length ? table(['Date', 'Source', 'Brand', 'Amount', 'Status', 'Receipt'], inc.map(i => `<tr>
        <td>${esc(i.income_date)}</td>
        <td>${esc(i.source)}</td>
        <td>${esc(i.brand_name)}</td>
        <td>${money(i.amount)}</td>
        <td>${esc(label(i.status))}</td>
        <td>${i.has_receipt ? `<button class="btn btn-small" data-action="receipt" data-kind="income" data-id="${i.id}" type="button">Open</button>` : '—'}</td>
    </tr>`).join('')) : '<p class="muted">No income yet.</p>';
}

// ---------- BUTTON ACTIONS ----------
document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const { action, id, kind, decision, type, amount } = btn.dataset;

    try {
        if (action === 'receipt') {
            await downloadReceipt(kind, id);
            return;
        }

        if (action === 'attach') {
            pickFile(async (file) => {
                try {
                    const form = new FormData();
                    form.append('receipt', file);
                    await api(`/api/finance/${kind}/${id}/attach`, { method: 'POST', form });
                    alert('Proof attached.');
                    loadPayments();
                } catch (err) {
                    alert(err.message);
                }
            });
            return;
        }

        if (action === 'decide') {
            const remarks = prompt(decision === 'approved' ? 'Remarks (optional):' : 'Reason for rejecting (required):');
            if (remarks === null) return;
            if (decision === 'rejected' && !remarks.trim()) return alert('Please give a reason.');
            await api(`/api/finance/expenses/${id}/decide`, { method: 'POST', body: { decision, remarks } });
            loadApprovals();
            return;
        }

        if (action === 'verify') {
            if (!confirm('Confirm you have checked this income against its receipt or bank record?')) return;
            await api(`/api/finance/income/${id}/verify`, { method: 'POST', body: {} });
            loadApprovals();
            return;
        }

        if (action === 'pay') {
            const method = prompt(`Payment method (${METHODS.join(', ')}):`, 'Bank transfer');
            if (method === null) return;
            const reference = prompt('Payment reference or transaction number:');
            if (reference === null) return;
            await api(`/api/finance/expenses/${id}/pay`, {
                method: 'POST', body: { payment_method: method.trim(), payment_reference: reference }
            });
            loadPayments();
            return;
        }

        if (action === 'reconcile') {
            const bank_reference = prompt('Bank reference (from the bank statement):');
            if (!bank_reference) return;
            const bank_amount = prompt('Amount on the bank statement (₦):', amount);
            if (bank_amount === null) return;
            const bank_date = prompt('Date on the bank statement (YYYY-MM-DD):', todayStr());
            if (bank_date === null) return;
            await api('/api/finance/reconciliation', {
                method: 'POST',
                body: { type, record_id: Number(id), bank_reference, bank_amount, bank_date }
            });
            loadRecon();
        }
    } catch (err) {
        alert(err.message);
    }
});

// ---------- OTHER EVENTS ----------
document.querySelectorAll('.tab').forEach(btn =>
    btn.addEventListener('click', () => showTab(btn.dataset.tab)));

$('repForm').addEventListener('submit', (e) => {
    e.preventDefault();
    runReport().catch(err => alert(err.message));
});

$('budgetForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    try {
        await api('/api/finance/budgets', {
            method: 'POST',
            body: { brand_id: Number(f.brand_id.value), period_month: f.month.value, amount: f.amount.value }
        });
        say('budgetMsg', 'Budget saved.');
        runReport();
    } catch (err) {
        say('budgetMsg', err.message, true);
    }
});

$('expFilter').addEventListener('change', () => loadRecords().catch(err => alert(err.message)));

$('logoutBtn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/login.html';
});

// ---------- START ----------
async function init() {
    const who = await api('/api/auth/me');
    if (who.must_change_password) {
        window.location.href = '/portal.html';
        return;
    }
    $('who').textContent = `${who.full_name} (${label(who.group_role) || 'brand manager'})`;

    me = await api('/api/finance/me');
    const allBrands = await api('/api/brands');
    brands = allBrands.filter(b => me.brand_ids.includes(b.id));
    people = await api('/api/finance/people');
    fillSelects();

    $('thresholdText').textContent = Number(me.second_approval_over).toLocaleString('en-NG');
    const t = todayStr();
    $('expForm').elements.expense_date.value = t;
    $('incForm').elements.income_date.value = t;
    $('repForm').elements.from.value = `${t.slice(0, 8)}01`;
    $('repForm').elements.to.value = t;
    $('budgetForm').elements.month.value = t.slice(0, 7);

    $('tabApprovals').hidden = !me.can_approve;
    $('tabRecon').hidden = !me.can_reconcile;
    $('budgetCard').hidden = !me.can_budget;

    showTab('record');
}

init().catch(err => alert(err.message));