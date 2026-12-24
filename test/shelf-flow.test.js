const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const XLSX = require('xlsx');
const warehouseStore = require('../src/server/warehouse-store');
const { createSandbox } = require('../src/server/scenario-sandbox');
const FAULT_S = JSON.parse(fs.readFileSync(path.resolve(__dirname,
  '../data/agv/fault-scenarios/shelf_collision-runtime/manifest.json'), 'utf8')).fault_at_s;

function setup(scenario = 'shelf_collision', speed = 1) {
  const map = warehouseStore.loadCurrentMap();
  const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs);
  let time = 0;
  const sandbox = createSandbox({ map, agvs, owner: 'test', now: () => time });
  sandbox.select(scenario);
  sandbox.control('speed', speed);
  sandbox.control('start');
  // seconds: thời gian thật; giao diện hỏi trạng thái 2 giây một lần.
  return { sandbox, advance(seconds) {
    let snapshot;
    for (let left = seconds; left > 0; left -= 2) { time += Math.min(2, left) * 1000; snapshot = sandbox.current(); }
    return snapshot || sandbox.current();
  } };
}
const vehicle = (snapshot, id) => snapshot.agvs.find(row => row.agv_id === id);
const task = snapshot => snapshot.sim_tasks.find(item => item.task_id === 'SIM-TASK-102');

test('gửi biên bản sau khi phiên đã chạy hết: phiên chạy tiếp, xe về trạm và nhiệm vụ được hoàn thành', () => {
  for (const scenario of ['shelf_collision', 'cargo_dropped']) {
    const { sandbox, advance } = setup(scenario, 32);
    assert.equal(advance(40).feed.mode, 'finished', scenario);
    assert.equal(sandbox.setStage('pending_confirmation').feed.mode, 'running', scenario);
    const end = advance(60);
    assert.equal(end.feed.mode, 'finished', scenario);
    assert.equal(task(end).status, 'completed', scenario);
    assert.equal(vehicle(end, 'AGV-02').current_node_id, 'P2', scenario);
  }
});

test('hết pin, xử lý sau khi phiên đã chạy hết: cử người ra thì phiên chạy tiếp, đóng hồ sơ thì làm nốt việc', () => {
  const { sandbox, advance } = setup('battery_depleted', 32);
  assert.equal(advance(40).feed.mode, 'finished');
  // Chỉ gửi biên bản thì xe vẫn nằm đó, chưa có gì để chạy tiếp.
  sandbox.setStage('pending_confirmation');
  assert.equal(sandbox.setStage('confirmed', true, null, { dispatched: true, service_count: 0 }).feed.mode, 'running');
  assert.equal(advance(10).battery_swap.arrived, true);
  const counted = { dispatched: true, service_count: 1 };
  sandbox.setStage('repaired', true, { battery_soc_pct: 95 }, counted);
  assert.equal(sandbox.setStage('closed', true, { battery_soc_pct: 95 }, counted).feed.mode, 'running');
  const end = advance(60);
  assert.equal(end.feed.mode, 'finished');
  assert.ok(end.sim_tasks.every(item => item.status === 'completed'));
  assert.equal(task(end).agv_id, 'AGV-02');
  assert.equal(vehicle(end, 'AGV-02').current_node_id, 'P2');
});

test('hàng hư hỏng: nhiệm vụ tạm giữ, có hàng thay mới ghép lại, kể cả khi phiên đã dừng', () => {
  const { sandbox, advance } = setup('shelf_collision', 32);
  advance((FAULT_S + 20) / 32);
  sandbox.setStage('pending_confirmation', false, null, { assessment: 'damaged' });
  const held = advance(60);
  assert.equal(held.feed.mode, 'finished');
  assert.equal(held.shelf_recovery.held, true);
  assert.equal(task(held).status, 'held');
  assert.equal(held.traffic.reassignment, null, 'chưa có hàng thay thì chưa ghép');
  const resumed = sandbox.replacementReady();
  assert.equal(resumed.feed.mode, 'running');
  assert.ok(resumed.traffic.reassignment.matched_agv_id);
  const end = advance(60);
  assert.equal(task(end).status, 'completed');
  assert.throws(() => sandbox.replacementReady(), /Đã ghi nhận hàng thay/);
});

test('xác nhận an toàn mở đường ngay; xe lỗi vẫn chờ sửa và xe sau đi đường gốc', () => {
  const { sandbox, advance } = setup();
  advance(FAULT_S + 2);
  sandbox.setStage('pending_confirmation');
  advance(10);
  const opened = sandbox.setStage('confirmed', true, null, { reopened: true });
  assert.deepEqual(opened.traffic.blocked_edges, []);
  assert.equal(vehicle(opened, 'AGV-02').operating_state, 'maintenance');
  const later = advance(420 - FAULT_S - 12);
  assert.equal(vehicle(later, 'AGV-03').current_edge_id, 'E-015');
  assert.deepEqual(later.traffic.detours, []);
});

test('vệt di chuyển: đủ mọi mẫu 2 giây giữa hai lần hỏi khi tua nhanh', () => {
  const { advance } = setup('basic', 16);
  advance(2);
  const snapshot = advance(2);
  const times = snapshot.trail.map(point => point.t);
  assert.equal(times.at(-1), snapshot.feed.sample_elapsed_s);
  for (let i = 1; i < times.length; i++) assert.equal(times[i] - times[i - 1], 2);
  assert.equal(snapshot.trail[0].p.length, 5);
});

test('API: báo hàng hư, khởi động lại máy chủ, ghi nhận hàng thay rồi ghép lại', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-shelf-'));
  const salt = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ accounts: [{ username: 'boss', fullName: 'boss',
    role: 'admin', salt, hash: crypto.scryptSync('123', salt, 64).toString('hex') }], pending: [] }));
  const port = 47000 + Math.floor(Math.random() * 900), base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORT: String(port), AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
    AGV_TASKS_FILE: path.join(dir, 'tasks.json'), AGV_INCIDENT_FILE: path.join(dir, 'incidents.json'),
    AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl'), AGV_DISPATCH_FILE: path.join(dir, 'dispatches.json'),
    AGV_INCIDENT_PHOTO_DIR: path.join(dir, 'photos') };
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  let server, token;
  async function api(url, body) {
    const response = await fetch(base + url, { method: body ? 'POST' : 'GET',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body && JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  }
  async function start() {
    server = spawn(process.execPath, ['src/server/server.js'], { cwd: path.resolve(__dirname, '..'), env,
      stdio: 'ignore', windowsHide: true });
    for (let i = 0; i < 80; i++) { await pause(100); try { if ((await fetch(base)).ok) break; } catch {} }
    token = null; token = (await api('/api/login', { username: 'boss', password: '123' })).data.token;
  }
  const stop = async () => { server.kill(); await new Promise(resolve => server.once('exit', resolve)); };
  t.after(() => { server?.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

  await start();
  await api('/api/sandbox/select', { id: 'shelf_collision' });
  await api('/api/sandbox/control', { action: 'speed', speed: 32 });
  await api('/api/sandbox/control', { action: 'start' });
  await pause(FAULT_S / 32 * 1000 + 600);
  assert.equal((await api('/api/incidents', { cargo_state: 'khac' })).status, 400);
  const report = await api('/api/incidents', { cargo_state: 'damaged' });
  assert.equal(report.status, 201);
  const id = report.data.incident.id;
  assert.equal(report.data.incident.cargo_assessment, 'damaged');
  await pause(2300);
  assert.equal((await api('/api/sandbox/state')).data.shelf_recovery.held, true);
  let incident = (await api('/api/incidents')).data.incidents[0];
  assert.deepEqual([incident.cargo.condition, incident.task.disposition], ['damaged', 'cargo_hold']);
  await api('/api/sandbox/control', { action: 'pause' });
  await stop();
  await start();
  assert.equal((await api(`/api/incidents/${id}/replacement_ready`, {})).status, 409, 'chưa mở phiên của hồ sơ');
  const joined = (await api('/api/sandbox/join', { incident_id: id })).data;
  assert.equal(joined.shelf_recovery.held, true, 'khởi động lại vẫn nhớ hàng đang tạm giữ');
  const ready = await api(`/api/incidents/${id}/replacement_ready`, {});
  assert.equal(ready.status, 200);
  assert.equal(ready.data.incident.task.disposition, 'requeued');
  const after = (await api('/api/sandbox/state')).data;
  assert.equal(after.shelf_recovery.held, false);
  assert.ok(after.traffic.reassignment.matched_agv_id);
  // Xe đã về trạm nên đường tự mở, quản trị viên chỉ còn việc mở khóa xe.
  assert.deepEqual(after.traffic.blocked_edges, []);
  assert.equal(ready.data.incident.zone.reopened_by, 'system');
  assert.ok(ready.data.incident.history.some(item => item.action === 'road_reopened'));
  assert.equal((await api(`/api/incidents/${id}/clear_scene`, {})).status, 409);
  const released = (await api(`/api/incidents/${id}/release`, {})).data.incident;
  assert.equal(released.status, 'closed');
  assert.ok(released.confirmed_at && released.zone.confirmed_at);
});
