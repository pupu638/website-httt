const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

test('fault API stops the assigned AGV and requeues a task before pickup', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-fault-api-'));
  const socket = net.createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(dir, 'tasks.json'), '[]');
  fs.writeFileSync(path.join(dir, 'dispatches.json'), '{"revision":0,"records":[]}');
  const child = spawn(process.execPath, ['src/server/server.js'], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore',
    env: { ...process.env, PORT: String(port), AGV_TASKS_FILE: path.join(dir, 'tasks.json'),
      AGV_DISPATCH_FILE: path.join(dir, 'dispatches.json'), AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
      AGV_INCIDENT_FILE: path.join(dir, 'incidents.json'), AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl') } });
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
  const deadline = new Date(Date.now() + 86400000).toISOString();
  assert.equal((await api('/api/tasks', admin, 'POST', { task_id: 'FAULT-1', start_point: 'D-03',
    destination: 'D2-02', weight_kg: 95, deadline_at: deadline })).status, 201);
  const preview = (await api('/api/tasks/matching/preview', admin, 'POST', { source: 'simulation' })).data;
  const pair = preview.pairs[0];
  assert.ok(pair);
  const committed = await api('/api/tasks/matching/commit', admin, 'POST', { run_id: preview.telemetry.run_id,
    dispatch_revision: preview.telemetry.dispatch_revision, preview_revision: preview.preview_revision,
    pairs: [{ task_id: pair.task_id, agv_id: pair.agv_id }] });
  assert.equal(committed.status, 200);
  const fault = await api('/api/tasks/FAULT-1/fault', admin, 'POST',
    { description: 'AGV dừng bất thường trước khi đến điểm lấy hàng.' });
  assert.equal(fault.status, 201);
  assert.equal(fault.data.incident.cargo.picked_up, false);
  assert.equal(fault.data.task.status, 'Chờ ghép');
  assert.equal(fault.data.task.assigned_agv, null);
  const state = (await api('/api/simulation/state', admin)).data;
  assert.equal(state.agvs.find(row => row.agv_id === pair.agv_id).operating_state, 'fault');
  assert.equal((await api(`/api/agvs/${pair.agv_id}`, admin, 'PUT', { enabled: false })).status, 409);
  const next = (await api('/api/tasks/matching/preview', admin, 'POST', { source: 'simulation' })).data;
  assert.ok(next.pairs.every(item => item.agv_id !== pair.agv_id));
  assert.equal((await api(`/api/incidents/${fault.data.incident.id}/clear-agv`, admin, 'POST')).status, 200);
  const cleared = (await api('/api/simulation/state', admin)).data;
  assert.equal(cleared.agvs.find(row => row.agv_id === pair.agv_id).operating_state, 'idle');
});
