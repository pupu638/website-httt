const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('admin permissions, running configuration guard, cancellation acknowledgement', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-admin-cancel-'));
  const socket = net.createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(dir, 'tasks.json'), '[]');
  fs.writeFileSync(path.join(dir, 'dispatches.json'), '{"revision":0,"records":[]}');
  const child = spawn(process.execPath, ['src/server/server.js'], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore',
    env: { ...process.env, PORT: String(port), AGV_TASKS_FILE: path.join(dir, 'tasks.json'),
      AGV_DISPATCH_FILE: path.join(dir, 'dispatches.json'), AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
      AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl') } });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch(base)).ok) break; } catch {}
    if (child.exitCode !== null || attempt === 99) throw Error('Server did not start');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  async function api(url, token, method = 'GET', body) {
    const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  }
  const admin = (await api('/api/login', null, 'POST', { username: 'phuong', password: DEMO_PASSWORD })).data.token;
  await api('/api/register', null, 'POST', { fullName: 'Test Employee', username: 'employee', phone: '1', email: 'e@test.invalid', password: 'employee123' });
  assert.equal((await api('/api/members/employee/approve', admin, 'POST')).status, 200);
  const employee = (await api('/api/login', null, 'POST', { username: 'employee', password: 'employee123' })).data.token;
  assert.equal((await api('/api/accounts', employee)).status, 403);
  assert.equal((await api('/api/me', employee, 'PUT', { fullName: 'Updated', email: 'e@test.invalid' })).status, 200);
  assert.equal((await api('/api/accounts/employee', admin, 'PATCH', { active: false })).status, 200);
  assert.equal((await api('/api/session', employee)).status, 401);
  assert.equal((await api('/api/login', null, 'POST', { username: 'employee', password: 'employee123' })).status, 403);
  assert.equal((await api('/api/accounts/employee', admin, 'PATCH', { active: true, role: 'admin' })).status, 200);
  assert.equal((await api('/api/login', null, 'POST', { username: 'employee', password: 'employee123' })).data.role, 'admin');
  const deadline = new Date(Date.now() + 86400000).toISOString();
  assert.equal((await api('/api/tasks', admin, 'POST', { task_id: 'CANCEL-1', start_point: 'A-01',
    destination: 'D1-01', weight_kg: 50, deadline_at: deadline })).status, 201);
  const preview = (await api('/api/tasks/matching/preview', admin, 'POST', { source: 'simulation' })).data;
  assert.ok(preview.pairs.length);
  const pair = preview.pairs[0];
  const committed = await api('/api/tasks/matching/commit', admin, 'POST', { run_id: preview.telemetry.run_id,
    dispatch_revision: preview.telemetry.dispatch_revision, preview_revision: preview.preview_revision,
    pairs: [{ task_id: pair.task_id, agv_id: pair.agv_id }] });
  assert.equal(committed.status, 200);
  assert.equal(committed.data.assigned[0].controller_ack, 'accepted');
  assert.equal((await api(`/api/agvs/${pair.agv_id}`, admin, 'PUT', {})).status, 409);
  const map = (await api('/api/warehouse/maps/current', admin)).data.map;
  assert.equal((await api('/api/warehouse/maps', admin, 'POST', map)).status, 409);
  const cancelled = await api('/api/tasks/CANCEL-1/cancel', admin, 'POST');
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.task.status, 'Đã hủy');
  assert.equal(cancelled.data.task.controller_ack, 'cancelled');
  const live = (await api('/api/agv/realtime', admin)).data;
  const vehicle = live.agvs.find(item => item.agv_id === pair.agv_id);
  assert.equal(vehicle.operating_state, 'idle');
  assert.equal(vehicle.task_id, null);
  assert.ok(live.events.some(item => item.task_id === 'CANCEL-1' && item.event_type === 'task_cancelled'));
  assert.equal((await api('/api/tasks/CANCEL-1/cancel', admin, 'POST')).status, 409);
  assert.equal((await api('/api/tasks', admin)).data.tasks[0].status, 'Đã hủy');
  assert.ok((await api('/api/history?q=CANCEL-1', admin)).data.items.some(item => item.action === 'cancel'));
});
