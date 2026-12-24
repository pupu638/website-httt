const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

test('login errors, temporary lock, and admin account deactivation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-login-flows-'));
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const dbFile = path.join(dir, 'accounts.json');
  const clockFile = path.join(dir, 'now.txt'), preloadFile = path.join(dir, 'clock.cjs');
  let now = Date.now(), child;
  const setNow = value => { now = value; fs.writeFileSync(clockFile, String(now)); };
  setNow(now);
  fs.writeFileSync(preloadFile, `const fs = require('node:fs');
    Date.now = () => Number(fs.readFileSync(process.env.AGV_TEST_CLOCK_FILE, 'utf8'));`);
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  async function start() {
    child = spawn(process.execPath, ['--require', preloadFile, 'src/server/server.js'], {
      cwd: path.resolve(__dirname, '..'), stdio: 'ignore',
      env: { ...process.env, PORT: String(port), AGV_ACCOUNTS_FILE: dbFile,
        AGV_TEST_CLOCK_FILE: clockFile, AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl') }
    });
    for (let attempt = 0; attempt < 100; attempt++) {
      try { if ((await fetch(base)).ok) return; } catch {}
      if (child.exitCode !== null || attempt === 99) throw Error('Server did not start');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await start();
  async function api(url, token, method = 'GET', body) {
    const response = await fetch(base + url, { method, headers: {
      'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {})
    }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json(), headers: response.headers };
  }
  const login = (username, password) => api('/api/login', null, 'POST', { username, password });
  let admin = (await login('phuong', DEMO_PASSWORD)).data.token;
  assert.equal((await api('/api/register', null, 'POST', {
    fullName: 'Test Member', username: 'member', phone: '1', email: 'm@test.invalid', password: 'secret123'
  })).status, 201);
  assert.equal((await api('/api/members/member/approve', admin, 'POST')).status, 200);
  let member = (await login('member', 'secret123')).data.token;

  const unknown = await login('unknown', 'wrong');
  const wrong = await login('member', 'wrong');
  assert.equal(unknown.status, 401);
  assert.equal(wrong.status, 401);
  assert.equal(unknown.data.error, wrong.data.error);
  const second = await login('member', 'wrong');
  assert.equal(second.status, 401);
  assert.equal(second.data.error, wrong.data.error);
  // Consecutive failures count even when more than 15 minutes pass between attempts.
  setNow(now + 16 * 60 * 1000);
  const third = await login(' MEMBER ', 'wrong');
  assert.equal(third.status, 401);
  assert.match(third.data.error, /sai mật khẩu 3 lần/);
  assert.match(third.data.error, /Sai 5 lần sẽ bị khóa đăng nhập trong 10 phút/);
  await stop();
  await start();
  admin = (await login('phuong', DEMO_PASSWORD)).data.token;
  const fourth = await login('member', 'wrong');
  assert.equal(fourth.status, 401);
  assert.match(fourth.data.error, /sai mật khẩu 4 lần/);
  assert.match(fourth.data.error, /Sai 5 lần sẽ bị khóa đăng nhập trong 10 phút/);

  // A successful login before the limit resets the counter.
  const successful = await login('member', 'secret123');
  assert.equal(successful.status, 200);
  member = successful.data.token;
  assert.equal((await login('member', 'wrong')).data.error, wrong.data.error);
  for (let attempt = 2; attempt <= 4; attempt++) assert.equal((await login('member', 'wrong')).status, 401);
  const fifth = await login('member', 'wrong');
  assert.equal(fifth.status, 429);
  assert.match(fifth.data.error, /sai mật khẩu 5 lần.*10 phút/);
  assert.equal(fifth.data.retryAfterSeconds, 600);
  assert.equal(fifth.headers.get('retry-after'), '600');
  const readAccount = () => JSON.parse(fs.readFileSync(dbFile, 'utf8')).accounts.find(item => item.username === 'member');
  const lockedUntil = readAccount().loginLockedUntil;
  assert.equal(lockedUntil, now + 10 * 60 * 1000);
  assert.equal((await login('member', 'secret123')).status, 429);
  assert.equal((await api('/api/session', member)).status, 200);
  assert.equal((await login('phuong', DEMO_PASSWORD)).status, 200, 'another account remains able to log in');
  await stop();
  await start();
  admin = (await login('phuong', DEMO_PASSWORD)).data.token;
  setNow(lockedUntil - 1);
  const stillLocked = await login('MeMbEr', 'secret123');
  assert.equal(stillLocked.status, 429);
  assert.equal(stillLocked.data.retryAfterSeconds, 1);
  assert.equal(stillLocked.headers.get('retry-after'), '1');
  assert.equal((await login('member', 'wrong')).status, 429);
  assert.equal(readAccount().loginLockedUntil, lockedUntil, 'blocked attempts do not extend the lock');
  setNow(lockedUntil);
  const firstAfterExpiry = await login('member', 'wrong');
  assert.equal(firstAfterExpiry.status, 401);
  assert.equal(firstAfterExpiry.data.error, wrong.data.error);
  assert.deepEqual(readAccount().loginFailures, [now]);
  assert.equal(readAccount().loginLockedUntil, null);
  const afterExpiry = await login('member', 'secret123');
  assert.equal(afterExpiry.status, 200, JSON.stringify(afterExpiry.data));
  member = afterExpiry.data.token;
  assert.deepEqual(readAccount().loginFailures, []);

  // Incorrect passwords for an unknown account never receive account-specific warnings.
  for (let attempt = 0; attempt < 5; attempt++) {
    const unknownAgain = await login('unknown', 'wrong');
    assert.equal(unknownAgain.status, 401);
    assert.equal(unknownAgain.data.error, unknown.data.error);
  }

  assert.equal((await api('/api/accounts/member', member, 'PATCH', { active: false })).status, 403);
  assert.equal((await api('/api/accounts/member', admin, 'PATCH', { active: false })).status, 200);
  assert.equal((await api('/api/session', member)).status, 401);
  const disabled = await login('member', 'secret123');
  assert.equal(disabled.status, 403);
  assert.match(disabled.data.error, /vô hiệu hóa/);
  assert.equal((await login('member', 'wrong')).data.error, wrong.data.error);
  assert.equal((await api('/api/accounts/member', admin, 'PATCH', { active: true })).status, 200);
  assert.equal((await login('member', 'secret123')).status, 200);
});
