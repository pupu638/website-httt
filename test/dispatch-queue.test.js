const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

// Kho tạm cho phần chạy trong tiến trình: phải đặt trước khi nạp các module đọc biến môi trường.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-queue-test-'));
process.env.AGV_TASKS_FILE = path.join(dir, 'tasks.json');
process.env.AGV_DISPATCH_FILE = path.join(dir, 'dispatches.json');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const XLSX = require('xlsx');
const warehouseStore = require('../src/server/warehouse-store');
const taskStore = require('../src/server/task-store');
const matchingService = require('../src/server/matching-service');
const dynamic = require('../src/server/dynamic-simulation');
const runtime = require('../src/server/simulation-runtime');
const agvState = require('../src/server/agv-state');
const { createDispatcher } = require('../src/server/dispatch-service');

const map = warehouseStore.loadCurrentMap();
const book = XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx'));
const AGVS = XLSX.utils.sheet_to_json(book.Sheets.AGVS || book.Sheets.AGVs || book.Sheets[book.SheetNames[0]], { defval: '', raw: true })
  .map(agv => ({ ...agv, enabled: true, disable_after_task: false }));
const TEN = [['A-01', 'D1-01', 100, 'normal'], ['B-04', 'D2-01', 120, 'critical'], ['C-02', 'D1-02', 80, 'normal'],
  ['D-03', 'D2-02', 150, 'high'], ['E-01', 'D1-03', 50, 'normal'], ['A-05', 'D2-03', 60, 'normal'], ['E-05', 'D2-01', 90, 'high'],
  ['B-02', 'D1-01', 70, 'normal'], ['C-06', 'D2-02', 110, 'normal'], ['D-06', 'D1-02', 130, 'high']];
const rowsFor = list => list.map(([from, to, weight, impact], index) => ({ task_id: `Q-${String(index + 1).padStart(2, '0')}`,
  start_point: from, destination: to, weight_kg: weight, business_impact: impact,
  deadline_at: new Date(Date.now() + 24 * 3600000).toISOString() }));

// Đồng hồ mô phỏng điều khiển bằng tay; vị trí và pin lấy đúng từ lệnh đã giao.
function world() {
  taskStore.saveTasks(taskStore.importRows(rowsFor(TEN), map).tasks);
  dynamic.save({ revision: 0, records: [] });
  const agvs = AGVS.map(agv => ({ ...agv }));
  const clock = { t: 0, mode: 'paused' };
  const rows = () => agvs.map(agv => {
    const station = map.stations.find(item => item.id === agv.charging_station_id).node_id;
    const node = map.nodes.find(item => item.id === station);
    const capacity = Number(agv.battery_capacity_wh);
    const idle = { agv_id: agv.agv_id, operating_state: 'idle', task_id: null, current_node_id: station, current_edge_id: null,
      edge_progress: null, battery_soc_pct: 80, battery_energy_wh: capacity * 0.8, x_m: node.x_m, y_m: node.y_m, link_status: 'ok' };
    const record = dynamic.load().records.filter(item => item.agv_id === agv.agv_id && item.started_elapsed_s <= clock.t).at(-1);
    return record ? { ...idle, ...dynamic.pose(record, clock.t, map) } : idle;
  });
  const snapshot = () => ({ run_id: 'RUN', mode: clock.mode, speed: 1, interval_s: 2, sample_elapsed_s: clock.t,
    dispatch_revision: dynamic.load().revision, agvs: rows() });
  const simulationRuntime = { ...runtime, current: snapshot, control: action => { if (action === 'start') clock.mode = 'running'; } };
  const audit = [];
  const dispatcher = createDispatcher({ taskStore, warehouseStore: { loadCurrentMap: () => map }, simulationRuntime, matchingService, dynamic,
    hub: { matchingStates: () => rows().map(row => ({ ...agvState.fromTelemetry(row), connection: 'online' })) },
    feeder: { sync() {} }, loadAgvs: () => agvs, audit: entry => audit.push(entry) });
  const run = until => { for (; clock.t <= until; clock.t += 4) { dispatcher.completeDueTasks(); dispatcher.autoTick(); } };
  return { dispatcher, agvs, clock, run, audit, tasks: () => taskStore.loadTasks(), records: () => dynamic.load().records };
}
const held = tasks => tasks.filter(task => task.queued_agv);
const assigned = tasks => tasks.filter(task => task.assigned_agv);

test('10 tasks are all planned at once, chained from the dock, and every AGV ends at its station', () => {
  const w = world();
  const result = w.dispatcher.commit({ trigger: 'auto' });
  assert.equal(result.assigned.length, 5);
  assert.equal(result.queued.length, 5);
  assert.equal(assigned(w.tasks()).length, 5);
  assert.equal(held(w.tasks()).length, 5);
  assert.ok(held(w.tasks()).every(task => task.queued_order === 1 && task.queued_eta_at && !task.status));

  w.run(2400);
  assert.ok(w.tasks().every(task => task.status === 'Hoàn thành'), 'đủ 10 nhiệm vụ hoàn thành');
  assert.equal(held(w.tasks()).length, 0);
  const records = w.records();
  assert.equal(records.length, 10);
  const chained = records.filter(record => record.chained_from);
  assert.equal(chained.length, 5);
  for (const record of chained) {
    const prev = records.find(item => item.dispatch_id === record.chained_from);
    assert.equal(prev.agv_id, record.agv_id);
    assert.deepEqual(prev.legs.map(leg => leg.phase), ['to_pickup', 'to_dropoff'], 'không về trạm giữa hai việc');
    assert.equal(record.started_elapsed_s, prev.completed_elapsed_s);
    const end = dynamic.pose(prev, prev.completed_elapsed_s, map), start = dynamic.pose(record, record.started_elapsed_s, map);
    assert.equal(end.current_node_id, prev.destination_node_id);
    assert.ok(Math.hypot(end.x_m - start.x_m, end.y_m - start.y_m) < 0.01, 'xe không nhảy vị trí');
    assert.ok(Math.abs(end.battery_energy_wh - start.battery_energy_wh) < 0.01, 'pin nối tiếp');
  }
  for (const agv of w.agvs) {
    const last = records.filter(record => record.agv_id === agv.agv_id).at(-1);
    assert.equal(last.legs.at(-1).phase, 'to_charger');
    assert.equal(dynamic.pose(last, 2400, map).current_node_id, last.parking_node_id);
  }
  assert.equal(w.audit.filter(entry => entry.action === 'queue').length, 5);
  assert.equal(w.audit.filter(entry => entry.action === 'assign').length, 10);
});

test('a new urgent task goes to the front of a queue without touching running work', () => {
  const w = world();
  w.dispatcher.commit({ trigger: 'auto' });
  const running = assigned(w.tasks()).map(task => `${task.task_id}:${task.assigned_agv}`);
  const urgent = taskStore.importRows([{ task_id: 'GAP-1', start_point: 'A-03', destination: 'D1-01', weight_kg: 40,
    business_impact: 'critical', deadline_at: new Date(Date.now() + 3600000).toISOString() }], map).tasks[0];
  taskStore.saveTasks([...w.tasks(), urgent]);
  w.dispatcher.setAuto(true);
  w.clock.t = 2;
  w.dispatcher.autoTick();
  const task = w.tasks().find(item => item.task_id === 'GAP-1');
  assert.ok(task.queued_agv);
  assert.equal(task.queued_order, 1);
  assert.deepEqual(assigned(w.tasks()).map(item => `${item.task_id}:${item.assigned_agv}`), running);
  w.run(2400);
  const record = w.records().find(item => item.task_id === 'GAP-1');
  const sameAgv = w.records().filter(item => item.agv_id === record.agv_id).map(item => item.dispatch_id);
  assert.equal(sameAgv.indexOf(record.dispatch_id), 1, 'chạy ngay sau việc đang làm');
});

test('a disabled or faulted AGV gives its reserved task to another AGV', () => {
  const w = world();
  w.dispatcher.commit({ trigger: 'auto' });
  const task = held(w.tasks())[0], gone = task.queued_agv;
  w.agvs.find(agv => agv.agv_id === gone).disable_after_task = true;
  w.clock.t = 2;
  w.dispatcher.advanceQueues();
  const moved = w.tasks().find(item => item.task_id === task.task_id);
  assert.ok(moved.queued_agv && moved.queued_agv !== gone);
  assert.equal(held(w.tasks()).filter(item => item.queued_agv === gone).length, 0);
  w.run(2800);
  assert.equal(w.records().filter(record => record.agv_id === gone).length, 1);
  assert.ok(w.tasks().every(item => item.status === 'Hoàn thành'));
});

test('cancelling a reserved task removes the reservation and the AGV goes home', () => {
  const w = world();
  w.dispatcher.commit({ trigger: 'auto' });
  const task = held(w.tasks())[0], agvId = task.queued_agv;
  const cancelled = w.dispatcher.cancelTask(task.task_id);
  assert.equal(cancelled.status, 'Đã hủy');
  assert.equal(cancelled.queued_agv, undefined);
  w.run(2400);
  assert.ok(!w.records().some(record => record.task_id === task.task_id));
  // Xe mất việc giữ chỗ có thể nhận bù việc của xe khác; nếu không thì về trạm.
  const records = w.records().filter(record => record.agv_id === agvId);
  if (records.length > 1) assert.ok(w.audit.some(entry => entry.summary.includes(`sang ${agvId}`)));
  assert.equal(records.at(-1).legs.at(-1).phase, 'to_charger');
  assert.equal(w.records().length, 9);
});

test('pause or reset stops reserved work until the simulation is started again', () => {
  const w = world();
  w.dispatcher.commit({ trigger: 'auto' });
  w.dispatcher.onSimulationControl('pause');
  w.clock.mode = 'paused';
  w.run(900);
  assert.equal(w.records().length, 5);
  assert.equal(held(w.tasks()).length, 5);
});

async function freePort() {
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

test('API: preview shows 5 immediate pairs and 5 reservations, commit stores both', async t => {
  const own = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-queue-api-'));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(own, 'tasks.json'), '[]');
  fs.writeFileSync(path.join(own, 'dispatches.json'), '{"revision":0,"records":[]}');
  const child = spawn(process.execPath, ['src/server/server.js'], {
    cwd: path.resolve(__dirname, '..'), stdio: 'ignore',
    env: { ...process.env, PORT: String(port), AGV_TASKS_FILE: path.join(own, 'tasks.json'),
      AGV_DISPATCH_FILE: path.join(own, 'dispatches.json'), AGV_ACCOUNTS_FILE: path.join(own, 'accounts.json'),
      AGV_ACTIVITY_FILE: path.join(own, 'activity.jsonl'), AGV_INCIDENT_FILE: path.join(own, 'incidents.json') }
  });
  t.after(() => { child.kill(); fs.rmSync(own, { recursive: true, force: true }); });
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(base)).ok) break; } catch {}
    assert.ok(attempt < 100, 'server không khởi động');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  let token = null;
  const api = async (url, body) => {
    const response = await fetch(base + url, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  };
  token = (await api('/api/login', { username: 'phuong', password: DEMO_PASSWORD })).data.token;
  assert.equal((await api('/api/tasks/import', { rows: rowsFor(TEN) })).status, 200);
  const preview = (await api('/api/tasks/matching/preview', { source: 'simulation' })).data;
  assert.equal(preview.pairs.length, 5);
  assert.equal(preview.queue.length, 5);
  assert.equal(preview.waiting.length, 0);
  const body = { run_id: preview.telemetry.run_id, dispatch_revision: preview.telemetry.dispatch_revision,
    preview_revision: preview.preview_revision,
    pairs: preview.pairs.map(({ task_id, agv_id }) => ({ task_id, agv_id })),
    queue: preview.queue.map(({ task_id, agv_id }) => ({ task_id, agv_id })) };
  const wrongAgv = preview.queue[0].agv_id === 'AGV-01' ? 'AGV-99' : 'AGV-01';
  const bad = await api('/api/tasks/matching/commit', { ...body, queue: [{ task_id: 'KHONG-CO', agv_id: wrongAgv }] });
  assert.equal(bad.status, 409);
  const done = await api('/api/tasks/matching/commit', body);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(done.data.assigned.length, 5);
  assert.equal(done.data.queued.length, 5);
  const rounds = (await api('/api/dispatch/rounds')).data;
  assert.equal(rounds.queue.length, 5);
  const again = (await api('/api/tasks/matching/preview', { source: 'simulation' })).data;
  assert.equal(again.pairs.length, 0);
  assert.equal(again.queue.filter(entry => entry.reserved).length, 5);
});
