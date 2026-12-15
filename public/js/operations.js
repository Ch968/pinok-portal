const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const $ = id => document.getElementById(id);
const hhmm = t => t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';
const statusLabel = s => ({
    pending: 'Pending', in_progress: 'In progress', under_review: 'Under review', completed: 'Completed'
}[s] || s);
const iso = v => (v ? new Date(v).toISOString() : null);
const shiftDays = (dateStr, days) => {
    const d = new Date(dateStr + 'T12:00:00');
    d.setDate(d.getDate() + days);
    return d.toISOString().slice(0, 10);
};
const listHtml = (items, render, emptyText) => items.length
    ? `<ul class="plain">${items.map(i => `<li>${render(i)}</li>`).join('')}</ul>`
    : `<p class="muted">${emptyText}</p>`;

let today = '';
let myBrands = [];
let managedBrands = [];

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

function say(id, text, isError = false) {
    const el = $(id);
    el.textContent = text;
    el.className = isError ? 'error' : 'muted';
}

function fillBrandSelects() {
    const opts = list => list.map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
    document.querySelectorAll('.my-brand').forEach(s => s.innerHTML = opts(myBrands));
    document.querySelectorAll('.managed-brand').forEach(s => s.innerHTML = opts(managedBrands));
}

// ---------- ATTENDANCE ----------
async function loadAttendance() {
    const info = await api('/api/attendance/today');
    $('todayList').innerHTML = info.records.length
        ? `<table><thead><tr><th>Brand</th><th>In</th><th>Out</th><th>Status</th></tr></thead><tbody>
           ${info.records.map(r => `<tr>
             <td>${esc(r.brand_name)}</td><td>${hhmm(r.check_in)}</td><td>${hhmm(r.check_out)}</td>
             <td>${r.status === 'late' ? 'Late' : 'On time'}</td></tr>`).join('')}
           </tbody></table>`
        : '<p class="muted">No check-ins yet today.</p>';

    const history = await api('/api/attendance/mine');
    $('history').innerHTML = history.length
        ? `<table><thead><tr><th>Date</th><th>Brand</th><th>In</th><th>Out</th></tr></thead><tbody>
           ${history.map(r => `<tr><td>${esc(r.work_date)}</td><td>${esc(r.brand_name)}</td>
             <td>${hhmm(r.check_in)}</td><td>${hhmm(r.check_out)}</td></tr>`).join('')}
           </tbody></table>`
        : '<p class="muted">No attendance in the last 30 days.</p>';
}

async function attendanceAction(path) {
    try {
        await api(`/api/attendance/${path}`, { method: 'POST', body: { brand_id: Number($('attBrand').value) } });
        say('attMsg', path === 'check-in' ? 'Checked in. Have a productive day.' : 'Checked out. Thank you.');
    } catch (err) {
        say('attMsg', err.message, true);
    }
    loadAttendance();
}

$('btnCheckIn').addEventListener('click', () => attendanceAction('check-in'));
$('btnCheckOut').addEventListener('click', () => attendanceAction('check-out'));

$('reqForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    try {
        await api('/api/attendance/requests', {
            method: 'POST',
            body: {
                brand_id: Number(f.brand_id.value),
                work_date: f.work_date.value,
                request_type: f.request_type.value,
                reason: f.reason.value,
                requested_check_in: iso(f.requested_check_in.value),
                requested_check_out: iso(f.requested_check_out.value)
            }
        });
        e.target.reset();
        f.work_date.value = today;
        say('reqMsg', 'Request sent to your manager.');
    } catch (err) {
        say('reqMsg', err.message, true);
    }
    loadRequests();
});

async function loadRequests() {
    const rows = await api('/api/attendance/requests/mine');
    $('myRequests').innerHTML = listHtml(rows, r => `
        <strong>${esc(r.work_date)} · ${esc(r.brand_name)}</strong> · ${esc(r.request_type)}<br>
        <span class="muted">${esc(r.reason)}</span><br>
        Status: <strong>${esc(r.status)}</strong>${r.decision_note ? ` — ${esc(r.decision_note)}` : ''}
    `, 'No requests yet.');
}

// ---------- DAILY REPORTS ----------
$('reportForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    try {
        await api('/api/reports', {
            method: 'POST',
            body: {
                brand_id: Number(f.brand_id.value),
                report_date: f.report_date.value,
                tasks_done: f.tasks_done.value,
                work_not_done: f.work_not_done.value,
                challenges: f.challenges.value
            }
        });
        say('reportMsg', 'Report submitted.');
        f.tasks_done.value = '';
        f.work_not_done.value = '';
        f.challenges.value = '';
    } catch (err) {
        say('reportMsg', err.message, true);
    }
    loadReports();
});

async function loadReports() {
    const rows = await api('/api/reports/mine');
    $('myReports').innerHTML = listHtml(rows, r => `
        <strong>${esc(r.report_date)} · ${esc(r.brand_name)}</strong>
        <span class="pill pill-${esc(r.status)}">${esc(r.status.replace('_', ' '))}</span><br>
        <span class="muted">${esc(r.tasks_done)}</span>
        ${r.manager_comment ? `<br><em>Manager: ${esc(r.manager_comment)}</em>` : ''}
    `, 'No reports yet.');
}

// ---------- MY TASKS ----------
async function loadMyTasks() {
    const rows = await api('/api/tasks/mine');
    $('myTasks').innerHTML = rows.length ? rows.map(t => `
        <div class="item-row task-card">
            <strong>${esc(t.title)}</strong>
            <span class="muted"> · ${esc(t.brand_name)} · ${esc(t.priority)} priority</span>
            ${t.overdue ? '<span class="pill pill-overdue">Overdue</span>' : ''}
            <br><span class="muted">Due ${esc(t.due_date || 'not set')} · Now: ${statusLabel(t.status)}</span>
            ${t.description ? `<p>${esc(t.description)}</p>` : ''}
            ${t.status === 'completed' ? '' : `
                <div class="inline">
                    <select class="task-status">
                        <option value="in_progress">In progress</option>
                        <option value="under_review">Done, send for review</option>
                        <option value="pending">Pending</option>
                    </select>
                    <input class="task-note" placeholder="Note (required for review; explain any delay)">
                    <button class="btn btn-small task-update" data-id="${t.id}" type="button">Update</button>
                </div>`}
        </div>`).join('') : '<p class="muted">No tasks assigned to you.</p>';
}

// ---------- MANAGER ----------
async function loadManager() {
    const brandId = $('mgrBrand').value;
    const date = $('mgrDate').value || today;
    if (!brandId) return;

    const [checkins, reports, requests, reviews, tasks, staff] = await Promise.all([
        api(`/api/attendance/missing?brand_id=${brandId}&date=${date}`),
        api(`/api/reports/missing?brand_id=${brandId}&date=${date}`),
        api('/api/attendance/requests/to-review'),
        api(`/api/reports/review?brand_id=${brandId}&date=${date}`),
        api(`/api/tasks?brand_id=${brandId}`),
        api('/api/staff')
    ]);

    $('missingCheckins').innerHTML = listHtml(checkins.missing, p => esc(p.full_name), 'Everyone has checked in.');
    $('missingReports').innerHTML = listHtml(reports.missing, p => esc(p.full_name), 'All reports are in.');

    $('requestsToReview').innerHTML = requests.length ? requests.map(r => `
        <div class="item-row">
            <strong>${esc(r.full_name)}</strong> · ${esc(r.brand_name)} · ${esc(r.work_date)} · ${esc(r.request_type)}<br>
            <span class="muted">${esc(r.reason)}</span>
            ${r.requested_check_in ? `<br>Requested: in ${hhmm(r.requested_check_in)}${r.requested_check_out ? `, out ${hhmm(r.requested_check_out)}` : ''}` : ''}
            <div class="inline">
                <button class="btn btn-small req-decide" data-id="${r.id}" data-decision="approved" type="button">Approve</button>
                <button class="btn btn-small btn-danger req-decide" data-id="${r.id}" data-decision="rejected" type="button">Reject</button>
            </div>
        </div>`).join('') : '<p class="muted">No pending requests.</p>';

    $('reportsToReview').innerHTML = reviews.reports.length ? reviews.reports.map(r => `
        <div class="item-row">
            <strong>${esc(r.full_name)}</strong> · ${esc(r.brand_name)}
            <span class="pill pill-${esc(r.status)}">${esc(r.status.replace('_', ' '))}</span>
            <p><strong>Done:</strong> ${esc(r.tasks_done)}</p>
            ${r.work_not_done ? `<p><strong>Not done:</strong> ${esc(r.work_not_done)}</p>` : ''}
            ${r.challenges ? `<p><strong>Challenges:</strong> ${esc(r.challenges)}</p>` : ''}
            ${r.manager_comment ? `<p class="muted">Your comment: ${esc(r.manager_comment)}</p>` : ''}
            <div class="inline">
                <button class="btn btn-small rep-action" data-id="${r.id}" data-action="comment" type="button">Comment</button>
                <button class="btn btn-small rep-action" data-id="${r.id}" data-action="request_correction" type="button">Request correction</button>
                <button class="btn btn-small rep-action" data-id="${r.id}" data-action="mark_reviewed" type="button">Mark reviewed</button>
            </div>
        </div>`).join('') : '<p class="muted">No reports submitted for this date.</p>';

    const statusOptions = current => ['pending', 'in_progress', 'under_review', 'completed']
        .map(s => `<option value="${s}" ${s === current ? 'selected' : ''}>${statusLabel(s)}</option>`).join('');
    $('brandTasks').innerHTML = tasks.length ? tasks.map(t => `
        <div class="item-row">
            <strong>${esc(t.title)}</strong> ${t.overdue ? '<span class="pill pill-overdue">Overdue</span>' : ''}<br>
            <span class="muted">${esc(t.priority)} · due ${esc(t.due_date || '—')} · ${t.assignees.map(a => esc(a.name)).join(', ') || 'Unassigned'}</span>
            <div class="inline">
                <select class="mgr-status">${statusOptions(t.status)}</select>
                <button class="btn btn-small mgr-task-update" data-id="${t.id}" type="button">Set status</button>
            </div>
        </div>`).join('') : '<p class="muted">No tasks for this brand yet.</p>';

    const members = staff.filter(p => p.active && p.brands.some(b => String(b.brand_id) === String(brandId)));
    $('assigneeBoxes').innerHTML = members.length
        ? members.map(p => `<label class="check"><input type="checkbox" name="assignee" value="${p.id}"> ${esc(p.full_name)}</label>`).join('')
        : '<p class="muted">No active staff in this brand yet.</p>';
}

$('mgrBrand').addEventListener('change', loadManager);
$('mgrDate').addEventListener('change', loadManager);
$('mgrRefresh').addEventListener('click', loadManager);

$('taskForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const assignee_ids = [...document.querySelectorAll('input[name=assignee]:checked')].map(c => Number(c.value));
    try {
        await api('/api/tasks', {
            method: 'POST',
            body: {
                brand_id: Number($('mgrBrand').value),
                title: f.title.value,
                description: f.description.value,
                priority: f.priority.value,
                due_date: f.due_date.value,
                assignee_ids
            }
        });
        e.target.reset();
        say('taskMsg', 'Task created and assigned.');
    } catch (err) {
        say('taskMsg', err.message, true);
    }
    loadManager();
});

$('loadSummary').addEventListener('click', async () => {
    try {
        const data = await api(`/api/attendance/summary?brand_id=${$('mgrBrand').value}&from=${$('sumFrom').value}&to=${$('sumTo').value}`);
        $('summaryBox').innerHTML = data.rows.length
            ? `<table><thead><tr><th>Name</th><th>Days checked in</th><th>Late</th><th>Missing check-out</th></tr></thead><tbody>
               ${data.rows.map(r => `<tr><td>${esc(r.full_name)}</td><td>${Number(r.days_checked_in)}</td>
                 <td>${Number(r.late_days)}</td><td>${Number(r.missing_checkout)}</td></tr>`).join('')}
               </tbody></table>`
            : '<p class="muted">No staff in this brand.</p>';
    } catch (err) {
        $('summaryBox').innerHTML = `<p class="error">${esc(err.message)}</p>`;
    }
});

// ---------- CLICK HANDLING (no inline onclick, to satisfy the security policy) ----------
document.addEventListener('click', async (e) => {
    const taskBtn = e.target.closest('.task-update');
    if (taskBtn) {
        const card = taskBtn.closest('.task-card');
        try {
            await api(`/api/tasks/${taskBtn.dataset.id}/updates`, {
                method: 'POST',
                body: {
                    status: card.querySelector('.task-status').value,
                    note: card.querySelector('.task-note').value
                }
            });
        } catch (err) {
            alert(err.message);
        }
        return loadMyTasks();
    }

    const mgrTaskBtn = e.target.closest('.mgr-task-update');
    if (mgrTaskBtn) {
        const status = mgrTaskBtn.parentElement.querySelector('.mgr-status').value;
        let note = null;
        if (status === 'under_review') {
            note = prompt('What should the reviewer check?');
            if (!note) return;
        }
        try {
            await api(`/api/tasks/${mgrTaskBtn.dataset.id}/updates`, { method: 'POST', body: { status, note } });
        } catch (err) {
            alert(err.message);
        }
        return loadManager();
    }

    const decideBtn = e.target.closest('.req-decide');
    if (decideBtn) {
        const decision = decideBtn.dataset.decision;
        const note = prompt(decision === 'approved' ? 'Optional note for the staff member:' : 'Reason for rejecting:');
        if (note === null) return;
        if (decision === 'rejected' && !note.trim()) return alert('Please give a reason for rejecting.');
        try {
            await api(`/api/attendance/requests/${decideBtn.dataset.id}/decide`, {
                method: 'POST',
                body: { decision, note }
            });
        } catch (err) {
            alert(err.message);
        }
        return loadManager();
    }

    const repBtn = e.target.closest('.rep-action');
    if (repBtn) {
        const action = repBtn.dataset.action;
        let comment = null;
        if (action !== 'mark_reviewed') {
            comment = prompt(action === 'comment' ? 'Comment for the staff member:' : 'What needs correcting?');
            if (comment === null) return;
        } else if (!confirm('Mark this report as reviewed? It cannot be changed afterwards.')) {
            return;
        }
        try {
            await api(`/api/reports/${repBtn.dataset.id}/review`, { method: 'POST', body: { action, comment } });
        } catch (err) {
            alert(err.message);
        }
        return loadManager();
    }
});

$('logoutBtn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/login.html';
});

// ---------- START ----------
async function init() {
    const me = await api('/api/auth/me');
    $('who').textContent = me.full_name;
    if (me.must_change_password) {
        window.location.href = '/portal.html';
        return;
    }

    myBrands = me.brands.map(b => ({ id: b.brand_id, name: b.name }));
    managedBrands = me.group_wide
        ? (await api('/api/brands')).map(b => ({ id: b.id, name: b.name }))
        : me.brands.filter(b => b.brand_role === 'brand_manager').map(b => ({ id: b.brand_id, name: b.name }));

    const info = await api('/api/attendance/today');
    today = info.today;
    fillBrandSelects();
    $('reqForm').elements.work_date.value = today;
    $('reportDate').value = today;
    $('mgrDate').value = today;
    $('sumTo').value = today;
    $('sumFrom').value = shiftDays(today, -6);

    if (managedBrands.length) {
        $('managerArea').hidden = false;
        await loadManager();
    }

    await Promise.all([loadAttendance(), loadRequests(), loadReports(), loadMyTasks()]);
}

init().catch(err => alert(err.message));