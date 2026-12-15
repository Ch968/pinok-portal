const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const $ = id => document.getElementById(id);
const todayStr = () => new Date().toLocaleDateString('en-CA');
const isoFromLocal = v => (v ? new Date(v).toISOString() : null);
const fmt = t => (t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const table = (heads, body) => `<div class="table-wrap"><table>
    <thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${body}</tbody></table></div>`;

let me = null;
let brands = [];
let people = [];
let openMeetingId = null;

const isAdmin = () => !!me && ['ceo', 'general_manager', 'secretary'].includes(me.group_role);
const canEditDocs = () => !!me && ['ceo', 'general_manager'].includes(me.group_role);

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

function fillSelects() {
    const brandOpts = '<option value="">— none —</option>' +
        brands.map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
    document.querySelectorAll('.brand-select').forEach(s => s.innerHTML = brandOpts);

    const peopleOpts = '<option value="">— none —</option>' +
        people.map(p => `<option value="${p.id}">${esc(p.full_name)}</option>`).join('');
    document.querySelectorAll('.people-select').forEach(s => s.innerHTML = peopleOpts);

    ['mtgAttendees', 'annPeople'].forEach(id => {
        const box = $(id);
        if (box) {
            box.innerHTML = people.map(p =>
                `<label class="check"><input type="checkbox" value="${p.id}"> ${esc(p.full_name)}</label>`).join('');
        }
    });
}

// ---------- TABS ----------
const loaders = {
    overview: () => loadOverview(),
    meetings: () => loadMeetings(),
    documents: () => loadDocuments(),
    announcements: () => loadAnnouncements(),
    leave: () => loadLeave(),
    visitors: () => loadVisitors()
};

function showTab(name) {
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.tab-panel').forEach(p => p.hidden = p.id !== 'tab-' + name);
    loaders[name]().catch(err => alert(err.message));
}

// ---------- OVERVIEW ----------
async function loadOverview() {
    const data = await api(`/api/secretary/overview?date=${$('ovDate').value}`);
    if (data.message) {
        $('ovCards').innerHTML = '';
        $('ovBox').innerHTML = `<p class="muted">${esc(data.message)}</p>`;
        return;
    }
    const p = data.pending;
    $('ovCards').innerHTML = `
        <div class="stat"><strong>${p.attendance_requests}</strong><span>Attendance requests to decide</span></div>
        <div class="stat"><strong>${p.leave_requests}</strong><span>Leave requests pending</span></div>
        <div class="stat"><strong>${p.overdue_tasks}</strong><span>Overdue tasks</span></div>`;
    $('ovBox').innerHTML = data.brands.length
        ? table(['Brand', 'Staff', 'Checked in', 'Missing check-in', 'Reports in', 'Missing reports'],
            data.brands.map(b => `<tr>
                <td>${esc(b.name)}</td><td>${b.staff}</td><td>${b.checked_in}</td>
                <td>${b.missing_checkin}</td><td>${b.reports_in}</td><td>${b.missing_reports}</td></tr>`).join(''))
        : '<p class="muted">No brands to show.</p>';
}

// ---------- MEETINGS ----------
async function loadMeetings() {
    const rows = await api('/api/secretary/meetings');
    $('meetingList').innerHTML = rows.length
        ? table(['When', 'Meeting', 'Brand', 'Status', 'Minutes', ''],
            rows.map(m => `<tr>
                <td>${fmt(m.meeting_at)}</td><td>${esc(m.title)}</td><td>${esc(m.brand_name || 'All')}</td>
                <td>${esc(m.status)}</td><td>${m.has_minutes ? 'Recorded' : 'Not yet'}</td>
                <td><button class="btn btn-small" data-action="open-meeting" data-id="${m.id}" type="button">Open</button></td>
            </tr>`).join(''))
        : '<p class="muted">No meetings yet.</p>';
}

async function openMeeting(id) {
    openMeetingId = id;
    const m = await api(`/api/secretary/meetings/${id}`);
    const box = $('meetingDetail');
    box.hidden = false;
    box.innerHTML = `
        <h2>${esc(m.title)}</h2>
        <p class="muted">${fmt(m.meeting_at)} ${m.location ? '· ' + esc(m.location) : ''} · ${esc(m.status)}</p>

        <h3>Attendance and minutes</h3>
        <div class="check-grid">${m.attendees.map(a =>
            `<label class="check"><input type="checkbox" class="att-box" value="${a.id}" ${a.attended ? 'checked' : ''}> ${esc(a.full_name)}</label>`
        ).join('') || '<span class="muted">No attendees recorded.</span>'}</div>
        <label>Minutes (at least 20 characters)
            <textarea id="minutesText" rows="6">${esc(m.minutes || '')}</textarea>
        </label>
        <button class="btn" data-action="save-minutes" type="button">Save minutes</button>

        <h3>Decisions and instructions</h3>
        ${m.decisions.length ? `<ul class="plain">${m.decisions.map(d => `<li>
            <strong>${esc(d.description)}</strong><br>
            <span class="muted">Responsible: ${esc(d.responsible || '—')} · Deadline: ${esc(d.deadline || '—')}</span>
            <div class="inline">
                <select class="dec-status" data-id="${d.id}">
                    ${['open', 'in_progress', 'done'].map(s =>
                        `<option value="${s}" ${s === d.status ? 'selected' : ''}>${s.replace('_', ' ')}</option>`).join('')}
                </select>
                <button class="btn btn-small" data-action="update-decision" data-id="${d.id}" type="button">Update</button>
            </div>
        </li>`).join('')}</ul>` : '<p class="muted">No decisions recorded yet.</p>'}

        <form data-form="add-decision" class="inline-form">
            <input name="description" placeholder="Decision or instruction" required>
            <select name="responsible_user_id">
                <option value="">Responsible person</option>
                ${people.map(p => `<option value="${p.id}">${esc(p.full_name)}</option>`).join('')}
            </select>
            <input type="date" name="deadline">
            <button class="btn btn-small" type="submit">Add decision</button>
        </form>`;
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function submitMeeting(form) {
    const f = form.elements;
    const attendee_ids = [...document.querySelectorAll('#mtgAttendees input:checked')].map(c => Number(c.value));
    await api('/api/secretary/meetings', {
        method: 'POST',
        body: {
            title: f.title.value,
            meeting_at: f.meeting_at.value,
            location: f.location.value,
            brand_id: f.brand_id.value,
            attendee_ids
        }
    });
    form.reset();
    fillSelects();
    say('mtgMsg', 'Meeting scheduled.');
    loadMeetings();
}

async function saveMinutes() {
    const attended_ids = [...document.querySelectorAll('.att-box:checked')].map(c => Number(c.value));
    await api(`/api/secretary/meetings/${openMeetingId}/minutes`, {
        method: 'POST',
        body: { minutes: $('minutesText').value, attended_ids }
    });
    alert('Minutes saved.');
    loadMeetings();
}

async function submitDecision(form) {
    const f = form.elements;
    await api(`/api/secretary/meetings/${openMeetingId}/decisions`, {
        method: 'POST',
        body: {
            description: f.description.value,
            responsible_user_id: f.responsible_user_id.value,
            deadline: f.deadline.value
        }
    });
    await openMeeting(openMeetingId);
}

async function updateDecision(id) {
    const status = document.querySelector(`.dec-status[data-id="${id}"]`).value;
    await api(`/api/secretary/decisions/${id}`, { method: 'PATCH', body: { status } });
    await openMeeting(openMeetingId);
}

// ---------- DOCUMENTS ----------
async function loadDocuments() {
    const f = $('searchForm').elements;
    const params = new URLSearchParams({
        q: f.q.value,
        category: f.category.value,
        brand_id: f.brand_id.value,
        from: f.from.value,
        to: f.to.value
    });
    const docs = await api(`/api/documents?${params}`);
    $('docResults').innerHTML = docs.length
        ? table(['Title', 'Category', 'Brand', 'Uploaded', ''],
            docs.map(d => `<tr>
                <td>${esc(d.title)} ${d.archived ? '<span class="pill pill-overdue">Archived</span>' : ''}
                    <br><span class="muted">${esc(d.original_name)}</span></td>
                <td>${esc(d.category.replace(/_/g, ' '))}</td>
                <td>${esc(d.brand_name || '—')}</td>
                <td>${esc(d.uploaded_on)}<br><span class="muted">${esc(d.uploaded_by)}</span></td>
                <td class="actions">
                    <button class="btn btn-small" data-action="download-doc" data-id="${d.id}" type="button">Download</button>
                    ${canEditDocs() && !d.archived
                        ? `<button class="btn btn-small btn-danger" data-action="archive-doc" data-id="${d.id}" type="button">Archive</button>`
                        : ''}
                </td>
            </tr>`).join(''))
        : '<p class="muted">No documents you are allowed to see match this search.</p>';
}

async function downloadDoc(id) {
    const res = await fetch(`/api/documents/${id}/download`);
    if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Could not download the document');
    }
    const blob = await res.blob();
    const match = (res.headers.get('Content-Disposition') || '').match(/filename="?([^";]+)"?/);
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement('a'), { href: url, download: match ? match[1] : 'document' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

async function submitUpload(form) {
    const res = await fetch('/api/documents', { method: 'POST', body: new FormData(form) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Upload failed');
    form.reset();
    say('uploadMsg', `"${data.title}" uploaded.`);
    loadDocuments();
}

// ---------- ANNOUNCEMENTS ----------
async function loadAnnouncements() {
    const mine = await api('/api/announcements/mine');
    $('annInbox').innerHTML = mine.length
        ? mine.map(a => `<div class="item-row">
            <strong>${esc(a.title)}</strong>
            ${a.is_read ? '' : '<span class="pill pill-submitted">New</span>'}
            <br><span class="muted">${fmt(a.created_at)}</span>
            <p>${esc(a.body)}</p>
            ${a.is_read ? '' : `<button class="btn btn-small" data-action="mark-read" data-id="${a.id}" type="button">Mark as read</button>`}
          </div>`).join('')
        : '<p class="muted">No announcements for you yet.</p>';

    if (isAdmin()) {
        const sent = await api('/api/announcements/manage');
        $('annSent').innerHTML = sent.length
            ? table(['Sent', 'Announcement', 'Audience', 'Read'],
                sent.map(a => `<tr>
                    <td>${fmt(a.created_at)}</td><td>${esc(a.title)}</td>
                    <td>${esc(a.audience === 'brand' ? a.brand_name : a.audience === 'department' ? a.department : a.audience)}</td>
                    <td>${Number(a.read_count)} of ${Number(a.recipients)}</td>
                </tr>`).join(''))
            : '<p class="muted">Nothing sent yet.</p>';
    }
}

async function submitAnnouncement(form) {
    const f = form.elements;
    const user_ids = [...document.querySelectorAll('#annPeople input:checked')].map(c => Number(c.value));
    await api('/api/announcements', {
        method: 'POST',
        body: {
            title: f.title.value,
            body: f.body.value,
            audience: f.audience.value,
            brand_id: f.brand_id.value,
            department: f.department.value,
            user_ids
        }
    });
    form.reset();
    fillSelects();
    say('annMsg', 'Announcement sent.');
    loadAnnouncements();
}

// ---------- LEAVE ----------
async function loadLeave() {
    const mine = await api('/api/leave/mine');
    $('leaveMine').innerHTML = mine.length
        ? table(['Type', 'From', 'To', 'Status', 'Note'],
            mine.map(l => `<tr>
                <td>${esc(l.leave_type)}</td><td>${esc(l.start_date)}</td><td>${esc(l.end_date)}</td>
                <td>${esc(l.status)}</td><td>${esc(l.decision_note || '')}</td>
            </tr>`).join(''))
        : '<p class="muted">You have not requested leave yet.</p>';

    const review = await api('/api/leave/to-review');
    $('leaveReview').innerHTML = review.length
        ? review.map(l => `<div class="item-row">
            <strong>${esc(l.full_name)}</strong> · ${esc(l.leave_type)} · ${esc(l.start_date)} to ${esc(l.end_date)}<br>
            <span class="muted">${esc(l.reason)}</span>
            <div class="inline">
                <button class="btn btn-small" data-action="leave-decide" data-id="${l.id}" data-decision="approved" type="button">Approve</button>
                <button class="btn btn-small btn-danger" data-action="leave-decide" data-id="${l.id}" data-decision="rejected" type="button">Reject</button>
            </div>
          </div>`).join('')
        : '<p class="muted">No leave requests waiting for you.</p>';
}

async function decideLeave(btn, id) {
    const decision = btn.dataset.decision;
    const note = prompt(decision === 'approved' ? 'Optional note:' : 'Reason for rejecting:');
    if (note === null) return;
    if (decision === 'rejected' && !note.trim()) return alert('Please give a reason for rejecting.');
    await api(`/api/leave/${id}/decide`, { method: 'POST', body: { decision, note } });
    loadLeave();
}

async function submitLeave(form) {
    const f = form.elements;
    await api('/api/leave', {
        method: 'POST',
        body: {
            leave_type: f.leave_type.value,
            start_date: f.start_date.value,
            end_date: f.end_date.value,
            reason: f.reason.value
        }
    });
    form.reset();
    say('leaveMsg', 'Leave request sent to your manager.');
    loadLeave();
}

// ---------- VISITORS ----------
async function loadVisitors() {
    const data = await api(`/api/secretary/visitors?date=${$('vDate').value}`);
    $('visitorList').innerHTML = data.visitors.length
        ? table(['Time', 'Visitor', 'Purpose', 'Host', 'Status', ''],
            data.visitors.map(v => `<tr>
                <td>${esc(v.visit_time)}</td>
                <td>${esc(v.visitor_name)}<br><span class="muted">${esc(v.contact || '')}</span></td>
                <td>${esc(v.purpose)}</td>
                <td>${esc(v.host || '—')}</td>
                <td><select class="visit-status">
                    ${['scheduled', 'arrived', 'completed', 'cancelled'].map(s =>
                        `<option value="${s}" ${s === v.status ? 'selected' : ''}>${s}</option>`).join('')}
                </select></td>
                <td><button class="btn btn-small" data-action="save-visit" data-id="${v.id}" type="button">Save</button></td>
            </tr>`).join(''))
        : '<p class="muted">No visitors recorded for this day.</p>';
}

async function saveVisit(btn, id) {
    const status = btn.closest('tr').querySelector('.visit-status').value;
    await api(`/api/secretary/visitors/${id}`, { method: 'PATCH', body: { status } });
    loadVisitors();
}

async function submitVisit(form) {
    const f = form.elements;
    await api('/api/secretary/visitors', {
        method: 'POST',
        body: {
            visitor_name: f.visitor_name.value,
            contact: f.contact.value,
            purpose: f.purpose.value,
            visit_at: isoFromLocal(f.visit_at.value),
            host_user_id: f.host_user_id.value,
            brand_id: f.brand_id.value
        }
    });
    form.reset();
    fillSelects();
    say('visitMsg', 'Visitor recorded.');
    loadVisitors();
}

// ---------- EVENTS ----------
document.querySelectorAll('.tab').forEach(btn =>
    btn.addEventListener('click', () => showTab(btn.dataset.tab)));

document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    try {
        switch (btn.dataset.action) {
            case 'open-meeting': await openMeeting(id); break;
            case 'save-minutes': await saveMinutes(); break;
            case 'update-decision': await updateDecision(id); break;
            case 'download-doc': await downloadDoc(id); break;
            case 'archive-doc':
                if (!confirm('Archive this document? Only the CEO and General Manager will be able to see it afterwards.')) break;
                await api(`/api/documents/${id}/archive`, { method: 'POST' });
                await loadDocuments();
                break;
            case 'mark-read':
                await api(`/api/announcements/${id}/read`, { method: 'POST' });
                await loadAnnouncements();
                break;
            case 'leave-decide': await decideLeave(btn, id); break;
            case 'save-visit': await saveVisit(btn, id); break;
        }
    } catch (err) {
        alert(err.message);
    }
});

document.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const name = form.id || form.dataset.form;
    try {
        switch (name) {
            case 'mtgForm': await submitMeeting(form); break;
            case 'add-decision': await submitDecision(form); break;
            case 'uploadForm': await submitUpload(form); break;
            case 'searchForm': await loadDocuments(); break;
            case 'annForm': await submitAnnouncement(form); break;
            case 'leaveForm': await submitLeave(form); break;
            case 'visitForm': await submitVisit(form); break;
        }
    } catch (err) {
        alert(err.message);
    }
});

$('ovRefresh').addEventListener('click', () => loadOverview().catch(err => alert(err.message)));
$('ovDate').addEventListener('change', () => loadOverview().catch(err => alert(err.message)));
$('vRefresh').addEventListener('click', () => loadVisitors().catch(err => alert(err.message)));
$('vDate').addEventListener('change', () => loadVisitors().catch(err => alert(err.message)));

$('logoutBtn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/login.html';
});

// ---------- START ----------
async function init() {
    me = await api('/api/auth/me');
    $('who').textContent = `${me.full_name} (${(me.group_role || 'staff').replace(/_/g, ' ')})`;
    if (me.must_change_password) {
        window.location.href = '/portal.html';
        return;
    }

    brands = await api('/api/brands');
    if (isAdmin()) people = await api('/api/secretary/people');
    fillSelects();

    document.querySelectorAll('.admin-tab').forEach(t => t.hidden = !isAdmin());
    document.querySelectorAll('.admin-only').forEach(el => el.hidden = !isAdmin());

    $('ovDate').value = todayStr();
    $('vDate').value = todayStr();

    showTab(isAdmin() ? 'overview' : 'announcements');
}

init().catch(err => alert(err.message));