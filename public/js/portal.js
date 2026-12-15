const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const $ = id => document.getElementById(id);

let me = null;
let allBrands = [];
let staffById = {};
const isAdmin = () => me && ['ceo', 'general_manager'].includes(me.group_role);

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

function setMsg(id, text, isError = false) {
    const el = $(id);
    el.textContent = text;
    el.className = isError ? 'error' : 'muted';
}

async function init() {
    me = await api('/api/auth/me');
    $('who').textContent = `${me.full_name} (${me.group_role ? me.group_role.replace(/_/g, ' ') : 'staff'})`;
        if (me.two_factor_setup_required && !me.must_change_password) {
        window.location.href = '/security.html';
        return;
    }

    $('mustChange').hidden = !me.must_change_password;
    $('mainSections').hidden = me.must_change_password;
    if (me.must_change_password) return;

    document.querySelectorAll('.admin-only').forEach(el => el.hidden = !isAdmin());
    document.querySelectorAll('.ceo-only').forEach(el => el.hidden = me.group_role !== 'ceo');

    await Promise.all([loadBrands(), loadStaff()]);
}

// ---------- BRANDS ----------
async function loadBrands() {
    allBrands = await api('/api/brands');
    $('brandList').innerHTML = allBrands.length
        ? allBrands.map(b => `<span class="chip">${esc(b.name)}</span>`).join('')
        : '<p class="muted">No brands yet.</p>';

    $('staffBrands').innerHTML = allBrands.map(b => `
        <div class="brand-row">
            <label><input type="checkbox" class="brand-check" value="${b.id}"> ${esc(b.name)}</label>
            <select class="brand-role" data-brand="${b.id}">
                <option value="staff">Staff</option>
                <option value="brand_manager">Brand manager</option>
            </select>
        </div>`).join('');
}

$('brandForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = e.target.name.value;
    try {
        await api('/api/brands', { method: 'POST', body: { name } });
        e.target.reset();
        setMsg('brandMsg', 'Brand added.');
        loadBrands();
    } catch (err) {
        setMsg('brandMsg', err.message, true);
    }
});

// ---------- STAFF ----------
async function loadStaff() {
    const box = $('staffList');
    try {
        const people = await api('/api/staff');
        staffById = Object.fromEntries(people.map(p => [p.id, p]));

        if (!people.length) {
            box.innerHTML = '<p class="muted">No staff records yet.</p>';
        } else {
            box.innerHTML = `
                <table>
                    <thead><tr>
                        <th>Name</th><th>Email</th><th>Position</th><th>Brands</th><th>Status</th>
                        ${isAdmin() ? '<th>Actions</th>' : ''}
                    </tr></thead>
                    <tbody>${people.map(rowHtml).join('')}</tbody>
                </table>`;
        }
        $('newStaffBox').hidden = !isAdmin();
    } catch (err) {
        box.innerHTML = `<p class="error">${esc(err.message)}</p>`;
        $('newStaffBox').hidden = true;
    }
}
function rowHtml(p) {
    const brands = p.brands.length
        ? p.brands.map(b => `${esc(b.name)} (${b.brand_role === 'brand_manager' ? 'manager' : 'staff'})`).join('<br>')
        : '—';
    const position = `${esc(p.position || '')}${p.department ? `<br><span class="muted">${esc(p.department)}</span>` : ''}`;
    const actions = isAdmin() ? `
        <td class="actions">
            <button class="btn btn-small" data-action="edit" data-id="${p.id}">Edit</button>
            <button class="btn btn-small" data-action="reset" data-id="${p.id}">Reset password</button>
            <button class="btn btn-small" data-action="reset2fa" data-id="${p.id}">Reset 2FA</button>
            <button class="btn btn-small ${p.active ? 'btn-danger' : ''}"
                    data-action="toggle" data-id="${p.id}" data-make-active="${!p.active}">
                ${p.active ? 'Deactivate' : 'Activate'}
            </button>
        </td>` : '';

    return `<tr class="${p.active ? '' : 'inactive'}">
        <td>${esc(p.full_name)}</td>
        <td>${esc(p.email)}</td>
        <td>${position}</td>
        <td>${brands}</td>
        <td>${p.active ? 'Active' : 'Inactive'}</td>
        ${actions}
    </tr>`;
}


async function editStaff(id) {
    const p = staffById[id];
    const phone = prompt('Phone number:', p.phone || '');
    if (phone === null) return;
    const position = prompt('Position:', p.position || '');
    if (position === null) return;
    const department = prompt('Department:', p.department || '');
    if (department === null) return;

    try {
        await api(`/api/staff/${id}`, { method: 'PATCH', body: { phone, position, department } });
        loadStaff();
    } catch (err) {
        alert(err.message);
    }
}

async function toggleActive(id, makeActive) {
    const verb = makeActive ? 'activate' : 'deactivate';
    if (!confirm(`Are you sure you want to ${verb} ${staffById[id].full_name}?`)) return;
    try {
        await api(`/api/staff/${id}`, { method: 'PATCH', body: { active: makeActive } });
        loadStaff();
    } catch (err) {
        alert(err.message);
    }
}

async function resetPassword(id) {
    const p = staffById[id];
    if (!confirm(`Create a new temporary password for ${p.full_name}?`)) return;
    try {
        const data = await api(`/api/staff/${id}/reset-password`, { method: 'POST' });
        alert(`Temporary password for ${p.full_name}:\n\n${data.temporary_password}\n\nGive it to them privately. They must change it at login.`);
    } catch (err) {
        alert(err.message);
    }
}

async function reset2fa(id) {
    const p = staffById[id];
    if (!confirm(`Turn off two-factor login for ${p.full_name}? They will set it up again at their next login.`)) return;
    try {
        await api(`/api/staff/${id}/reset-2fa`, { method: 'POST' });
        alert('Two-factor login has been reset.');
    } catch (err) {
        alert(err.message);
    }
}

$('staffForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const brands = [...document.querySelectorAll('.brand-check:checked')].map(cb => ({
        brand_id: Number(cb.value),
        brand_role: document.querySelector(`.brand-role[data-brand="${cb.value}"]`).value
    }));

    const payload = {
        full_name: f.full_name.value,
        email: f.email.value,
        phone: f.phone.value,
        position: f.position.value,
        department: f.department.value,
        employment_date: f.employment_date.value,
        group_role: f.group_role ? f.group_role.value : '',
        brands
    };

    const box = $('tempBox');
    try {
        const created = await api('/api/staff', { method: 'POST', body: payload });
        box.hidden = false;
        box.innerHTML = `<strong>${esc(created.full_name)} has been added.</strong><br>
            Temporary password (shown once): <code>${esc(created.temporary_password)}</code><br>
            Give it to them privately. They must change it at first login.`;
        f.reset();
        loadStaff();
    } catch (err) {
        box.hidden = false;
        box.innerHTML = `<span class="error">${esc(err.message)}</span>`;
    }
});

// ---------- MY ACCOUNT ----------
$('passwordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.new_password.value !== f.confirm_password.value) {
        setMsg('pwMsg', 'The new passwords do not match.', true);
        return;
    }
    try {
        await api('/api/auth/change-password', {
            method: 'POST',
            body: { current: f.current_password.value, new: f.new_password.value }
        });
        f.reset();
        setMsg('pwMsg', 'Password changed successfully.');
        await init();
    } catch (err) {
        setMsg('pwMsg', err.message, true);
    }
});

$('logoutBtn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/login.html';
});

// Handles Edit, Reset password, and Activate/Deactivate clicks in the staff table
$('staffList').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;

    const id = Number(btn.dataset.id);
    if (btn.dataset.action === 'edit') editStaff(id);
    if (btn.dataset.action === 'reset') resetPassword(id);
    if (btn.dataset.action === 'toggle') toggleActive(id, btn.dataset.makeActive === 'true');
    if (btn.dataset.action === 'reset2fa') reset2fa(id);
});
init().catch(err => console.error(err));