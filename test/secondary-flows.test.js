// Ba luồng phụ: từ chối đơn đăng ký, hoãn/bỏ hoãn nhiệm vụ, xóa AGV.
const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
async function serve(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-secondary-'));
  fs.writeFileSync(path.join(dir, 'tasks.json'), '[]');
  fs.copyFileSync(path.join(root, 'data/agv/agvs.xlsx'), path.join(dir, 'agvs.xlsx'));
  const socket = net.createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['src/server/server.js'], { cwd: root, stdio: 'ignore',
    env: { ...process.env, PORT: String(port), AGV_HOST: '127.0.0.1', AGV_TASKS_FILE: path.join(dir, 'tasks.json'),
      AGV_DISPATCH_FILE: path.join(dir, 'dispatches.json'), AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
      AGV_FILE: path.join(dir, 'agvs.xlsx'), AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl'),
      AGV_INCIDENT_FILE: path.join(dir, 'incidents.json'), AGV_ALERTS_FILE: path.join(dir, 'alerts.json') } });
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
  const admin = (await api('POST', '/api/login', { username: 'phuong', password: DEMO_PASSWORD })).data.token;
  return { api, status, admin, dir };
}
const task = (id, extra = {}) => ({ task_id: id, start_point: 'A-01', destination: 'D1-01', weight_kg: 10,
  deadline_at: new Date(Date.now() + 86400000).toISOString(), ...extra });

test('a rejected registration tells only its owner why and can be sent again', async t => {
  const { api, status, admin } = await serve(t);
  const register = password => status('POST', '/api/register', { fullName: 'Một', username: 'one', phone: '1', email: 'one@test.vn', password });
  const login = password => api('POST', '/api/login', { username: 'one', password });
  assert.equal(await register('mat-khau-1'), 201);
  assert.equal(await status('POST', '/api/members/one/reject', { reason: '' }, admin), 400);
  assert.equal(await status('POST', '/api/members/one/reject', { reason: 'Sai số điện thoại' }, admin), 200);
  assert.equal(await status('POST', '/api/members/one/approve', null, admin), 404);
  assert.deepEqual((await api('GET', '/api/members', null, admin)).data.members, []);
  assert.equal((await login('sai-mat-khau')).status, 401);
  const denied = await login('mat-khau-1');
  assert.equal(denied.status, 403); assert.match(denied.data.error, /Sai số điện thoại/);
  assert.equal(await register('mat-khau-2'), 201);
  assert.equal(await status('POST', '/api/members/one/approve', null, admin), 200);
  assert.equal((await login('mat-khau-2')).status, 200);
});

test('a held task keeps its hold through edits and imports until it is released', async t => {
  const { api, status, admin } = await serve(t);
  const find = async id => (await api('GET', '/api/tasks', null, admin)).data.tasks.find(item => item.task_id === id);
  await api('POST', '/api/tasks', task('T-1'), admin);
  assert.equal(await status('POST', '/api/tasks/T-1/hold', { reason: ' ' }, admin), 400);
  assert.equal(await status('POST', '/api/tasks/T-1/hold', { reason: 'Chờ hàng' }, admin), 200);
  assert.equal(await status('POST', '/api/tasks/T-1/hold', { reason: 'Chờ hàng' }, admin), 409);
  assert.equal(await status('PUT', '/api/tasks/T-1', task('T-1', { weight_kg: 20 }), admin), 200);
  assert.equal(await status('POST', '/api/tasks/import', { rows: [task('T-1', { weight_kg: 30 })] }, admin), 200);
  const held = await find('T-1');
  assert.deepEqual([held.hold_active, held.blocked_reason, held.weight_kg], [true, 'Chờ hàng', 30]);
  assert.deepEqual((await api('POST', '/api/tasks/matching/preview', { source: 'simulation' }, admin)).data.pairs, []);
  assert.equal(await status('POST', '/api/tasks/T-1/release', null, admin), 200);
  assert.equal(await status('POST', '/api/tasks/T-1/release', null, admin), 409);
  const preview = (await api('POST', '/api/tasks/matching/preview', { source: 'simulation' }, admin)).data;
  assert.equal(preview.pairs[0].task_id, 'T-1');
  const commit = await api('POST', '/api/tasks/matching/commit', { pairs: preview.pairs, run_id: preview.telemetry.run_id,
    dispatch_revision: preview.telemetry.dispatch_revision, preview_revision: preview.preview_revision }, admin);
  assert.equal(commit.status, 200);
  const agv = preview.pairs[0].agv_id;
  assert.equal(await status('POST', '/api/tasks/T-1/hold', { reason: 'Muộn rồi' }, admin), 409);
  // Xe đang có việc rồi gặp sự cố: cả hai trường hợp đều chưa được xóa.
  assert.equal(await status('DELETE', `/api/agvs/${agv}`, null, admin), 409);
  assert.equal(await status('POST', '/api/tasks/T-1/fault', { description: 'Xe dừng giữa đường' }, admin), 201);
  const blocked = await api('DELETE', `/api/agvs/${agv}`, null, admin);
  assert.equal(blocked.status, 409); assert.match(blocked.data.error, /sự cố/);
});

test('deleting an idle AGV keeps history and the simulation scenarios', async t => {
  const { api, status, admin } = await serve(t);
  const config = (await api('GET', '/api/agvs/AGV-02', null, admin)).data.agv;
  assert.equal(await status('DELETE', '/api/agvs/AGV-02', null, admin), 200);
  assert.equal(await status('DELETE', '/api/agvs/AGV-02', null, admin), 404);
  const ids = async (url, pick) => (await api('GET', url, null, admin)).data[pick].map(item => item.agv_id);
  assert.ok(!(await ids('/api/agvs', 'agvs')).includes('AGV-02'));
  assert.ok(!(await ids('/api/simulation/state', 'agvs')).includes('AGV-02'));
  const history = (await api('GET', '/api/history?category=agv&agv_id=AGV-02', null, admin)).data;
  assert.equal(history.items[0].action, 'delete');
  assert.equal(await status('POST', '/api/sandbox/select', { id: 'shelf_collision' }, admin), 200);
  assert.ok((await ids('/api/sandbox/state', 'agvs')).includes('AGV-02'));
  assert.equal(await status('GET', '/api/sandbox/plan', null, admin), 200);
  assert.equal(await status('POST', '/api/agvs', config, admin), 201);
  for (const id of (await ids('/api/agvs', 'agvs')).slice(1)) assert.equal(await status('DELETE', `/api/agvs/${id}`, null, admin), 200);
  assert.equal(await status('DELETE', `/api/agvs/${(await ids('/api/agvs', 'agvs'))[0]}`, null, admin), 409);
});
