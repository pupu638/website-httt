// Đội xe, bản đồ và server thay đổi khi đang vận hành: không được làm sập các trang hay mất tiến độ nhiệm vụ.
const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');

async function start(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-continuity-'));
  fs.cpSync(path.join(root, 'data', 'warehouse'), path.join(dir, 'warehouse'), { recursive: true });
  fs.copyFileSync(path.join(root, 'data', 'agv', 'agvs.xlsx'), path.join(dir, 'agvs.xlsx'));
  fs.writeFileSync(path.join(dir, 'tasks.json'), '[]');
  const socket = net.createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  let child, token;
  const world = { dir };
  world.api = async (method, url, body) => {
    const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  };
  world.ok = async (...args) => {
    const result = await world.api(...args);
    assert.ok(result.status < 300, `${args[1]}: ${result.status} ${result.data.error || ''}`);
    return result.data;
  };
  world.up = async () => {
    child = spawn(process.execPath, ['src/server/server.js'], { cwd: root, stdio: 'ignore',
      env: { ...process.env, PORT: String(port), AGV_HOST: '127.0.0.1', AGV_FILE: path.join(dir, 'agvs.xlsx'),
        AGV_WAREHOUSE_DIR: path.join(dir, 'warehouse'), AGV_TASKS_FILE: path.join(dir, 'tasks.json'),
        AGV_DISPATCH_FILE: path.join(dir, 'dispatches.json'), AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
        AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl'), AGV_INCIDENT_FILE: path.join(dir, 'incidents.json'),
        AGV_ALERTS_FILE: path.join(dir, 'alerts.json'), AGV_SIMULATION_HISTORY_FILE: path.join(dir, 'simulation.jsonl') } });
    for (let attempt = 0; attempt < 100; attempt++) {
      try { if ((await fetch(base)).ok) break; } catch {}
      if (child.exitCode !== null || attempt === 99) throw Error('Server did not start');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    token = null;
    token = (await world.ok('POST', '/api/login', { username: 'phuong', password: DEMO_PASSWORD })).token;
  };
  world.down = async () => { const closed = new Promise(resolve => child.once('exit', resolve)); child.kill(); await closed; };
  world.assign = async (id, from, to) => {
    await world.ok('POST', '/api/tasks', { task_id: id, start_point: from, destination: to, weight_kg: 20,
      deadline_at: new Date(Date.now() + 86400000).toISOString() });
    const preview = await world.ok('POST', '/api/tasks/matching/preview', { source: 'simulation' });
    const result = await world.ok('POST', '/api/tasks/matching/commit', { run_id: preview.telemetry.run_id,
      dispatch_revision: preview.telemetry.dispatch_revision, preview_revision: preview.preview_revision, pairs: preview.pairs, queue: [] });
    return result.assigned.find(pair => pair.task_id === id).agv_id;
  };
  world.task = async id => (await world.ok('GET', '/api/tasks')).tasks.find(task => task.task_id === id);
  world.until = async (second) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const state = await world.ok('GET', '/api/simulation/state');
      if (state.sample_elapsed_s >= second) return state;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error(`Clock did not reach ${second}`);
  };
  world.pagesWork = async () => {
    for (const url of ['/api/agv/realtime', '/api/tasks', '/api/simulation/state', '/api/dispatch/rounds', '/api/sandbox/state', '/api/sandbox/plan'])
      await world.ok('GET', url);
    await world.ok('POST', '/api/tasks/matching/preview', { source: 'simulation' });
    for (const id of ['basic', 'shelf_collision', 'battery_depleted', 'cargo_dropped']) await world.ok('POST', '/api/sandbox/select', { id });
  };
  t.after(async () => { if (child.exitCode === null) await world.down(); fs.rmSync(dir, { recursive: true, force: true }); });
  await world.up();
  return world;
}
const online = async world => (await world.ok('GET', '/api/agv/realtime')).agvs;

test('disabling an AGV or saving the map keeps every page working', async t => {
  const world = await start(t);
  await world.ok('POST', '/api/agvs/AGV-05/disable-after-task');
  await world.pagesWork();
  assert.deepEqual((await online(world)).map(row => row.agv_id), ['AGV-01', 'AGV-02', 'AGV-03', 'AGV-04']);
  await world.ok('PUT', '/api/agvs/AGV-05', { enabled: true });
  assert.equal((await online(world)).length, 5);

  const { map } = await world.ok('GET', '/api/warehouse/maps/current');
  const saved = await world.ok('PUT', `/api/warehouse/maps/${map.map_id}`, map);
  await world.pagesWork();
  assert.equal((await world.ok('GET', '/api/agv/realtime')).feed.map_version, saved.map.version);
});

test('adding an AGV while tasks run keeps the clock and the new AGV joins the fleet', async t => {
  const world = await start(t);
  await world.assign('T-1', 'A-01', 'D1-01');
  await world.ok('POST', '/api/simulation/control', { action: 'speed', speed: 8 });
  const before = await world.until(16);
  const agv = (await world.ok('GET', '/api/agvs/AGV-05')).agv;
  await world.ok('POST', '/api/agvs', { ...agv, agv_id: 'AGV-06' });
  const after = await world.ok('GET', '/api/simulation/state');
  assert.equal(after.mode, 'running');
  assert.ok(after.sample_elapsed_s >= before.sample_elapsed_s);
  assert.equal((await online(world)).find(row => row.agv_id === 'AGV-06').operating_state, 'idle');
});

test('a restart keeps progress; a reset never replays finished, cancelled or faulted work', async t => {
  const world = await start(t);
  const first = await world.assign('T-1', 'A-01', 'D1-01');
  const second = await world.assign('T-2', 'B-04', 'D2-01');
  await world.assign('T-3', 'C-02', 'D1-02');
  await world.ok('POST', '/api/tasks/T-3/cancel');
  await world.ok('POST', '/api/simulation/control', { action: 'speed', speed: 8 });
  await world.until(24);
  const paused = await world.ok('POST', '/api/simulation/control', { action: 'pause' });
  const progress = (await world.task('T-1')).progress_percent;
  await world.down(); await world.up();
  const resumed = await world.ok('GET', '/api/simulation/state');
  assert.equal(resumed.sample_elapsed_s, paused.sample_elapsed_s);
  assert.equal(resumed.mode, 'paused');
  assert.equal((await world.task('T-1')).progress_percent, progress);

  const { incident } = await world.ok('POST', '/api/tasks/T-2/fault', { description: 'Xe dừng giữa đường khi thử' });
  const stopped = (await online(world)).find(row => row.agv_id === second);
  assert.equal(stopped.operating_state, 'fault');
  const reset = await world.ok('POST', '/api/simulation/control', { action: 'reset' });
  assert.equal(reset.sample_elapsed_s, 0);
  assert.equal((await world.task('T-1')).status, 'Chờ ghép');
  assert.equal((await world.task('T-1')).assigned_agv, undefined);
  assert.equal((await world.task('T-3')).status, 'Đã hủy');
  const rows = await online(world);
  assert.ok(rows.every(row => !row.task_id));
  assert.equal(rows.find(row => row.agv_id === first).operating_state, 'idle');
  const held = rows.find(row => row.agv_id === second);
  assert.deepEqual([held.operating_state, held.x_m, held.y_m], ['fault', stopped.x_m, stopped.y_m]);
  await world.ok('POST', `/api/incidents/${incident.id}/clear-agv`);
  assert.equal((await online(world)).find(row => row.agv_id === second).operating_state, 'idle');
  const rounds = (await world.ok('GET', '/api/dispatch/rounds')).rounds.flatMap(round => round.pairs);
  assert.equal(rounds.find(pair => pair.task_id === 'T-1').status, 'Đã đặt lại');

  // Giao lại cùng nhiệm vụ phải có mã lệnh mới, không trùng lệnh đã lưu trữ.
  const preview = await world.ok('POST', '/api/tasks/matching/preview', { source: 'simulation' });
  await world.ok('POST', '/api/tasks/matching/commit', { run_id: preview.telemetry.run_id,
    dispatch_revision: preview.telemetry.dispatch_revision, preview_revision: preview.preview_revision, pairs: preview.pairs, queue: [] });
  const stored = JSON.parse(fs.readFileSync(path.join(world.dir, 'dispatches.json'), 'utf8'));
  const ids = [...stored.archive, ...stored.records].map(record => record.dispatch_id);
  assert.equal(new Set(ids).size, ids.length);
});
