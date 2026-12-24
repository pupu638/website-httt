const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('deferred AGV disable, map impact on waiting tasks, and import row issues', async t => {
  const root = path.resolve(__dirname, '..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-map-flows-'));
  const warehouseDir = path.join(dir, 'warehouse');
  fs.cpSync(path.join(root, 'data', 'warehouse'), warehouseDir, { recursive: true });
  const agvFile = path.join(dir, 'agvs.xlsx');
  fs.copyFileSync(path.join(root, 'data', 'agv', 'agvs.xlsx'), agvFile);
  const tasksFile = path.join(dir, 'tasks.json');
  fs.writeFileSync(tasksFile, '[]');
  const socket = net.createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['src/server/server.js'], { cwd: root, stdio: 'ignore',
    env: { ...process.env, PORT: String(port), AGV_FILE: agvFile, AGV_WAREHOUSE_DIR: warehouseDir,
      AGV_TASKS_FILE: tasksFile, AGV_DISPATCH_FILE: path.join(dir, 'dispatches.json'),
      AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'), AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl') } });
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
  const originalMap = (await api('/api/warehouse/maps/current', admin)).data.map;
  const initialMap = structuredClone(originalMap);
  initialMap.service_points.push({ id: 'TEST-POINT', approach_node: 'A-01' });
  assert.equal((await api(`/api/warehouse/maps/${initialMap.map_id}`, admin, 'PUT', initialMap)).status, 200);
  const deadline = new Date(Date.now() + 86400000).toISOString();
  assert.equal((await api('/api/tasks', admin, 'POST', { task_id: 'MAP-TEST', start_point: 'TEST-POINT',
    destination: 'DOCK-1', deadline_at: deadline, weight_kg: 10 })).status, 201);
  const candidate = (await api('/api/warehouse/maps/current', admin)).data.map;
  candidate.service_points = candidate.service_points.filter(point => point.id !== 'TEST-POINT');
  const review = await api('/api/warehouse/maps/validate', admin, 'POST', candidate);
  assert.equal(review.status, 200);
  assert.equal(review.data.task_impact.affected[0].task_id, 'MAP-TEST');
  const blocked = await api(`/api/warehouse/maps/${candidate.map_id}`, admin, 'PUT', candidate);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.task_impact.affected[0].task_id, 'MAP-TEST');
  assert.ok((await api('/api/warehouse/maps/current', admin)).data.map.service_points.some(point => point.id === 'TEST-POINT'));
  const validMap = (await api('/api/warehouse/maps/current', admin)).data.map;
  validMap.name += ' checked';
  const saved = await api(`/api/warehouse/maps/${validMap.map_id}`, admin, 'PUT', validMap);
  assert.equal(saved.status, 200);
  assert.equal(saved.data.updated_waiting_tasks, 1);
  const task = JSON.parse(fs.readFileSync(tasksFile, 'utf8'))[0];
  assert.equal(task.map_version, saved.data.map.version);
  assert.equal(task.start_node_id, 'A-01');

  const agv = (await api('/api/agvs/AGV-01', admin)).data.agv;
  const invalid = await api('/api/agvs/import', admin, 'POST', { rows: [{ ...agv,
    battery_nominal_voltage_v: 'bad', __row_number: 7 }] });
  assert.equal(invalid.status, 400);
  assert.ok(invalid.data.issues.some(issue => issue.row === 7 && issue.column === 'battery_nominal_voltage_v' && issue.value === 'bad'));

  task.assigned_agv = 'AGV-01'; task.status = 'Đang thực hiện';
  fs.writeFileSync(tasksFile, JSON.stringify([task]));
  const scheduled = await api('/api/agvs/AGV-01/disable-after-task', admin, 'POST');
  assert.equal(scheduled.status, 200);
  assert.equal(scheduled.data.deferred, true);
  assert.equal((await api('/api/agvs/AGV-01', admin)).data.agv.enabled, true);
  assert.equal((await api('/api/agvs/AGV-01/disable-after-task', admin, 'DELETE')).data.agv.disable_after_task, false);
  await api('/api/agvs/AGV-01/disable-after-task', admin, 'POST');
  task.status = 'Hoàn thành'; fs.writeFileSync(tasksFile, JSON.stringify([task]));
  let stopped;
  for (let attempt = 0; attempt < 30; attempt++) {
    stopped = (await api('/api/agvs/AGV-01', admin)).data.agv;
    if (!stopped.enabled) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.disable_after_task, false);
});
