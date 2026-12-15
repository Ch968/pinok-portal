const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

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

async function init() {
    const me = await api('/api/auth/me');
    if (me.must_change_password) {
        window.location.href = '/portal.html';
        return;
    }
    $('who').textContent = me.full_name;
    $('requiredNote').hidden = !me.two_factor_required;

    if (me.two_factor_enabled) {
        $('statusText').textContent = 'Two-factor login is ON. Each time you log in, you enter a code from your authenticator app.';
        $('disableBox').hidden = me.two_factor_required;
    } else {
        $('statusText').textContent = 'Two-factor login is OFF. Turn it on to protect your account.';
        $('setupBox').hidden = false;
    }
}

$('startSetup').addEventListener('click', async () => {
    $('setupMsg').textContent = '';
    try {
        const data = await api('/api/auth/2fa/setup', { method: 'POST' });
        $('qrImg').src = data.qr;
        $('secretText').textContent = data.secret;
        $('qrArea').hidden = false;
        $('startSetup').hidden = true;
    } catch (err) {
        $('setupMsg').textContent = err.message;
    }
});

$('confirmForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('setupMsg').textContent = '';
    try {
        const data = await api('/api/auth/2fa/confirm', {
            method: 'POST',
            body: { code: e.target.elements.code.value }
        });
        $('setupBox').hidden = true;
        $('codesList').textContent = data.recovery_codes.join('\n');
        $('codesBox').hidden = false;
    } catch (err) {
        $('setupMsg').textContent = err.message;
    }
});

$('doneBtn').addEventListener('click', () => {
    window.location.href = '/portal.html';
});

$('disableForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('disableMsg').textContent = '';
    try {
        await api('/api/auth/2fa/disable', {
            method: 'POST',
            body: { code: e.target.elements.code.value }
        });
        alert('Two-factor login has been turned off.');
        window.location.reload();
    } catch (err) {
        $('disableMsg').textContent = err.message;
    }
});

$('logoutBtn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/login.html';
});

init().catch(err => alert(err.message));