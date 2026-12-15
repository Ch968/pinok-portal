const loginForm = document.getElementById('loginForm');
const codeForm = document.getElementById('codeForm');
const msg = document.getElementById('msg');
const codeMsg = document.getElementById('codeMsg');

async function post(url, body) {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data };
}

loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    msg.textContent = '';
    const { ok, data } = await post('/api/auth/login', {
        email: loginForm.elements.email.value,
        password: loginForm.elements.password.value
    });

    if (!ok) {
        msg.textContent = data.error || 'Login failed. Please try again.';
        return;
    }
    // Two-factor accounts move to the code step
    if (data.need_code) {
        loginForm.hidden = true;
        codeForm.hidden = false;
        codeForm.elements.code.focus();
        return;
    }
    window.location.href = '/portal.html';
});

codeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    codeMsg.textContent = '';
    const { ok, data } = await post('/api/auth/2fa/verify', { code: codeForm.elements.code.value });

    if (!ok) {
        codeMsg.textContent = data.error || 'Verification failed. Please try again.';
        return;
    }
    window.location.href = '/portal.html';
});