const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const $ = id => document.getElementById(id);
const money = n => 'NGN ' + Number(n || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = v => (v === null || v === undefined ? '—' : v + '%');
const todayStr = () => new Date().toLocaleDateString('en-CA');
const monthStart = () => todayStr().slice(0, 8) + '01';
const yearStart = () => todayStr().slice(0, 4) + '-01-01';
const when = t => (t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const table = (heads, body) => `<div class="table-wrap"><table>
    <thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${body}</tbody></table></div>`;

let me = null;
let brands = [];

async function api(url, options = {}) {
    const res = await fetch(url, {
        method: options.method || 'GET',
        headers: { 'Content-Type': 'application/json' },
        body: options.body ? JSON.stringify(options.body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
        window.location.href = '/login.html';
        throw new Error('Please log in again');
    }
    if (!res.ok) throw new Error(data.error || 'Something went wrong');
    return data;
}

function applyRange(form, which) {
    form.elements.from.value = which === 'year' ? yearStart() : monthStart();
    form.elements.to.value = todayStr();
}

function fillBrandSelect(select, includeAll) {
    const opts = brands.map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
    select.innerHTML = (includeAll ? '<option value="">All brands</option>' : '') + opts;
}

// ---------- TABS ----------
const loaders = {
    alerts: loadAlerts,
    dashboard: loadDashboard,
    performance: loadPerformance,
    audit: loadAudit
};

function showTab(name) {
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.tab-panel').forEach(p => p.hidden = p.id !== 'tab-' + name);
    if (loaders[name]) loaders[name]().catch(err => alert(err.message));
}

// ---------- ALERTS ----------
async function loadAlerts() {
    const rows = await api('/api/management/alerts');
    $('alertList').innerHTML = rows.length
        ? rows.map(a => `<div class="item-row alert-${esc(a.level)}">
            ${esc(a.message)}
            ${a.link ? ` <a href="/${esc(a.link)}" class="link">Open →</a>` : ''}
          </div>`).join('')
        : '<p class="muted">Nothing needs your attention right now.</p>';
}

// ---------- DASHBOARD ----------
async function loadDashboard() {
    const f = $('dashForm').elements;
    const params = new URLSearchParams({
        date: f.date.value, from: f.from.value, to: f.to.value,
        brand_id: f.brand_id.value, department: f.department.value
    });
    const d = await api(`/api/management/dashboard?${params}`);
    if (d.empty) {
        $('dashCards').innerHTML = '';
        $('dashBrands').innerHTML = '<p class="muted">No brands yet.</p>';
        return;
    }
    const t = d.totals;

    $('dashNote').textContent = d.workday ? '' : 'This day is a weekend, so attendance and report gaps may not apply.';

    $('dashCards').innerHTML = [
        [`Brand check-ins on ${d.date}`, `${d.checked_in} of ${d.pairs}`],
        ['Reports missing on this day', d.reports_missing.length],
        ['Income recorded (period)', money(t.income_recorded)],
        ['Expenses paid (period)', money(t.expenses_paid)],
        ['Expenses outstanding', money(t.expenses_outstanding)],
        ['Tasks overdue', t.tasks_overdue],
        ['Expenses awaiting approval', d.pending.expenses_pending],
        ['Leave waiting for approval', d.pending.leave_pending],
        ['Attendance requests to decide', d.pending.attendance_requests]
    ].map(([label, value]) => `<div class="stat"><strong>${esc(value)}</strong><span>${esc(label)}</span></div>`).join('');

    $('dashNotIn').innerHTML = d.not_checked_in.length
        ? table(['Staff', 'Brand', 'Department'], d.not_checked_in.map(r =>
            `<tr><td>${esc(r.full_name)}</td><td>${esc(r.brand_name)}</td><td>${esc(r.department)}</td></tr>`).join(''))
        : '<p class="muted">Everyone has checked in.</p>';

    $('dashReports').innerHTML = d.reports_missing.length
        ? table(['Staff', 'Brand', 'Department'], d.reports_missing.map(r =>
            `<tr><td>${esc(r.full_name)}</td><td>${esc(r.brand_name)}</td><td>${esc(r.department)}</td></tr>`).join(''))
        : '<p class="muted">All reports are in.</p>';

    $('dashBrands').innerHTML = d.brands.length
        ? table(['Brand', 'Staff', 'Attendance', 'Reports', 'Tasks overdue', 'Income verified', 'Expenses paid', 'Outstanding', 'Budget used'],
            d.brands.map(b => `<tr>
                <td>${esc(b.brand_name)}</td><td>${b.staff}</td><td>${pct(b.attendance_rate)}</td>
                <td>${pct(b.report_rate)}</td><td>${b.tasks_overdue}</td><td>${money(b.income_verified)}</td>
                <td>${money(b.expenses_paid)}</td><td>${money(b.expenses_outstanding)}</td>
                <td>${pct(b.budget_used_pct)}</td></tr>`).join(''))
        : '<p class="muted">No brands yet.</p>';

    $('dashMeetings').innerHTML = d.upcoming_meetings.length
        ? `<ul class="plain">${d.upcoming_meetings.map(m => `<li>
            <strong>${esc(m.title)}</strong><br>
            <span class="muted">${when(m.meeting_at)} · ${esc(m.brand_name || 'Group')}${m.location ? ' · ' + esc(m.location) : ''}</span>
          </li>`).join('')}</ul>`
        : '<p class="muted">No upcoming meetings.</p>';

    $('dashActivity').innerHTML = d.recent_activity.length
        ? `<ul class="plain">${d.recent_activity.map(a => `<li>
            <span class="muted">${when(a.created_at)}</span><br>
            ${esc(a.actor)}: ${esc(a.action.replace(/_/g, ' '))}
          </li>`).join('')}</ul>`
        : '<p class="muted">No activity yet.</p>';
}

// ---------- PERFORMANCE ----------
async function loadPerformance() {
    const f = $('perfForm').elements;
    const params = new URLSearchParams({ from: f.from.value, to: f.to.value, brand_id: f.brand_id.value });
    const data = await api(`/api/management/performance?${params}`);

    $('perfBox').innerHTML = data.rows.length
        ? table(['Brand', 'Staff', 'Attendance', 'Late', 'Reports', 'Tasks', 'Done', 'Overdue',
                 'Income verified', 'Expenses paid', 'Outstanding', 'Budget', 'Budget used'],
            data.rows.map(b => `<tr>
                <td>${esc(b.brand_name)}</td><td>${b.staff}</td><td>${pct(b.attendance_rate)}</td>
                <td>${b.late_checkins}</td><td>${pct(b.report_rate)}</td><td>${b.tasks_total}</td>
                <td>${b.tasks_completed}</td><td>${b.tasks_overdue}</td><td>${money(b.income_verified)}</td>
                <td>${money(b.expenses_paid)}</td><td>${money(b.expenses_outstanding)}</td>
                <td>${money(b.budget)}</td><td>${pct(b.budget_used_pct)}</td></tr>`).join(''))
        : '<p class="muted">No brands in your scope for this period.</p>';
}

// ---------- AUDIT ----------
async function loadAudit() {
    const f = $('auditForm').elements;
    const params = new URLSearchParams({
        from: f.from.value, to: f.to.value, actor_id: f.actor_id.value,
        action: f.action.value, entity: f.entity.value
    });
    const rows = await api(`/api/management/audit?${params}`);

    $('auditBox').innerHTML = rows.length
        ? table(['When', 'Person', 'Action', 'Record', 'Details'], rows.map(r => `<tr>
            <td>${when(r.created_at)}</td>
            <td>${esc(r.actor)}</td>
            <td>${esc(r.action.replace(/_/g, ' '))}</td>
            <td>${esc(r.entity)} ${esc(r.entity_id || '')}</td>
            <td class="muted small">${esc(JSON.stringify(r.details || {})).slice(0, 160)}</td>
          </tr>`).join(''))
        : '<p class="muted">No entries match.</p>';
}

// ---------- EXPORT ----------
$('exportForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const params = new URLSearchParams({
        type: f.type.value, format: f.format.value,
        from: f.from.value, to: f.to.value, brand_id: f.brand_id.value
    });

    try {
        const res = await fetch(`/api/management/export?${params}`);
        if (!res.ok) {
            const d = await res.json().catch(() => ({}));
            throw new Error(d.error || 'Could not create the report');
        }
        const blob = await res.blob();
        const match = (res.headers.get('Content-Disposition') || '').match(/filename="?([^";]+)"?/);
        const url = URL.createObjectURL(blob);
        const a = Object.assign(document.createElement('a'), { href: url, download: match ? match[1] : 'report' });
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        $('exportMsg').className = 'muted';
        $('exportMsg').textContent = 'Report downloaded.';
    } catch (err) {
        $('exportMsg').className = 'error';
        $('exportMsg').textContent = err.message;
    }
});

// ---------- EVENTS ----------
document.querySelectorAll('.tab').forEach(btn =>
    btn.addEventListener('click', () => showTab(btn.dataset.tab)));

document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-range]');
    if (!btn) return;
    const form = btn.closest('form');
    applyRange(form, btn.dataset.range);
    if (form.id === 'dashForm') loadDashboard().catch(err => alert(err.message));
    if (form.id === 'perfForm') loadPerformance().catch(err => alert(err.message));
});

$('dashForm').addEventListener('submit', (e) => {
    e.preventDefault();
    loadDashboard().catch(err => alert(err.message));
});

$('perfForm').addEventListener('submit', (e) => {
    e.preventDefault();
    loadPerformance().catch(err => alert(err.message));
});

$('auditForm').addEventListener('submit', (e) => {
    e.preventDefault();
    loadAudit().catch(err => alert(err.message));
});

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
    $('who').textContent = who.full_name;

    me = await api('/api/management/me');
    const all = await api('/api/brands');
    brands = all.filter(b => me.group_wide || me.brand_ids.includes(b.id));

    ['dashForm', 'perfForm', 'exportForm'].forEach(id => fillBrandSelect($(id).elements.brand_id, true));

    if (me.can_audit) {
        const people = await api('/api/secretary/people');
        $('auditForm').elements.actor_id.innerHTML =
            '<option value="">Anyone</option>' +
            people.map(p => `<option value="${p.id}">${esc(p.full_name)}</option>`).join('');
    }

    if (me.export_types.length) {
        $('exportType').innerHTML = me.export_types
            .map(t => `<option value="${esc(t.key)}">${esc(t.label)}</option>`).join('');
    }

    $('tabDash').hidden = !me.can_dashboard;
    $('tabPerf').hidden = !me.can_performance;
    $('tabReports').hidden = !me.can_reports;
    $('tabAudit').hidden = !me.can_audit;

    $('dashForm').elements.date.value = todayStr();
    applyRange($('dashForm'), 'month');
    applyRange($('perfForm'), 'month');
    applyRange($('exportForm'), 'month');
    applyRange($('auditForm'), 'month');

    showTab('alerts');
}

init().catch(err => alert(err.message));