const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

test('local password reset lifecycle', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-password-reset-'));
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const dbFile = path.join(dir, 'accounts.json'), outbox = path.join(dir, 'outbox.jsonl');
  let child;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill(); await exited;
    }
  }
  async function start() {
    // Even inherited cloud settings must not cause this local launcher to contact a service.
    child = spawn(process.execPath, ['tools/start-local.js'], {
      cwd: path.resolve(__dirname, '..'), stdio: 'ignore', env: { ...process.env,
        PORT: String(port), AGV_ACCOUNTS_FILE: dbFile, AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl'),
        AGV_RESET_MAIL_OUTBOX: outbox, NODE_ENV: 'production', AGV_STORAGE: 'supabase',
        SUPABASE_URL: 'https://unused.invalid', SUPABASE_SECRET_KEY: 'sb_secret_not_used',
        AGV_PUBLIC_URL: 'https://unused.invalid', AGV_RESET_MAIL_MODE: 'resend' }
    });
    for (let attempt = 0; attempt < 100; attempt++) {
      try { if ((await fetch(base)).ok) return; } catch {}
      if (child.exitCode !== null || attempt === 99) throw Error('Server did not start');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await start();
  async function api(url, token, body) {
    const response = await fetch(base + url, { method: body ? 'POST' : 'GET', headers: {
      'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {})
    }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  }
  const login = password => api('/api/login', null, { username: 'member', password });
  const request = (email = 'member@test.invalid') => api('/api/password-reset/request', null, { email });
  const confirm = (token, password, confirmPassword = password) => api('/api/password-reset/confirm', null, { token, password, confirmPassword });
  const check = token => api('/api/password-reset/check', null, { token });
  const mails = () => fs.existsSync(outbox) ? fs.readFileSync(outbox, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const latestToken = () => new URLSearchParams(new URL(mails().at(-1).link).hash.slice(1)).get('token');
  const account = () => JSON.parse(fs.readFileSync(dbFile, 'utf8')).accounts.find(item => item.username === 'member');
  function updateAccount(values) {
    const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    Object.assign(db.accounts.find(item => item.username === 'member'), values);
    fs.writeFileSync(dbFile, JSON.stringify(db));
  }
  let admin = (await api('/api/login', null, { username: 'phuong', password: DEMO_PASSWORD })).data.token;
  async function setActive(active) {
    const response = await fetch(base + '/api/accounts/member', { method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin}` }, body: JSON.stringify({ active }) });
    assert.equal(response.status, 200);
  }
  await api('/api/register', null, { fullName: 'Member', username: 'member', phone: '1', email: 'member@test.invalid', password: 'old-password' });
  await fetch(base + '/api/members/member/approve', { method: 'POST', headers: { Authorization: `Bearer ${admin}` } });
  const oldSessions = [(await login('old-password')).data.token, (await login('old-password')).data.token];
  let token;
  await t.test('validates email, hides account existence, and throttles requests without exposing links', async () => {
    assert.equal((await request('invalid')).status, 400);
    const unknown = await request('unknown@test.invalid');
    assert.equal(unknown.status, 200);
    assert.equal(mails().length, 0);
    const requested = await request(' MEMBER@test.invalid ');
    assert.equal(requested.status, 200);
    assert.deepEqual(requested.data, unknown.data);
    assert.match(requested.data.message, /hộp thư thử nghiệm/);
    assert.deepEqual((await request()).data, requested.data);
    assert.equal(mails().length, 1);
    const link = new URL(mails()[0].link);
    assert.equal(link.origin, base);
    assert.equal(link.searchParams.get('screen'), 'reset');
    token = latestToken();
    assert.ok(token);
    assert.equal(JSON.stringify(requested.data).includes(token), false);
    assert.notEqual(account().resetTokenHash, token);
    // Compare timestamps issued by the same process: Windows clocks can differ by a few ms.
    const issued = account();
    assert.equal(issued.resetTokenExpiresAt - issued.resetRequestedAt, 15 * 60 * 1000);
    assert.ok(issued.resetTokenExpiresAt > Date.now());
    assert.equal((await check(token)).status, 200);
    assert.equal((await api('/api/session', oldSessions[0])).status, 200, 'request alone does not revoke a session');
  });
  await t.test('validates password and confirmation without consuming the link or unlocking the account', async () => {
    for (let attempt = 0; attempt < 5; attempt++) await login('wrong');
    assert.equal((await login('old-password')).status, 429);
    assert.equal((await confirm(token, 'short')).status, 400);
    assert.equal((await confirm(token, 'new-password', 'different-password')).status, 400);
    assert.equal((await api('/api/password-reset/confirm', null, { token, password: 'new-password' })).status, 400);
    assert.equal((await confirm(token, 'a'.repeat(1025))).status, 400);
    assert.equal((await confirm(token, 'é'.repeat(513))).status, 400);
    assert.equal((await check('invalid')).status, 400);
    assert.equal((await check(token)).status, 200);
    assert.equal((await login('old-password')).status, 429);
  });
  await t.test('uses the link once, unlocks temporary login lock and revokes all old sessions', async () => {
    const results = await Promise.all([confirm(token, 'new-password'), confirm(token, 'new-password')]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 400]);
    assert.deepEqual(account().loginFailures, []);
    assert.equal(account().loginLockedUntil, null);
    assert.equal(account().resetTokenHash, null);
    assert.equal(account().resetTokenExpiresAt, null);
    for (const session of oldSessions) assert.equal((await api('/api/session', session)).status, 401);
    assert.equal((await check(token)).status, 400);
    assert.equal((await confirm(token, 'another-password')).status, 400);
    assert.equal((await login('old-password')).status, 401);
    assert.equal((await login('new-password')).status, 200);
  });
  await t.test('a new request replaces the old link, and expired links cannot change a password', async () => {
    assert.equal((await request()).status, 200);
    const previous = latestToken();
    updateAccount({ resetRequestedAt: 1 });
    assert.equal((await request()).status, 200);
    const current = latestToken();
    assert.notEqual(current, previous);
    assert.equal((await check(previous)).status, 400);
    assert.equal((await confirm(previous, 'another-password')).status, 400);
    updateAccount({ resetTokenExpiresAt: 1 });
    assert.equal((await check(current)).status, 400);
    assert.equal((await confirm(current, 'another-password')).status, 400);
    assert.equal((await login('new-password')).status, 200);
  });
  await t.test('admin-disabled and pending accounts cannot receive or use reset links', async () => {
    updateAccount({ resetRequestedAt: 1 });
    await request();
    const disabledToken = latestToken();
    await setActive(false);
    const count = mails().length;
    assert.deepEqual((await request()).data, (await request('unknown@test.invalid')).data);
    assert.equal(mails().length, count);
    assert.equal((await check(disabledToken)).status, 400);
    assert.equal((await confirm(disabledToken, 'another-password')).status, 400);
    assert.equal((await login('new-password')).status, 403);
    assert.equal(account().active, false);
    await api('/api/register', null, { fullName: 'Pending', username: 'pending', phone: '1', email: 'pending@test.invalid', password: 'pending-password' });
    assert.deepEqual((await request('pending@test.invalid')).data, (await request('unknown@test.invalid')).data);
    assert.equal(mails().length, count);
    await setActive(true);
  });
  await t.test('failed local delivery reports failure, clears the unusable link, and permits retry', async () => {
    fs.renameSync(outbox, outbox + '.backup');
    fs.mkdirSync(outbox);
    try {
      assert.equal((await request()).status, 503);
      assert.equal(account().resetTokenHash, null);
      assert.equal(account().resetRequestedAt, null);
    } finally {
      fs.rmdirSync(outbox);
      fs.renameSync(outbox + '.backup', outbox);
    }
    assert.equal((await request()).status, 200);
    assert.equal((await check(latestToken())).status, 200);
  });
  await t.test('restart keeps the reset link and the saved new password usable', async () => {
    const persistedToken = latestToken();
    await stop(); await start();
    admin = (await api('/api/login', null, { username: 'phuong', password: DEMO_PASSWORD })).data.token;
    assert.equal((await login('new-password')).status, 200);
    assert.equal((await check(persistedToken)).status, 200);
    assert.equal((await confirm(persistedToken, 'final-password')).status, 200);
    assert.equal((await login('new-password')).status, 401);
    assert.equal((await login('final-password')).status, 200);
  });
});
