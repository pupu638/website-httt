const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
const warehouseStore = require('../src/server/warehouse-store');
const { createSandbox } = require('../src/server/scenario-sandbox');
const { createAlertService } = require('../src/server/agv-alerts');
const { createSimulationHistory, CATEGORIES } = require('../src/server/simulation-history');

const map = warehouseStore.loadCurrentMap();
const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs);
// AGV xuất phát từ trạm: mốc AGV-02 va kệ (FAULT_S) lấy từ manifest.
const FAULT_S = JSON.parse(fs.readFileSync(path.resolve(__dirname,
  '../data/agv/fault-scenarios/shelf_collision-runtime/manifest.json'), 'utf8')).fault_at_s;

function setup(owner = 'tester') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-simhist-'));
  const history = createSimulationHistory({ file: path.join(dir, 'simulation-history.jsonl') });
  let time = 1000;
  const sandbox = createSandbox({ map, agvs, owner, now: () => time, history });
  return { dir, history, sandbox, advance: ms => { time += ms; }, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('phiên mô phỏng có cảnh báo riêng, kể cả khi chạy nhanh vượt qua nhiều mốc 2 giây', () => {
  const { sandbox, advance, history, cleanup } = setup();
  try {
    sandbox.select('shelf_collision');
    sandbox.control('speed', 32);
    sandbox.control('start');
    advance(FAULT_S * 1000 / 32); // đúng mốc sự cố; phiên vẫn chạy tiếp
    const state = sandbox.current();
    assert.equal(state.feed.sample_elapsed_s, FAULT_S);
    const alert = state.alerts.find(item => item.agv_ids.includes('AGV-02') && item.type === 'shelf_collision');
    assert.equal(alert?.type, 'shelf_collision');
    assert.equal(alert.severity, 'critical');
    assert.equal(alert.rack_id, 'RACK-D');
    assert.match(alert.title, /AGV-02.*va vào kệ D/);
    assert.equal(alert.details.current_edge_id, 'E-015');
    assert.equal(alert.details.clearance_m, 0);
    assert.equal(alert.task_id, 'SIM-TASK-102');
    assert.equal(alert.status, 'active');
    // Ghi đủ vòng đời cảnh báo vào lịch sử mô phỏng, gắn với phiên và chủ phiên.
    const opened = history.query({ category: 'alert' }).items.filter(item => item.action === 'opened' && item.details.type === 'shelf_collision');
    assert.equal(opened.length, 1);
    assert.equal(opened[0].session_id, sandbox.id);
    assert.equal(opened[0].owner, 'tester');
    assert.equal(opened[0].details.alert_id, alert.id);
    assert.equal(opened[0].details.type, 'shelf_collision');
    assert.equal(opened[0].details.sample_elapsed_s, FAULT_S);
    assert.deepEqual(state.alerts.map(item => item.id), state.alerts_recent.filter(item => item.status === 'active').map(item => item.id));
    const acknowledged = sandbox.acknowledgeAlert(alert.id, 'admin1');
    assert.equal(acknowledged.acknowledged_by, 'admin1');
    const ack = history.query({ category: 'alert' }).items.find(item => item.action === 'acknowledged');
    assert.equal(ack.actor, 'admin1');
    // Đặt lại phiên thì cảnh báo cũ tự đóng, và việc đó cũng được ghi lại.
    sandbox.control('reset');
    const reset = sandbox.current();
    assert.equal(reset.alerts.length, 0);
    assert.ok(history.query({ category: 'alert' }).items.some(item => item.action === 'cleared' && item.details.alert_id === alert.id));
  } finally { cleanup(); }
});

test('va kệ chỉ phát khi có tiếp xúc, giữ nguyên mã khi sửa xe và hết khi đóng sự cố', () => {
  const { sandbox, advance, history, cleanup } = setup();
  try {
    sandbox.select('shelf_collision');
    sandbox.control('start');
    advance((FAULT_S - 2) * 1000);
    assert.ok(!sandbox.current().alerts.some(a => a.type === 'shelf_collision'));
    advance(2000);
    const [alert] = sandbox.current().alerts;
    assert.equal(alert.type, 'shelf_collision');
    sandbox.acknowledgeAlert(alert.id, 'minh');
    const linked = sandbox.linkIncident('AGV-02', 'INC-D').find(item => item.id === alert.id);
    assert.equal(linked.rack_id, 'RACK-D');
    assert.equal(linked.acknowledged_by, 'minh');
    for (const stage of ['pending_confirmation', 'confirmed', 'inspected', 'repairing', 'repaired']) {
      const { alerts } = sandbox.setStage(stage);
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0].id, alert.id);
      assert.equal(alerts[0].incident_id, 'INC-D');
    }
    assert.ok(!sandbox.setStage('closed', true).alerts.some(item => item.type === 'shelf_collision'));
    const log = history.query({ category: 'alert' }).items.filter(item => item.details.alert_id === alert.id);
    assert.deepEqual(log.map(item => item.action).sort(), ['acknowledged', 'cleared', 'linked', 'opened']);
  } finally { cleanup(); }
});

test('lịch sử mô phỏng ghi AGV, nhiệm vụ được ghép, lộ trình và quãng đường vào kho riêng', () => {
  const { sandbox, advance, history, cleanup } = setup('minh');
  try {
    sandbox.control('start');
    advance(20000);
    sandbox.control('pause');
    const summary = history.sessions();
    assert.equal(summary.length, 1);
    assert.equal(summary[0].session_id, sandbox.id);
    assert.equal(summary[0].owner, 'minh');
    assert.ok(summary[0].agvs.includes('AGV-01'));
    // Kịch bản Cơ bản: xe do thuật toán chọn, cả 5 nhiệm vụ (kể cả nhiệm vụ đến sau) đều được ghi.
    assert.equal(new Set(summary[0].matches.map(item => item.agv_id)).size, 5);
    assert.ok(summary[0].matches.some(item => item.task_id === 'SIM-TASK-102'));
    const route = history.query({ category: 'route' }).items;
    assert.ok(route.some(item => item.action === 'started' && item.details.edge_path.length > 0));
    const distance = route.find(item => item.action === 'distance' && item.agv_id === 'AGV-01');
    assert.ok(distance.details.distance_traveled_m > 0);
    assert.deepEqual(Object.keys(history.query({}).summary.counts).sort(), Object.keys(CATEGORIES).sort());
    assert.equal(history.query({ owner: 'khac' }).total, 0, 'lọc theo chủ phiên');
    assert.equal(history.query({ session_id: sandbox.id }).total > 0, true);
  } finally { cleanup(); }
});

test('lưu sự kiện, từng mẫu vị trí và đường vòng của xe tránh đoạn phong tỏa, đọc lại sau khởi động', () => {
  const { sandbox, advance, history, dir, cleanup } = setup();
  try {
    sandbox.select('shelf_collision');
    sandbox.control('start');
    // Chưa ai dời xe lỗi nên E-015 còn phong tỏa, AGV-03 phải đi vòng.
    advance(400 * 1000);
    const moving = sandbox.current();
    assert.ok(moving.agvs.find(row => row.agv_id === 'AGV-03').detour);
    sandbox.setStage('closed', true);
    advance(300000); // đường vòng dài hơn: xe giao xong sau mốc 600 giây
    sandbox.current();
    const reopened = createSimulationHistory({ file: path.join(dir, 'simulation-history.jsonl') });
    const all = reopened.entriesOf(e => e.session_id === sandbox.id);
    const points = all.filter(e => e.action === 'position' && e.agv_id === 'AGV-03');
    assert.ok(points.some(e => e.details.sample_elapsed_s === 100), 'không bỏ mẫu khi chuyển nhanh');
    assert.ok(points.some(e => e.details.sample_elapsed_s === 380 && e.details.speed_mps > 0 && e.details.current_edge_id &&
      e.details.current_edge_id !== 'E-015'));
    const actions = all.filter(e => e.action === 'event');
    assert.ok(actions.some(e => e.agv_id === 'AGV-02' && e.details.event_type === 'loading_completed'));
    assert.ok(actions.some(e => e.agv_id === 'AGV-03' && e.details.event_type === 'reroute_started'));
    assert.ok(actions.some(e => e.agv_id === 'AGV-03' && e.details.event_type === 'task_completed'));
    const rerouted = all.filter(e => e.action === 'rerouted' && e.agv_id === 'AGV-03');
    assert.equal(rerouted.length, 1);
    assert.deepEqual(rerouted[0].details.reversed_edges, []);
    assert.equal(rerouted[0].details.sample_elapsed_s, 394);
    // Ghép và giữ chỗ của cả 10 nhiệm vụ được ghi, mỗi dòng một lần.
    const matching = all.filter(e => e.category === 'matching');
    assert.equal(matching.filter(e => ['matched', 'reserved'].includes(e.action) && e.details.sample_elapsed_s === 0).length, 10);
    assert.equal(new Set(matching.map(e => e.details.log_id)).size, matching.length);
    assert.equal(all.filter(e => e.action === 'held').length, 0, 'không còn xe đứng chờ');
    assert.equal(new Set(points.map(e => e.details.sample_elapsed_s)).size, points.length);
  } finally { cleanup(); }
});
test('dựng lại phiên sau khi khởi động lại không ghi trùng cảnh báo và giữ liên kết sự cố', () => {
  const { sandbox, history, cleanup } = setup();
  try {
    sandbox.restore({ status: 'pending_confirmation', zoneConfirmed: false, incident_id: 'INC-X', agv_id: 'AGV-02' });
    assert.equal(history.query({}).total, 0);
    const state = sandbox.current();
    assert.equal(state.alerts.find(item => item.agv_ids.includes('AGV-02')).incident_id, 'INC-X');
  } finally { cleanup(); }
});

test('khôi phục tiến độ khi AGV-03 đang đi vòng, sau đó tiếp tục đúng chỗ', () => {
  const { sandbox, history, advance, cleanup } = setup();
  try {
    sandbox.select('shelf_collision');
    sandbox.control('start');
    advance(400 * 1000);
    sandbox.control('pause');
    const before = sandbox.current();
    const restored = createSandbox({ map, agvs, owner: 'tester', id: sandbox.id, history });
    const after = restored.restore({ status: null });
    assert.equal(after.feed.sample_elapsed_s, 400);
    assert.equal(after.feed.mode, 'paused');
    const vehicle = state => state.agvs.find(item => item.agv_id === 'AGV-03');
    assert.ok(vehicle(after).detour);
    assert.deepEqual([vehicle(after).x_m, vehicle(after).y_m], [vehicle(before).x_m, vehicle(before).y_m]);
    assert.deepEqual(after.sim_tasks, before.sim_tasks, 'hàng đợi và phân công giữ nguyên sau khởi động lại');
    assert.deepEqual(after.traffic.waiting_agvs, []);
    assert.equal(after.history_run_id, before.history_run_id);
  } finally { cleanup(); }
});
test('mỗi lần phát lại có mã riêng và lọc lịch sử theo lần chạy', () => {
  const { sandbox, history, advance, cleanup } = setup();
  try {
    sandbox.select('shelf_collision');
    const first = sandbox.control('start').history_run_id;
    advance(FAULT_S * 1000); sandbox.current();
    sandbox.setStage('closed', true);
    sandbox.control('reset');
    const second = sandbox.control('start').history_run_id;
    assert.ok(first && second && first !== second);
    const selected = history.query({ history_run_id: first, pageSize: 5000 });
    assert.ok(selected.items.length > 0);
    assert.ok(selected.items.every(item => item.details.history_run_id === first));
    assert.ok(history.runs({ owner: 'tester', session_id: sandbox.id }).some(run => run.id === second));
    assert.equal(history.runs({ owner: 'another' }).length, 0);
  } finally { cleanup(); }
});

test('bộ cảnh báo phát sự kiện mở, xem, hết và gắn sự cố; lỗi ghi không làm hỏng đánh giá', () => {
  const events = [];
  const racks = { map_id: 'T', version: 1, racks: [{ id: 'RACK-1', x_m: 10, y_m: 0, width_m: 2, height_m: 2 }] };
  const bots = [{ agv_id: 'A', length_m: 2, width_m: 1, safe_distance_m: 0.6, position_accuracy_m: 0.03 }];
  const service = createAlertService({ file: null, onEvent: (type, alert) => { events.push(`${type}:${alert.type}`); if (type === 'opened') throw new Error('ghi lỗi'); } });
  const row = (t, x, heading) => ({ agv_id: 'A', seq: t, elapsed_s: t, timestamp: new Date(Date.UTC(2026, 11, 12, 0, 0, t)).toISOString(),
    source: 'simulation', connection: { status: 'online' }, x_m: x, y_m: 1, heading_deg: heading, speed_mps: 1,
    operating_state: 'idle', task_id: null, task_phase: null });
  const run = (t, x, heading) => service.evaluate({ map: racks, agvs: bots, snapshot: { epoch: 1,
    feed: { run_id: 'R', source: 'simulation', mode: 'running', sample_elapsed_s: t }, agvs: [row(t, x, heading)] } });
  run(0, 5, 0);
  const [alert] = run(2, 7, 0);
  assert.equal(alert.type, 'rack_proximity');
  const linked = service.linkIncident({ agv_id: 'A', incident_id: 'INC-1' });
  assert.equal(linked.length, 1);
  assert.equal(linked[0].id, alert.id);
  assert.equal(service.list({ activeOnly: true })[0].incident_id, 'INC-1');
  service.acknowledge(alert.id, 'ann');
  run(4, 7, 180);
  assert.deepEqual(events, ['opened:rack_proximity', 'linked:rack_proximity', 'acknowledged:rack_proximity', 'cleared:rack_proximity']);
  assert.equal(service.list()[0].incident_id, 'INC-1', 'cảnh báo đã hết vẫn nhớ sự cố');
});
