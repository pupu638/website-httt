const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

async function freePort() {
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}
async function waitForServer(base, child) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (child.exitCode !== null) throw new Error('Server thử nghiệm đã dừng sớm.');
    try { if ((await fetch(base)).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Server thử nghiệm không khởi động.');
}

test('create, update, commit once, replay and preserve assigned work on import', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-dispatch-test-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(dir, 'tasks.json'), '[]');
  fs.writeFileSync(path.join(dir, 'dispatches.json'), '{"revision":0,"records":[]}');
  const child = spawn(process.execPath, ['src/server/server.js'], {
    cwd: path.resolve(__dirname, '..'), stdio: 'ignore',
    env: { ...process.env, PORT: String(port), AGV_TASKS_FILE: path.join(dir, 'tasks.json'),
      AGV_DISPATCH_FILE: path.join(dir, 'dispatches.json'), AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
      AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl') }
  });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitForServer(base, child);
  async function api(endpoint, token, method = 'GET', body) {
    const response = await fetch(base + endpoint, { method, headers: {
      'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {})
    }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  }
  const login = async () => (await api('/api/login', null, 'POST', { username: 'phuong', password: DEMO_PASSWORD })).data.token;
  const [one, two] = await Promise.all([login(), login()]);
  const deadline = new Date(Date.now() + 24 * 3600000).toISOString();
  const task = { task_id: 'LIVE-101', start_point: 'D-03', destination: 'D2-02', weight_kg: 95, deadline_at: deadline };
  assert.equal((await api('/api/tasks', one, 'POST', task)).status, 201);
  const updated = await api('/api/tasks/LIVE-101', one, 'PUT', { ...task, weight_kg: 90 });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.task.weight_kg, 90);
  const oldPreview = await api('/api/tasks/matching/preview', one, 'POST', { source: 'simulation' });
  assert.equal(oldPreview.status, 200);
  assert.equal(oldPreview.data.pairs.length, 1);
  assert.ok(oldPreview.data.preview_revision);
  const pair = oldPreview.data.pairs[0];
  assert.equal((await api('/api/tasks/LIVE-101', two, 'PUT', { ...task, weight_kg: 85 })).status, 200);
  const stale = await api('/api/tasks/matching/commit', one, 'POST', {
    run_id: oldPreview.data.telemetry.run_id,
    dispatch_revision: oldPreview.data.telemetry.dispatch_revision,
    preview_revision: oldPreview.data.preview_revision,
    pairs: [{ task_id: pair.task_id, agv_id: pair.agv_id }]
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.refresh_required, true);
  assert.equal(stale.data.conflicts[0].task_id, 'LIVE-101');
  assert.ok(stale.data.conflicts[0].reason);
  assert.equal((await api('/api/simulation/state', one)).data.dispatch_revision, 0);
  assert.equal((await api('/api/tasks', one)).data.tasks.find(item => item.task_id === 'LIVE-101').assigned_agv, null);
  const preview = await api('/api/tasks/matching/preview', one, 'POST', { source: 'simulation' });
  assert.equal(preview.status, 200);
  assert.notEqual(preview.data.preview_revision, oldPreview.data.preview_revision);
  const commitBody = { run_id: preview.data.telemetry.run_id,
    dispatch_revision: preview.data.telemetry.dispatch_revision,
    preview_revision: preview.data.preview_revision,
    pairs: [{ task_id: pair.task_id, agv_id: pair.agv_id }] };
  const results = await Promise.all([
    api('/api/tasks/matching/commit', one, 'POST', commitBody),
    api('/api/tasks/matching/commit', two, 'POST', commitBody)
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal(results.find(result => result.status === 409).data.refresh_required, true);
  const state = (await api('/api/simulation/state', two)).data;
  assert.equal(state.dispatch_revision, 1);
  assert.equal(state.mode, 'running');
  assert.equal(state.agvs.find(row => row.agv_id === pair.agv_id).task_id, 'LIVE-101');
  const playback = (await api('/api/simulation/agv', one)).data;
  assert.equal(playback.manifest.dispatch_revision, 1);
  assert.ok(playback.route_steps.some(step => step.task_id === 'LIVE-101'));
  assert.ok(playback.telemetry.some(row => row.task_id === 'LIVE-101' && row.current_edge_id));
  const imported = await api('/api/tasks/import', one, 'POST', { rows: [
    { ...task, weight_kg: 200 },
    { ...task, task_id: 'LIVE-102', weight_kg: 50 }
  ] });
  assert.equal(imported.status, 200);
  assert.equal(imported.data.preserved, 1);
  assert.equal(imported.data.created, 1);
  const saved = (await api('/api/tasks', one)).data.tasks;
  assert.equal(saved.find(item => item.task_id === 'LIVE-101').weight_kg, 85);
  assert.equal(saved.find(item => item.task_id === 'LIVE-101').assigned_agv, pair.agv_id);
  assert.ok(saved.find(item => item.task_id === 'LIVE-102'));
});
