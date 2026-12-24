const { test } = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const path = require('node:path');
const warehouseStore = require('../src/server/warehouse-store');
const { createSandbox } = require('../src/server/scenario-sandbox');
const { confirmedCargoDrop } = require('../src/server/simulation-fault-confirmation');
// AGV xuất phát từ trạm: AGV-02 lấy xong hàng ở LOADED_S và rớt hàng ở FAULT_S (đọc từ manifest).
const FAULT_S = JSON.parse(require('node:fs').readFileSync(require('node:path').resolve(__dirname,
  '../data/agv/fault-scenarios/cargo_dropped-runtime/manifest.json'), 'utf8')).fault_at_s;
const LOADED_S = FAULT_S - 30;

function setup() {
  const map = warehouseStore.loadCurrentMap();
  const workbook = XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx'));
  const agvs = XLSX.utils.sheet_to_json(workbook.Sheets.AGVs);
  let now = 0;
  const entries = [];
  const sandbox = createSandbox({ map, agvs, owner: 'test', now: () => now, history: { record: entry => entries.push(entry) } });
  sandbox.select('cargo_dropped');
  sandbox.control('start');
  return { map, agvs, sandbox, entries, advance(s) { now += s * 1000; return sandbox.current(); } };
}

const vehicle = (state, id = 'AGV-02') => state.agvs.find(row => row.agv_id === id);

test('rớt hàng: số tải tụt về 0 trước khi tới dock, có cảnh báo, AGV dừng và đường bị phong tỏa; phiên vẫn chạy', () => {
  const { advance } = setup();
  const pickup = advance(LOADED_S);
  assert.equal(vehicle(pickup).payload_kg, 120);
  assert.equal(vehicle(pickup).task_id, 'SIM-TASK-102');
  assert.ok(pickup.events.some(event => event.event_type === 'loading_completed' && event.elapsed_s === LOADED_S));
  const before = advance(FAULT_S - 2 - LOADED_S);
  assert.equal(before.dropped_cargo, null);
  assert.equal(vehicle(before).payload_kg, 120);
  const impact = advance(2);
  const alert = impact.alerts.find(row => row.type === 'cargo_dropped');
  assert.equal(impact.feed.sample_elapsed_s, FAULT_S);
  assert.equal(impact.feed.mode, 'running', 'rớt hàng không làm dừng cả phiên');
  assert.equal(vehicle(impact).speed_mps, 0);
  assert.equal(vehicle(impact).payload_kg, 0);
  assert.notEqual(vehicle(impact).current_node_id, 'D2-01', 'hàng rơi khi chưa tới dock');
  assert.equal(vehicle(impact).fault_code, 'CARGO_DROPPED');
  assert.equal(alert.severity, 'critical');
  assert.equal(impact.dropped_cargo.weight_kg, 120);
  assert.equal(impact.incident_stage, null, 'không tự lập hồ sơ: chờ nhân viên gửi sự cố');
  assert.deepEqual(impact.traffic.blocked_edges, ['E-015']);
  assert.ok(impact.events.some(event => event.event_type === 'task_interrupted' && event.elapsed_s === FAULT_S));
  assert.equal(impact.sim_tasks.find(task => task.task_id === 'SIM-TASK-102').status, 'interrupted');
  // Chưa gửi sự cố thì xe cứ đứng đó và đường vẫn phong tỏa.
  const later = advance(60);
  assert.deepEqual([vehicle(later).x_m, vehicle(later).y_m], [vehicle(impact).x_m, vehicle(impact).y_m]);
  assert.deepEqual(later.traffic.blocked_edges, ['E-015']);
  assert.equal(later.cargo_reload, null);
});

test('rớt hàng: 3 giây sau khi gửi sự cố nhân viên xếp hàng lên lại, AGV đủ tải, mở đường và chạy tiếp nhiệm vụ', () => {
  const { sandbox, advance, entries } = setup();
  advance(FAULT_S + 20);
  const recordedS = sandbox.setStage('pending_confirmation').feed.sample_elapsed_s;
  const early = advance(2);
  assert.equal(vehicle(early).fault_code, 'CARGO_DROPPED', 'chưa đủ 3 giây thì hàng vẫn nằm dưới đất');
  assert.equal(vehicle(early).payload_kg, 0);
  assert.deepEqual(early.traffic.blocked_edges, ['E-015']);
  assert.equal(early.cargo_reload, null);
  const reloaded = advance(2);
  assert.equal(reloaded.feed.sample_elapsed_s, recordedS + 4);
  assert.equal(vehicle(reloaded).payload_kg, 120, 'AGV ghi nhận đủ tải');
  assert.equal(vehicle(reloaded).load_state, 'loaded');
  assert.equal(vehicle(reloaded).fault_code, null);
  assert.equal(vehicle(reloaded).task_id, 'SIM-TASK-102');
  assert.deepEqual(reloaded.traffic.blocked_edges, [], 'giải phóng phong tỏa');
  assert.equal(reloaded.dropped_cargo, null);
  assert.equal(reloaded.cargo_reload.weight_kg, 120);
  assert.equal(reloaded.alerts.find(row => row.type === 'cargo_dropped'), undefined, 'cảnh báo tự hết khi đủ tải');
  const task = reloaded.sim_tasks.find(item => item.task_id === 'SIM-TASK-102');
  assert.deepEqual([task.status, task.agv_id, task.reassigned], ['resumed', 'AGV-02', false]);
  const resumeX = vehicle(reloaded).x_m;
  const moving = advance(6);
  assert.equal(vehicle(moving).payload_kg, 120);
  assert.ok(vehicle(moving).speed_mps > 0, 'xe chạy tiếp');
  assert.ok(vehicle(moving).x_m !== resumeX || vehicle(moving).y_m !== vehicle(reloaded).y_m);
  assert.ok(entries.some(entry => entry.category === 'incident' && entry.action === 'cargo_reloaded'));
  assert.ok(entries.some(entry => entry.category === 'route' && entry.action === 'unblocked'));
  assert.ok(entries.some(entry => entry.category === 'matching' && entry.action === 'task_resumed' && entry.task_id === 'SIM-TASK-102'));
  assert.ok(entries.some(entry => entry.category === 'alert' && entry.action === 'cleared' && entry.details.type === 'cargo_dropped'));
  // Xe giao nốt hàng ở D2-01 rồi về trạm P2; nhiệm vụ hoàn thành.
  let state = moving;
  for (let i = 0; i < 400 && state.sim_tasks.find(item => item.task_id === 'SIM-TASK-102').status !== 'completed'; i++) state = advance(2);
  assert.equal(state.sim_tasks.find(item => item.task_id === 'SIM-TASK-102').status, 'completed');
  assert.ok(state.events.some(event => event.agv_id === 'AGV-02' && event.event_type === 'task_completed'));
  for (let i = 0; i < 400 && state.feed.mode === 'running'; i++) state = advance(2);
  assert.equal(vehicle(state).current_node_id, 'P2');
  assert.equal(vehicle(state).operating_state, 'idle');
  assert.equal(vehicle(state).payload_kg, 0);
});

test('rớt hàng: xe vướng đoạn phong tỏa tính lại route, xe khác đi bình thường; mở đường không làm xe nhảy vị trí', () => {
  const { sandbox, advance } = setup();
  let state = advance(FAULT_S);
  const lastSeen = new Map();
  const jumps = [];
  const track = snapshot => {
    for (const row of snapshot.agvs) {
      const prev = lastSeen.get(row.agv_id);
      if (prev && Math.hypot(prev.x_m - row.x_m, prev.y_m - row.y_m) > 3) jumps.push([snapshot.feed.sample_elapsed_s, row.agv_id]);
      lastSeen.set(row.agv_id, row);
    }
  };
  while (state.feed.sample_elapsed_s < 342) { state = advance(2); track(state); }
  assert.deepEqual(state.traffic.blocked_edges, ['E-015']);
  assert.ok(vehicle(state, 'AGV-05').detour, 'AGV-05 đi vòng thay vì chờ');
  assert.equal(state.traffic.detours[0].agv_id, 'AGV-05');
  assert.deepEqual(state.traffic.waiting_agvs, []);
  assert.equal(vehicle(state, 'AGV-01').detour, undefined, 'xe không vướng đường vẫn đi bình thường');
  state = sandbox.setStage('pending_confirmation'); track(state);
  for (let i = 0; i < 400 && state.feed.mode === 'running'; i++) { state = advance(2); track(state); }
  assert.deepEqual(jumps, []);
  assert.deepEqual(state.sim_tasks.map(task => task.status), ['completed', 'completed', 'completed']);
  assert.equal(vehicle(state, 'AGV-05').current_node_id, 'E-08', 'AGV-05 giao xong ở E-08 như kịch bản');
});

test('rớt hàng: đóng hồ sơ không làm AGV chạy tiếp bị kéo về điểm cũ; phát lại lần mới dùng cảnh báo mới', () => {
  const { sandbox, advance } = setup();
  const first = advance(FAULT_S);
  const impactAlert = first.alerts.find(row => row.type === 'cargo_dropped');
  sandbox.setStage('pending_confirmation');
  advance(4);
  const closed = sandbox.setStage('closed', true, null, { recovered: true });
  assert.deepEqual(closed.traffic.blocked_edges, []);
  assert.equal(vehicle(closed).payload_kg, 120);
  assert.equal(vehicle(closed).fault_code, null);
  assert.notEqual(vehicle(closed).operating_state, 'idle', 'xe vẫn đang làm nhiệm vụ');
  const moving = advance(10);
  assert.ok(vehicle(moving).speed_mps > 0);
  const replay = sandbox.control('replay');
  assert.notEqual(replay.history_run_id, first.history_run_id);
  assert.ok(replay.alerts_recent.every(row => row.id !== impactAlert.id));
  assert.notEqual(advance(FAULT_S).alerts.find(row => row.type === 'cargo_dropped').id, impactAlert.id);
});

test('cargo confirmation needs adjacent loaded telemetry, a valid stopped position and an active delivery', () => {
  const { map, agvs, advance } = setup();
  const previous = advance(FAULT_S - 2);
  assert.equal(previous.cargo_drop_confirmation, undefined);
  assert.ok(previous.alerts.every(item => item.type !== 'cargo_dropped'));
  const fault = advance(2);
  const result = fault.cargo_drop_confirmation;
  assert.deepEqual([result.before_elapsed_s, result.elapsed_s, result.payload_before_kg, result.payload_after_kg],
    [FAULT_S - 2, FAULT_S, 120, 0]);
  const alert = fault.alerts.find(item => item.type === 'cargo_dropped');
  assert.equal(alert.severity, 'critical');
  assert.equal(alert.details.confirmed, true);
  assert.ok(confirmedCargoDrop(fault, map, agvs, vehicle(previous)));
  for (const changed of [{ task_phase: 'unloading' }, { speed_mps: 1 }, { payload_kg: 120 }, { x_m: -5 },
    { current_edge_id: 'E-001' }, { load_state: 'loaded' }, { fault_code: null }, { operating_state: 'working' }]) {
    const state = structuredClone(fault);
    Object.assign(vehicle(state), changed);
    assert.equal(confirmedCargoDrop(state, map, agvs, vehicle(previous)), null);
  }
  for (const changed of [{ load_state: 'empty' }, { payload_kg: 0 }, { elapsed_s: FAULT_S - 4 }, { task_id: 'other' }])
    assert.equal(confirmedCargoDrop(fault, map, agvs, { ...vehicle(previous), ...changed }), null);
});

const forklift = { handling: 'forklift', assessment: 'intact' };

test('rớt hàng, nhánh forklift: kéo xe về trạm rồi xe nâng giao hàng tại dock; đường chỉ mở khi hàng đã đi', () => {
  const { sandbox, advance } = setup();
  advance(FAULT_S + 4);
  let state = sandbox.setStage('confirmed', true, null, forklift);
  const plan = state.cargo_forklift;
  assert.equal(plan.station, 'P2');
  assert.equal(plan.dock_node_id, 'D2-01');
  assert.ok(plan.returned_s < plan.arrives_s && plan.arrives_s < plan.pickup_s && plan.pickup_s < plan.dock_s);
  const to = second => { while (state.feed.sample_elapsed_s < second) state = advance(2); return state; };
  to(plan.returned_s - 10);
  assert.equal(vehicle(state).being_towed, true);
  assert.equal(state.cargo_reload, null, 'không xếp hàng lại lên xe');
  assert.deepEqual(state.traffic.blocked_edges, ['E-015']);
  to(plan.returned_s + 4);
  assert.equal(vehicle(state).current_node_id, 'P2');
  assert.equal(vehicle(state).operating_state, 'maintenance');
  assert.equal(vehicle(state).payload_kg, 0);
  assert.equal(state.cargo_forklift.marker.kind, 'forklift');
  assert.ok(state.dropped_cargo, 'hàng còn dưới đất tới khi xe nâng xúc');
  assert.deepEqual(state.traffic.blocked_edges, ['E-015']);
  to(plan.pickup_s);
  assert.equal(state.dropped_cargo, null);
  assert.deepEqual(state.traffic.blocked_edges, ['E-015'], 'xe nâng còn trên lối đi');
  to(plan.dock_s);
  assert.deepEqual(state.traffic.blocked_edges, []);
  assert.equal(state.cargo_forklift.marker, null);
  assert.equal(vehicle(state).fault_code, null);
  assert.equal(state.alerts.find(row => row.type === 'cargo_dropped'), undefined);
  const task = state.sim_tasks.find(item => item.task_id === 'SIM-TASK-102');
  assert.deepEqual([task.status, task.by_forklift, task.reassigned], ['completed', true, false]);
  assert.ok(state.events.some(event => event.event_type === 'task_completed_by_forklift'));
  state = sandbox.setStage('closed', true, null, { ...forklift, recovered: true });
  assert.equal(vehicle(state).operating_state, 'idle');
  assert.equal(vehicle(state).current_node_id, 'P2');
  for (let i = 0; i < 500 && state.feed.mode === 'running'; i++) state = advance(2);
  assert.equal(state.feed.mode, 'finished');
  assert.equal(vehicle(state).current_node_id, 'P2');
  assert.deepEqual(state.sim_tasks.map(item => item.status), ['completed', 'completed', 'completed']);
});

test('rớt hàng, nhánh forklift gửi muộn: phiên chạy tiếp tới khi hàng về dock; hàng hư thì không tính hoàn thành', () => {
  const { sandbox, advance } = setup();
  let state = advance(FAULT_S);
  for (let i = 0; i < 600 && state.feed.mode === 'running'; i++) state = advance(2);
  assert.equal(state.feed.mode, 'finished');
  state = sandbox.setStage('confirmed', true, null, { handling: 'forklift', assessment: 'damaged' });
  assert.equal(state.feed.mode, 'running');
  for (let i = 0; i < 200 && state.feed.mode === 'running'; i++) state = advance(2);
  assert.equal(state.cargo_forklift.delivered, true);
  assert.deepEqual(state.traffic.blocked_edges, []);
  assert.equal(state.sim_tasks.find(item => item.task_id === 'SIM-TASK-102').status, 'damaged_at_dock');
});
