// Quy tắc nhập liệu và phân quyền: tài khoản, nhiệm vụ, điều khiển chung.
const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('account rules, task rules and admin-only shared controls', async t => {
  const root = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-input-rules-'));
  fs.writeFileSync(path.join(dir, 'tasks.json'), '[]');
  const socket = net.createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['src/server/server.js'], { cwd: root, stdio: 'ignore',
    env: { ...process.env, PORT: String(port), AGV_HOST: '127.0.0.1', AGV_TASKS_FILE: path.join(dir, 'tasks.json'),
      AGV_DISPATCH_FILE: path.join(dir, 'dispatches.json'), AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
      AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl'), AGV_INCIDENT_FILE: path.join(dir, 'incidents.json'),
      AGV_ALERTS_FILE: path.join(dir, 'alerts.json') } });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(base)).ok) break; } catch {}
    if (child.exitCode !== null || attempt === 99) throw Error('Server did not start');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const api = async (method, url, body, token) => {
    const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  };
  const status = async (...args) => (await api(...args)).status;
  const register = (username, email, password = 'mat-khau-1') => status('POST', '/api/register', { fullName: username, username, phone: '1', email, password });
  const admin = (await api('POST', '/api/login', { username: 'phuong', password: DEMO_PASSWORD })).data.token;

  assert.equal(await register('one', 'one@test.vn', '1234567'), 400);
  assert.equal(await register('one', 'one@test'), 400);
  assert.equal(await register('one', 'one@test.vn'), 201);
  assert.equal(await register('two', 'ONE@test.vn'), 409);
  assert.equal(await register('two', 'two@test.vn'), 201);
  assert.equal(await status('POST', '/api/members/one/approve', null, admin), 200);
  assert.equal(await status('POST', '/api/members/one/approve', null, admin), 404);
  assert.deepEqual((await api('GET', '/api/members', null, admin)).data.members.map(item => item.username), ['two']);
  assert.equal(await register('three', 'one@test.vn'), 409);

  const member = (await api('POST', '/api/login', { username: 'one', password: 'mat-khau-1' })).data.token;
  const profile = { fullName: 'One', email: 'one@test.vn' };
  assert.equal(await status('PUT', '/api/me', { ...profile, currentPassword: 'mat-khau-1', newPassword: '123' }, member), 400);
  assert.equal(await status('PUT', '/api/me', { ...profile, email: 'two@test.vn' }, member), 409);
  assert.equal(await status('PUT', '/api/me', profile, member), 200);
  assert.equal(await status('PATCH', '/api/accounts/one', { password: '123' }, admin), 400);

  const task = (id, hours, extra = {}) => ({ task_id: id, start_point: 'A-01', destination: 'D1-01', weight_kg: 10,
    deadline_at: new Date(Date.now() + hours * 3600000).toISOString(), ...extra });
  assert.equal(await status('POST', '/api/tasks', task('T-1', -1), member), 400);
  assert.equal(await status('POST', '/api/tasks', task('T-1', 5, { destination: 'A-01' }), member), 400);
  assert.equal(await status('POST', '/api/tasks', task('T-1', 5), member), 201);
  assert.equal(await status('PUT', '/api/tasks/T-1', task('T-1', -1), member), 400);
  assert.equal(await status('POST', '/api/tasks/import', { rows: [task('T-2', 5), task('T-3', -1)] }, member), 400);

  assert.equal(await status('POST', '/api/simulation/control', { action: 'reset' }, member), 403);
  assert.equal(await status('POST', '/api/dispatch/auto', { enabled: true }, member), 403);
  assert.equal(await status('POST', '/api/simulation/control', { action: 'pause' }, member), 200);
  assert.equal(await status('POST', '/api/simulation/control', { action: 'reset' }, admin), 200);
});
