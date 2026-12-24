const { test } = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const warehouseStore = require('../src/server/warehouse-store');
const { createSandbox } = require('../src/server/scenario-sandbox');
const { confirmedBatteryFault } = require('../src/server/simulation-fault-confirmation');
const map = warehouseStore.loadCurrentMap();
const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs);

function setup() {
  let now = 1000;
  const entries = [];
  const sandbox = createSandbox({ map, agvs, owner: 'tester', now: () => now,
    history: { record: entry => entries.push(entry) } });
  const advance = seconds => { now += seconds * 1000; return sandbox.current(); };
  return { sandbox, advance, entries };
}
// Mốc AGV-02 cạn pin do phiên tự tính theo quãng đường thật, lấy từ feed chứ không đặt cứng.
const FAULT_S = setup().sandbox.select('battery_depleted').feed.fault_at_s;
const vehicle = (state, id = 'AGV-02') => state.agvs.find(row => row.agv_id === id);
const task = (state, id) => state.sim_tasks.find(item => item.task_id === id);
// Ba bước xử lý, đúng như máy chủ gọi phiên sau mỗi lần lưu hồ sơ.
const dispatch = sandbox => sandbox.setStage('confirmed', true, null, { dispatched: true, service_count: 0 });
const install = (sandbox, count = 1, soc = 95) =>
  sandbox.setStage('repaired', true, { battery_soc_pct: soc }, { dispatched: true, service_count: count });
const close = (sandbox, count = 1, soc = 95) =>
  sandbox.setStage('closed', true, { battery_soc_pct: soc }, { dispatched: true, service_count: count });
function failed() {
  const run = setup();
  run.sandbox.select('battery_depleted'); run.sandbox.control('start');
  run.state = run.advance(FAULT_S);
  return run;
}

test('bước 1: nạp kịch bản hết pin và bắt đầu phiên riêng', () => {
  const { sandbox } = setup();
  const loaded = sandbox.select('battery_depleted');
  assert.equal(loaded.scenario, 'battery_depleted');
  assert.equal(loaded.feed.sample_elapsed_s, 0);
  assert.equal(sandbox.control('start').feed.mode, 'running');
});

test('bước 2: AGV-02 nhận hàng và đi giao', () => {
  const { sandbox, advance, entries } = setup();
  sandbox.select('battery_depleted');
  sandbox.control('start');
  const atStart = sandbox.current().agvs.find(row => row.agv_id === 'AGV-02');
  assert.equal(atStart.task_id, 'SIM-TASK-102');
  const after = advance(FAULT_S - 28).agvs.find(row => row.agv_id === 'AGV-02');
  assert.equal(after.load_state, 'loaded');
  assert.equal(after.payload_kg, 120);
  assert.equal(after.task_phase, 'to_dropoff');
  assert.ok(after.speed_mps > 0);
  assert.ok(entries.some(entry => entry.action === 'event' && entry.agv_id === 'AGV-02' &&
    entry.details.event_type === 'loading_completed'));
});

test('bước 3: pin giảm dần, cảnh báo pin xuất hiện và được ghi lịch sử trước khi hết', () => {
  const { sandbox, advance, entries } = setup();
  sandbox.select('battery_depleted');
  let state = sandbox.control('start');
  let previous = state.agvs.find(row => row.agv_id === 'AGV-02').battery_soc_pct;
  let seen = false;
  for (let second = 2; second <= FAULT_S - 2; second += 2) {
    state = advance(2);
    const row = state.agvs.find(item => item.agv_id === 'AGV-02');
    assert.ok(row.battery_soc_pct <= previous, `pin không tự tăng ở giây ${second}`);
    assert.ok(row.battery_soc_pct > 0);
    previous = row.battery_soc_pct;
    const warned = state.alerts.some(alert => alert.type === 'battery_reserve' && alert.agv_ids.includes('AGV-02'));
    if (second <= FAULT_S - 30) assert.ok(!warned && row.battery_soc_pct > 60, `pin còn khỏe ở giây ${second}`);
    seen ||= warned;
  }
  assert.ok(seen);
  assert.ok(entries.some(entry => entry.category === 'alert' && entry.action === 'opened' &&
    entry.details.type === 'battery_reserve' && entry.details.sample_elapsed_s < FAULT_S));
});

test('bước 4: AGV-02 cạn pin giữa đường, nằm tại chỗ, giữ hàng và báo khẩn cấp', () => {
  const { advance, state } = failed();
  const row = vehicle(state);
  assert.equal(row.battery_soc_pct, 0);
  assert.equal(row.speed_mps, 0);
  assert.equal(row.operating_state, 'fault');
  assert.equal(row.fault_code, 'BATTERY_DEPLETED');
  assert.equal(row.current_edge_id, state.battery_swap.edge_id);
  assert.equal(row.payload_kg, 120);
  assert.ok(state.alerts.some(item => item.type === 'battery_depleted' && item.severity === 'critical'));
  assert.equal(state.battery_swap.staff, null, 'chưa ai xác nhận thì chưa có người mang pin ra');
  const later = vehicle(advance(10));
  assert.deepEqual([later.x_m, later.y_m], [row.x_m, row.y_m]);
});

test('dữ liệu mâu thuẫn không xác nhận tự động', () => {
  const { sandbox, advance } = setup();
  sandbox.select('battery_depleted'); sandbox.control('start');
  const state = advance(FAULT_S);
  assert.ok(confirmedBatteryFault(state, map, agvs));
  for (const patch of [{speed_mps: 1}, {battery_soc_pct: 2}, {operating_state:'working'},
    {map_version: -1}, {x_m: -1}, {x_m: 4}, {current_edge_id:'invalid'},
    {connection:{status:'offline'}}]) {
    const altered = structuredClone(state);
    Object.assign(altered.agvs.find(row => row.agv_id === 'AGV-02'), patch);
    assert.equal(confirmedBatteryFault(altered, map, agvs), null);
  }
});

test('bước 5: chặn tạm đoạn xe nằm, phiên vẫn chạy và không xe nào đi vào đoạn đó', () => {
  const { advance, state } = failed();
  const edge = state.battery_swap.edge_id;
  assert.deepEqual(state.traffic.blocked_edges, [edge]);
  assert.equal(state.feed.mode, 'running');
  let moved = false;
  for (let second = 0; second < 300; second += 2) {
    const next = advance(2);
    for (const row of next.agvs.filter(item => item.agv_id !== 'AGV-02')) {
      assert.notEqual(row.current_edge_id, edge, `${row.agv_id} đi vào đoạn bị chặn`);
      moved ||= row.speed_mps > 0;
    }
  }
  assert.ok(moved);
});

test('chưa thay pin thì xe nằm chờ, việc kế tiếp vẫn giữ cho AGV-02', () => {
  const { sandbox, advance, state } = failed();
  const own = state.sim_tasks.filter(item => item.agv_id === 'AGV-02').map(item => item.task_id);
  assert.ok(own.length >= 2, 'một việc đang chở và ít nhất một việc chờ sẵn');
  const stop = vehicle(state);
  sandbox.setStage('pending_confirmation');
  const late = advance(400);
  assert.deepEqual([vehicle(late).x_m, vehicle(late).y_m, vehicle(late).battery_soc_pct], [stop.x_m, stop.y_m, 0]);
  for (const id of own) {
    assert.equal(task(late, id).agv_id, 'AGV-02', id);
    assert.ok(!task(late, id).reassigned && task(late, id).status !== 'completed', id);
  }
  assert.equal(late.traffic.reassignment, null);
  assert.equal(late.service_overdue, null, 'chưa cử người ra thì chưa nhắc lắp pin');
});

test('xác nhận → mang pin ra → lắp tại chỗ → chạy thử: xe chạy tiếp và tự làm cả hai việc', () => {
  const { sandbox, advance, state, entries } = failed();
  const edge = state.battery_swap.edge_id, stop = vehicle(state);
  const own = state.sim_tasks.filter(item => item.agv_id === 'AGV-02').map(item => item.task_id);
  sandbox.setStage('pending_confirmation');
  assert.throws(() => sandbox.control('reset'), /đóng sự cố/);
  const out = dispatch(sandbox);
  assert.equal(out.battery_swap.arrived, false);
  assert.ok(out.battery_swap.staff && !out.battery_swap.staff.arrived);
  const arrived = advance(60);
  assert.equal(arrived.battery_swap.arrived, true);
  assert.deepEqual([arrived.battery_swap.staff.x_m, arrived.battery_swap.staff.y_m], [stop.x_m, stop.y_m]);
  assert.ok(!vehicle(arrived).being_towed);
  assert.equal(advance(240).service_overdue?.agv_id, 'AGV-02', 'tới nơi mà chưa ghi đã lắp thì nhắc');

  const installed = install(sandbox);
  assert.equal(vehicle(installed).battery_soc_pct, 95);
  assert.equal(vehicle(installed).operating_state, 'maintenance');
  assert.equal(installed.service_overdue, null);
  assert.equal(installed.battery_swap.staff.installed, true, 'sơ đồ phải báo đã lắp, không còn "đang thay pin"');
  const waiting = advance(20);
  assert.deepEqual([vehicle(waiting).x_m, vehicle(waiting).y_m], [stop.x_m, stop.y_m], 'chưa chạy thử thì chưa đi');
  assert.deepEqual(waiting.traffic.blocked_edges, [edge]);

  const closed = close(sandbox);
  assert.deepEqual(closed.traffic.blocked_edges, []);
  const running = advance(10);
  assert.ok(vehicle(running).speed_mps > 0);
  assert.equal(vehicle(running).fault_code, null);
  assert.equal(running.battery_swap.staff, null);
  assert.ok(!running.alerts.some(alert => alert.type === 'battery_depleted'), 'đóng hồ sơ thì cảnh báo hết pin phải tắt');
  assert.ok(vehicle(running).battery_soc_pct > 85 && vehicle(running).battery_soc_pct <= 95);
  sandbox.control('speed', 32);
  const end = advance(100);
  assert.equal(end.feed.mode, 'finished');
  assert.ok(end.sim_tasks.every(item => item.status === 'completed'), JSON.stringify(end.sim_tasks));
  for (const id of own) assert.deepEqual([task(end, id).agv_id, Boolean(task(end, id).reassigned)], ['AGV-02', false], id);
  assert.ok(end.battery_swap.completed_s > end.battery_swap.released_s);
  for (const action of ['battery_dispatched', 'staff_arrived', 'battery_installed'])
    assert.equal(entries.filter(entry => entry.category === 'incident' && entry.action === action).length, 1, action);

  // Đặt lại thì chạy lại từ đầu, sự cố xảy ra đúng mốc cũ.
  const reset = sandbox.control('reset');
  assert.equal(reset.battery_swap, null);
  sandbox.control('speed', 1);
  sandbox.control('start');
  const again = advance(FAULT_S);
  assert.equal(vehicle(again).fault_code, 'BATTERY_DEPLETED');
  assert.deepEqual(again.traffic.blocked_edges, [edge]);
});

test('chạy thử không đạt thì lắp lại, xe vẫn chờ tại chỗ', () => {
  const { sandbox, advance, state } = failed();
  sandbox.setStage('pending_confirmation'); dispatch(sandbox); advance(60);
  install(sandbox);
  const redo = sandbox.setStage('confirmed', true, null, { dispatched: true, service_count: 1 });
  assert.deepEqual(redo.traffic.blocked_edges, [state.battery_swap.edge_id]);
  advance(10);
  const second = install(sandbox, 2, 90);
  assert.equal(vehicle(second).battery_soc_pct, 90);
  close(sandbox, 2, 90);
  assert.ok(vehicle(advance(10)).speed_mps > 0);
});

test('pin tụt bất thường được cảnh báo trước khi hết pin, pin hao bình thường thì không', () => {
  const { sandbox, advance } = setup();
  sandbox.select('battery_depleted');
  sandbox.control('start');
  const dropping = state => state.alerts.filter(alert => alert.type === 'battery_drop');
  let first = null;
  for (let second = 2; second <= FAULT_S - 2; second += 2) {
    const alerts = dropping(advance(2));
    assert.ok(alerts.every(alert => alert.agv_ids[0] === 'AGV-02'), 'xe khác không bị báo');
    if (alerts.length) first ??= second;
  }
  assert.ok(first > FAULT_S - 30 && first <= FAULT_S - 20, `báo ở giây ${first}`);
});

test('API: nhập 10 nhiệm vụ → admin duyệt → hết pin → mang pin ra lắp tại chỗ → chạy tiếp', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'battery-api-'));
  const salt = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ accounts: [{
    username: 'tester', fullName: 'tester', role: 'admin', salt,
    hash: crypto.scryptSync('123', salt, 64).toString('hex')
  }], pending: [] }));
  const listener = net.createServer(); await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  const env = { ...process.env, PORT: String(port),
      AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'), AGV_TASKS_FILE: path.join(dir, 'tasks.json'),
      AGV_INCIDENT_FILE: path.join(dir, 'incidents.json'), AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl'),
      AGV_ALERTS_FILE: path.join(dir, 'alerts.json'), AGV_SIMULATION_HISTORY_FILE: path.join(dir, 'history.jsonl'),
      AGV_DISPATCH_FILE: path.join(dir, 'dispatch.json') };
  const start = () => spawn(process.execPath, ['src/server/server.js'], { cwd: path.resolve(__dirname, '..'),
    windowsHide: true, stdio: 'ignore', env });
  let server = start();
  t.after(() => {
    server.kill();
    const target = path.resolve(dir), root = path.resolve(os.tmpdir()) + path.sep;
    if (target.startsWith(root) && path.basename(target).startsWith('battery-api-'))
      fs.rmSync(target, { recursive: true, force: true });
  });
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const base = `http://127.0.0.1:${port}`;
  const waitForServer = async () => { for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base)).ok) break; } catch {}
    if (server.exitCode !== null || i === 99) throw new Error('Không khởi động được máy chủ thử');
    await pause(50);
  } };
  await waitForServer();
  let token;
  async function api(url, body) {
    const response = await fetch(base + url, { method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const data = await response.json();
    assert.ok(response.ok, data.error);
    return data;
  }
  token = (await api('/api/login', { username: 'tester', password: '123' })).token;
  const post = (url, body) => fetch(base + url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const rows = [['A-01','D1-01',100],['B-04','D2-01',120],['C-02','D1-02',80],['D-03','D2-02',150],['E-01','D1-03',50],
    ['A-05','D2-03',60],['E-05','D2-01',90],['B-02','D1-01',70],['C-06','D2-02',110],['D-06','D1-02',130]]
    .map(([start_point, destination, weight_kg], i) => ({ task_id: `PIN-${i + 1}`, start_point, destination, weight_kg,
      deadline_at: new Date(Date.now() + 86400000).toISOString() }));
  await api('/api/sandbox/select', { id: 'battery_depleted' });
  const imported = await api('/api/sandbox/plan/import', { rows, file_name: 'pin-10.xlsx' });
  assert.equal(imported.snapshot.scenario, 'battery_depleted');
  assert.equal(imported.result.assignments.length, 10);
  assert.equal(imported.snapshot.imported_plan.approval_pending, true);
  assert.equal((await post('/api/sandbox/control', { action: 'start' })).status, 409, 'chưa duyệt thì chưa chạy');
  const approved = await api('/api/sandbox/plan/approve', { revision: imported.revision });
  const faultS = approved.snapshot.feed.fault_at_s;
  const early = await post('/api/incidents', { description: 'Báo cáo hết pin trước khi xảy ra.' });
  assert.equal(early.status, 409);
  await api('/api/sandbox/control', { action: 'speed', speed: 32 });
  await api('/api/sandbox/control', { action: 'start' });
  await pause(faultS / 32 * 1000 + 1300);
  const state = await api('/api/sandbox/state');
  const edge = state.battery_swap.edge_id;
  const own = state.sim_tasks.filter(item => item.agv_id === 'AGV-02').map(item => item.task_id);
  assert.equal(own.length, 2);
  assert.ok(vehicle(state).fault_code === 'BATTERY_DEPLETED' && own.every(id => id.startsWith('PIN-')));
  assert.deepEqual(state.traffic.blocked_edges, [edge]);
  const critical = state.alerts.find(row => row.type === 'battery_depleted');
  await api(`/api/sandbox/alerts/${critical.id}/ack`, {});
  assert.equal((await api('/api/incidents')).incidents.length, 0, 'hết pin không tự lập hồ sơ');
  const incident = (await api('/api/incidents', { description: 'AGV-02 hết pin giữa đường, đã dừng.' })).incident;
  assert.equal(incident.fault_code, 'BATTERY_DEPLETED');
  assert.equal(incident.status, 'pending_confirmation');
  assert.equal(incident.battery_soc_pct, 0);
  assert.ok(incident.alert_ids.includes(critical.id));
  assert.ok(incident.alerts.some(alert => alert.type === 'battery_drop'), 'cảnh báo pin tụt bất thường gắn vào hồ sơ');
  assert.deepEqual([incident.evidence.edge_id, incident.evidence.payload_kg > 0, incident.evidence.occurred_s], [edge, true, faultS]);
  assert.equal(incident.evidence.soc_series.at(-1).soc_pct, 0);

  const act = (action, body) => api(`/api/incidents/${incident.id}/${action}`, body);
  const rejected = async (action, body, status = 409) => {
    const response = await post(`/api/incidents/${incident.id}/${action}`, body);
    assert.equal(response.status, status, action);
    return (await response.json()).error;
  };
  const service = { cause: 'degraded', old_battery_id: 'PIN-02A', new_battery_id: 'PIN-07B',
    location: 'Tại chỗ', battery_soc_pct: 95 };
  await rejected('confirm', { note: 'Xác nhận hết pin.' });
  await rejected('battery_service', service);
  assert.equal((await act('confirm_scene', {})).incident.status, 'confirmed');
  assert.match(await rejected('battery_service', service), /chưa mang pin/);
  await pause(2300);
  const arrived = await api('/api/sandbox/state');
  assert.equal(arrived.battery_swap.arrived, true);
  assert.equal(vehicle(arrived).fault_code, 'BATTERY_DEPLETED');

  // Khởi động lại máy chủ giữa lúc xử lý: phiên dựng lại đúng danh sách tự nhập và mốc mang pin ra.
  server.kill();
  await new Promise(resolve => server.once('exit', resolve));
  server = start();
  await waitForServer();
  token = (await api('/api/login', { username: 'tester', password: '123' })).token;
  assert.match(await rejected('battery_service', service), /không còn mở/);
  const joined = await api('/api/sandbox/join', { incident_id: incident.id });
  assert.equal(joined.imported_plan.file_name, 'pin-10.xlsx');
  assert.deepEqual([joined.battery_swap.edge_id, joined.battery_swap.arrived], [edge, true]);
  assert.equal(joined.alerts_recent.find(row => row.id === critical.id).acknowledged_by, 'tester');
  await rejected('close', { note: 'Chưa đủ điều kiện' });
  await rejected('test_release', { test_passed: true });
  await rejected('battery_service', { ...service, cause: '' }, 400);
  await rejected('battery_service', { ...service, new_battery_id: '' }, 400);
  await rejected('battery_service', { ...service, new_battery_id: 'pin-02a' }, 400);
  // Giữa đường không có chỗ sạc: gửi phương án sạc cũng được ghi là thay pin.
  assert.equal((await act('battery_service', { ...service, method: 'charge' })).incident.battery_service.method, 'replace');
  const serviced = vehicle(await api('/api/sandbox/state'));
  assert.deepEqual([serviced.battery_soc_pct, serviced.operating_state], [95, 'maintenance']);
  await rejected('test_release', { test_passed: false }, 400);
  const redo = (await act('test_release', { test_passed: false, note: 'Xe tụt áp khi chạy thử.' })).incident;
  assert.deepEqual([redo.status, redo.battery_service, redo.failed_services.length], ['confirmed', null, 1]);
  await act('battery_service', service);
  const closed = (await act('test_release', { test_passed: true })).incident;
  assert.equal(closed.status, 'closed');
  assert.ok(closed.closing.downtime_s > 0 && closed.closing.handling_s >= 0);
  assert.equal(closed.battery_flag, undefined, 'đã thay pin thì không gắn cờ');
  assert.equal(closed.task.disposition, 'resumed');
  assert.equal(closed.cargo.state, 'on_faulted_agv', 'hàng ở nguyên trên xe');
  assert.equal(closed.history.filter(step => step.action === 'road_reopened').length, 1);
  await api('/api/sandbox/control', { action: 'start' });
  await pause(400);
  const resumed = await api('/api/sandbox/state');
  assert.equal(vehicle(resumed).fault_code, null);
  assert.deepEqual(resumed.traffic.blocked_edges, []);
  const followed = (await api('/api/incidents')).incidents[0];
  assert.ok(followed.outcome.resumed_s > faultS && !followed.outcome.replacement_agv);
  const printed = await fetch(`${base}/api/incidents/${incident.id}/report`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(printed.status, 200);
  const html = await printed.text();
  for (const text of [incident.id, 'PIN-02A → PIN-07B', 'Chạy thử không đạt', 'không chuyển xe khác'])
    assert.ok(html.includes(text), text);
  const incidentHistory = await api('/api/simulation-history?category=incident');
  for (const action of ['reported', 'confirm_scene', 'battery_dispatched', 'staff_arrived', 'battery_installed', 'battery_service', 'test_release'])
    assert.ok(incidentHistory.items.some(row => row.action === action), action);
  await api('/api/sandbox/control', { action: 'reset' });
  await api('/api/sandbox/control', { action: 'start' });
  await pause(faultS / 32 * 1000 + 1300);
  const replay = await api('/api/sandbox/state');
  const nextIncident = (await api('/api/incidents', { description: 'Hết pin lần chạy lại.' })).incident;
  const allIncidents = (await api('/api/incidents')).incidents;
  assert.equal(allIncidents.length, 2);
  assert.equal(nextIncident.status, 'pending_confirmation');
  // Báo cáo bị từ chối rồi gửi lại: hồ sơ mới vẫn ghi đúng hiện trường lúc hết pin.
  await pause(400);
  await api('/api/sandbox/state');
  await api(`/api/incidents/${nextIncident.id}/reject`, { note: 'Thiếu thông tin, báo lại.' });
  const resent = (await api('/api/incidents', { description: 'Gửi lại biên bản.' })).incident;
  assert.deepEqual([resent.edge_id, resent.cargo.state], [edge, 'on_faulted_agv']);
  assert.notEqual(nextIncident.history_run_id, incident.history_run_id);
  assert.equal(replay.agvs.find(row => row.agv_id === 'AGV-02').fault_code, 'BATTERY_DEPLETED');
  assert.ok(replay.alerts.some(alert => alert.type === 'battery_depleted' && !alert.acknowledged_at));
});
