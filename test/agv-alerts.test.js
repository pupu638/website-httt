const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAlertService } = require('../src/server/agv-alerts');
const { fromDataset } = require('../src/server/alert-simulation-tasks');
const XLSX = require('xlsx');

const map = { map_id: 'TEST', version: 1, racks: [{ id: 'RACK-1', x_m: 10, y_m: 0, width_m: 2, height_m: 2 }] };
const agvs = ['A', 'B'].map(agv_id => ({ agv_id, length_m: 2, width_m: 1,
  safe_distance_m: 0.6, position_accuracy_m: 0.03 }));
const row = (agv_id, elapsed_s, overrides = {}) => ({ agv_id, seq: elapsed_s / 2, elapsed_s,
  timestamp: new Date(Date.UTC(2026, 11, 12, 0, 0, elapsed_s)).toISOString(),
  source: 'simulation', connection: { status: 'online' }, x_m: 0, y_m: 1,
  heading_deg: 0, speed_mps: 0, operating_state: 'idle', task_phase: null, task_id: null, ...overrides });
const snapshot = (elapsed_s, rows, mode = 'running') => ({ epoch: 1,
  feed: { run_id: 'TEST-RUN', source: 'simulation', mode, sample_elapsed_s: elapsed_s }, agvs: rows });

test('mã lỗi va kệ cần đúng bản đồ, đúng kệ và tiếp xúc thực trong mô phỏng', () => {
  const service = createAlertService({ file: null });
  const evaluate = (overrides, feed = {}) => {
    const state = snapshot(40, [row('A', 40, { x_m: 9, operating_state: 'fault', current_edge_id: 'missing',
      fault_code: 'SHELF_COLLISION', map_id: map.map_id, map_version: map.version, ...overrides })], 'paused');
    Object.assign(state.feed, { collision_rack_id: 'RACK-1', ...feed });
    return service.evaluate({ snapshot: state, map, agvs }).map(item => item.type);
  };
  assert.deepEqual(evaluate({ x_m: 8.773 }), ['position_anomaly']);
  assert.deepEqual(evaluate({ fault_code: null }), ['position_anomaly']);
  assert.deepEqual(evaluate({ map_version: 2 }), ['position_anomaly']);
  assert.deepEqual(evaluate({}, { source: 'live' }), ['position_anomaly']);
  assert.deepEqual(evaluate({}, { collision_rack_id: 'RACK-2' }), ['position_anomaly']);
  assert.deepEqual(evaluate({}), ['shelf_collision']);
  assert.deepEqual(evaluate({ fault_code: null, current_edge_id: null }), ['rack_proximity']);
});

test('rack approach warns, overlap escalates, and moving away clears without creating an incident', () => {
  const alerts = createAlertService({ file: null, now: () => Date.UTC(2026, 11, 12) });
  const evaluate = (t, x, heading) => alerts.evaluate({ snapshot: snapshot(t, [row('A', t,
    { x_m: x, heading_deg: heading, speed_mps: 1 })]), map, agvs });
  assert.equal(evaluate(0, 5, 0).length, 0);
  const warning = evaluate(2, 7, 0);
  assert.equal(warning.length, 1);
  assert.equal(warning[0].type, 'rack_proximity');
  assert.equal(warning[0].severity, 'warning');
  const critical = evaluate(4, 9.5, 0);
  assert.equal(critical.length, 1);
  assert.equal(critical[0].severity, 'critical');
  assert.equal(critical[0].id, warning[0].id, 'same risk keeps one alert');
  assert.equal(evaluate(6, 7, 180).length, 0);
  assert.equal(alerts.list()[0].status, 'cleared');
});

test('approaching AGVs warn before their footprints meet and clear when they separate', () => {
  const alerts = createAlertService({ file: null });
  const evaluate = (t, separation) => alerts.evaluate({ snapshot: snapshot(t, [
    row('A', t, { x_m: 0, y_m: 5, heading_deg: 0, speed_mps: 1 }),
    row('B', t, { x_m: separation, y_m: 5, heading_deg: 180, speed_mps: 1 })
  ]), map, agvs });
  assert.equal(evaluate(0, 14).length, 0);
  assert.equal(evaluate(2, 7)[0].type, 'agv_proximity');
  assert.equal(evaluate(4, 5)[0].severity, 'critical');
  assert.equal(evaluate(6, 20).length, 0);
});

test('a working AGV stalled for 30 simulated seconds warns; loading and pause do not', () => {
  const alerts = createAlertService({ file: null });
  const moving = (t, phase = 'to_dropoff', mode = 'running') => alerts.evaluate({ snapshot: snapshot(t,
    [row('A', t, { x_m: 0, y_m: 10, operating_state: 'working', task_id: 'TASK-1',
      task_phase: phase, speed_mps: 0, route_id: 'R1', route_remaining_m: 12 })], mode), map, agvs });
  for (let t = 0; t < 30; t += 2) assert.equal(moving(t).length, 0);
  assert.equal(moving(30)[0].type, 'stalled');
  assert.equal(moving(32, 'loading').length, 0);
  for (let t = 34; t <= 40; t += 2) assert.equal(moving(t, 'to_dropoff').length, 0);
  assert.equal(moving(40, 'to_dropoff', 'paused').length, 0);
});

test('acknowledgement persists, does not clear an active warning, and a new run closes it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-alert-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'alerts.json');
  const service = createAlertService({ file });
  const active = service.evaluate({ snapshot: snapshot(0, [row('A', 0,
    { x_m: 9.5, speed_mps: 0 })]), map, agvs })[0];
  assert.ok(active);
  assert.equal(service.acknowledge(active.id, 'admin').status, 'active');
  assert.equal(service.list({ activeOnly: true })[0].acknowledged_by, 'admin');
  const restarted = createAlertService({ file });
  assert.equal(restarted.list({ activeOnly: true })[0].acknowledged_by, 'admin');
  restarted.evaluate({ snapshot: { ...snapshot(0, [row('A', 0, { x_m: 0 })]), epoch: 2 }, map, agvs });
  assert.equal(restarted.list({ activeOnly: true }).length, 0);
  assert.equal(restarted.list()[0].status, 'cleared');
});

test('an active stall survives a server restart while the AGV remains stopped', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-stall-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'alerts.json');
  let service = createAlertService({ file });
  const stopped = seconds => row('A', seconds, { x_m: 0, y_m: 10,
    operating_state: 'working', task_id: 'TASK-1', task_phase: 'to_dropoff',
    speed_mps: 0, route_id: 'R1', route_remaining_m: 12 });
  const evaluate = (seconds, sample = stopped(seconds)) => service.evaluate({
    snapshot: snapshot(seconds, [sample]), map, agvs });
  for (let seconds = 0; seconds <= 30; seconds += 2) evaluate(seconds);
  const original = service.list({ activeOnly: true }).find(item => item.type === 'stalled');
  assert.ok(original);
  service = createAlertService({ file });
  assert.equal(evaluate(30).find(item => item.type === 'stalled')?.id, original.id);
  assert.equal(evaluate(32).find(item => item.type === 'stalled')?.id, original.id);
  assert.equal(evaluate(34, { ...stopped(34), x_m: 1, speed_mps: 1 }).some(item => item.type === 'stalled'), false);
});

test('paused playback does not extrapolate motion and loss of fresh telemetry clears a risk', () => {
  const service = createAlertService({ file: null });
  const nearRack = row('A', 0, { x_m: 7, speed_mps: 1 });
  const evaluate = (mode, rows) => service.evaluate({ snapshot: snapshot(0, rows, mode), map, agvs });
  assert.equal(evaluate('paused', [nearRack]).length, 0);
  assert.equal(evaluate('running', [nearRack])[0].type, 'rack_proximity');
  assert.equal(evaluate('running', [{ ...nearRack, connection: { status: 'stale' } }]).length, 0);
  assert.match(service.list()[0].clear_reason, /telemetry mới/);
});

test('battery alert uses the remaining route and clears only above the reserve margin', () => {
  const warehouse = require('../data/warehouse/maps/warehouse-01.json');
  const workbook = XLSX.readFile('data/agv/agvs.xlsx');
  const vehicle = XLSX.utils.sheet_to_json(workbook.Sheets.AGVs, { defval: '', raw: true })
    .find(item => item.agv_id === 'AGV-01');
  // A clean checkout has no operational tasks; keep this route fixture explicit.
  const task = { task_id: 'BATTERY-RESERVE-TEST', map_id: warehouse.map_id,
    map_version: warehouse.version, start_node_id: 'C-02', destination_node_id: 'D1-02', weight_kg: 80 };
  const service = createAlertService({ file: null });
  const evaluate = (t, soc) => service.evaluate({ snapshot: snapshot(t, [row('AGV-01', t,
    { x_m: vehicle.initial_x_m, y_m: vehicle.initial_y_m,
      heading_deg: vehicle.initial_heading_deg, current_node_id: vehicle.initial_node_id,
      battery_soc_pct: soc, operating_state: 'working', task_phase: 'to_pickup', task_id: task.task_id })]),
    map: warehouse, agvs: [vehicle], tasks: [task] });
  const low = evaluate(0, 21).find(item => item.type === 'battery_reserve');
  assert.ok(low);
  assert.ok(low.details.after_return_pct < 20);
  assert.equal(low.details.reserve_pct, 20);
  assert.equal(evaluate(2, 22).some(item => item.id === low.id), true, '2-point hysteresis keeps one alert');
  assert.equal(evaluate(4, 80).some(item => item.type === 'battery_reserve'), false);
});

test('battery still warns on the charger leg without a task and with simulation-only task IDs', () => {
  const warehouse = require('../data/warehouse/maps/warehouse-01.json');
  const workbook = XLSX.readFile('data/agv/agvs.xlsx');
  const vehicles = XLSX.utils.sheet_to_json(workbook.Sheets.AGVs, { defval: '', raw: true });
  const telemetry = fs.readFileSync('data/agv/simulation-demo/telemetry.jsonl', 'utf8')
    .trim().split(/\r?\n/).map(JSON.parse);
  const inferred = fromDataset({ telemetry });
  const pickup = telemetry.find(item => item.task_phase === 'to_pickup' && item.task_id === 'SIM-TASK-105');
  const charger = telemetry.find(item => item.task_phase === 'to_charger' && !item.task_id);
  assert.ok(inferred.find(item => item.task_id === pickup.task_id)?.destination_node_id);
  const service = createAlertService({ file: null });
  const evaluate = (sample, epoch) => service.evaluate({ snapshot: { epoch,
    feed: { run_id: 'DEMO', source: 'simulation', mode: 'running', sample_elapsed_s: sample.elapsed_s },
    agvs: [{ ...sample, battery_soc_pct: 5, connection: { status: 'online' } }] },
    map: warehouse, agvs: vehicles, tasks: inferred });
  assert.ok(evaluate(pickup, 1).some(item => item.type === 'battery_reserve' &&
    item.task_id === 'SIM-TASK-105'));
  assert.ok(evaluate(charger, 2).some(item => item.type === 'battery_reserve' &&
    item.task_id === null));
});

test('task link loss escalates at offline and clears on a fresh online message', () => {
  const service = createAlertService({ file: null });
  const evaluate = (t, status, age) => service.evaluate({ snapshot: snapshot(t, [row('A', t,
    { x_m: 0, y_m: 10, task_id: 'TASK-1', operating_state: 'working',
      connection: { status, age_s: age, last_seen_at: '2026-12-12T00:00:00.000Z' } })]), map, agvs });
  assert.equal(evaluate(0, 'online', 0).length, 0);
  const stale = evaluate(2, 'stale', 7).find(item => item.type === 'task_link_loss');
  assert.equal(stale.severity, 'warning');
  const offline = evaluate(4, 'offline', 11).find(item => item.type === 'task_link_loss');
  assert.equal(offline.id, stale.id);
  assert.equal(offline.severity, 'critical');
  assert.equal(evaluate(6, 'online', 0).some(item => item.type === 'task_link_loss'), false);
});

test('invalid location and route are flagged and excluded from collision predictions', () => {
  const positionMap = { ...map, coordinate_system: { width_m: 20, height_m: 20 },
    nodes: [{ id: 'N0', x_m: 0, y_m: 5 }, { id: 'N1', x_m: 10, y_m: 5 }],
    edges: [{ id: 'E', from: 'N0', to: 'N1', width_m: 2, enabled: true }] };
  const vehicles = [{ ...agvs[0], max_speed_mps: 1 }];
  const service = createAlertService({ file: null });
  const evaluate = (t, overrides) => service.evaluate({ snapshot: snapshot(t, [row('A', t,
    { x_m: 0, y_m: 5, current_edge_id: 'E', edge_progress: 0, ...overrides })]),
    map: positionMap, agvs: vehicles });
  assert.equal(evaluate(0, {}).length, 0);
  const jump = evaluate(2, { x_m: 8, edge_progress: 0.8 });
  assert.equal(jump[0].type, 'position_anomaly');
  assert.match(jump[0].details.reasons.join(' '), /nhảy/);
  const offRoute = evaluate(4, { x_m: 10, y_m: 1, current_edge_id: 'E' });
  assert.ok(offRoute.some(item => item.type === 'position_anomaly'));
  assert.equal(offRoute.some(item => item.type === 'rack_proximity'), false);
  assert.match(offRoute.find(item => item.type === 'position_anomaly').details.reasons.join(' '), /lệch/);
  const outside = evaluate(6, { x_m: 25, y_m: 5 }).find(item => item.type === 'position_anomaly');
  assert.match(outside
    .details.reasons.join(' '), /ngoài/);
  const stale = service.evaluate({ snapshot: snapshot(6, [row('A', 6, { x_m: 25, y_m: 5,
    current_edge_id: 'E', edge_progress: 0, connection: { status: 'stale', age_s: 7 } })]),
    map: positionMap, agvs: vehicles });
  assert.equal(stale.find(item => item.type === 'position_anomaly')?.id, outside.id,
    'a stale invalid position remains unverified until a valid new sample arrives');
  assert.equal(evaluate(8, { x_m: 0, y_m: 5 }).some(item => item.type === 'position_anomaly'), false);
  assert.match(evaluate(10, { map_version: 999 }).find(item => item.type === 'position_anomaly')
    .details.reasons.join(' '), /phiên bản/i);
  assert.match(evaluate(12, { current_edge_id: 'missing' }).find(item => item.type === 'position_anomaly')
    .details.reasons.join(' '), /cạnh đường/i);
});
