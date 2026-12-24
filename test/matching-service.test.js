const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const warehouse = require('../src/server/warehouse-store');
const taskStore = require('../src/server/task-store');
const matching = require('../src/server/matching-service');
const agvState = require('../src/server/agv-state');

const map = warehouse.loadCurrentMap();
const book = XLSX.readFile('data/agv/agvs.xlsx');
const agvs = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]]).slice(0, 3);
const now = Date.parse('2026-11-29T10:00:00+07:00');
const input = (id, start, destination, deadline, extra = {}) => ({
  task_id: id, start_point: start, destination,
  deadline_at: deadline, requested_at: '2026-11-29T09:50:00+07:00',
  weight_kg: 100, ...extra
});
const makeTasks = rows => {
  const result = taskStore.importRows(rows, map, now);
  assert.deepEqual(result.errors, []);
  return result.tasks;
};
const states = (selected = agvs, battery = 100) => selected.map(agv => ({
  agv_id: agv.agv_id, status: 'idle', current_node_id: agv.initial_node_id, battery_pct: battery
}));

test('matches distinct idle AGVs to distinct feasible tasks', () => {
  const tasks = makeTasks([
    input('T-1', 'A-01', 'D1-01', '2026-11-29T11:00:00+07:00'),
    input('T-2', 'B-04', 'D2-01', '2026-11-29T11:30:00+07:00')
  ]);
  const result = matching.preview({ tasks, agvs, map, states: states(), now });
  assert.equal(result.ok, true);
  assert.equal(result.pairs.length, 2);
  assert.equal(new Set(result.pairs.map(pair => pair.agv_id)).size, 2);
  assert.equal(new Set(result.pairs.map(pair => pair.task_id)).size, 2);
  assert.ok(result.pairs.every(pair => pair.empty_distance_m >= 0 && pair.remaining_battery_pct >= 20));
});

test('an urgent task keeps its place ahead of a normal task when only one AGV is idle', () => {
  const tasks = makeTasks([
    input('NORMAL', 'A-01', 'D1-01', '2026-11-30T12:00:00+07:00'),
    input('URGENT', 'B-04', 'D2-01', '2026-11-29T09:00:00+07:00')
  ]);
  const result = matching.preview({ tasks, agvs, map, states: [states()[0]], now });
  assert.equal(result.ok, true);
  assert.deepEqual(result.pairs.map(pair => pair.task_id), ['URGENT']);
  assert.deepEqual(result.waiting.map(task => task.task_id), ['NORMAL']);
});

test('does not interrupt busy or assigned AGVs, and excludes held tasks', () => {
  const tasks = makeTasks([
    input('HELD', 'A-01', 'D1-01', '2026-11-29T09:00:00+07:00', { hold_status: 'blocked' }),
    input('WAITING', 'B-04', 'D2-01', '2026-11-29T11:00:00+07:00')
  ]);
  tasks.push({ ...tasks[1], task_id: 'RUNNING', assigned_agv: agvs[0].agv_id, status: 'Đang chạy' });
  const result = matching.preview({ tasks, agvs, map,
    states: [states()[0], { ...states()[1], status: 'busy' }, { ...states()[2], battery_pct: 20 }], now });
  assert.equal(result.ok, true);
  assert.equal(result.held_count, 1);
  assert.deepEqual(result.locked_agvs, [agvs[0].agv_id]);
  assert.equal(result.pairs.length, 0);
  assert.deepEqual(result.waiting.map(task => task.task_id), ['WAITING']);
});

test('rejects an AGV-task pair that exceeds capacity', () => {
  const tasks = makeTasks([input('HEAVY', 'A-01', 'D1-01', '2026-11-29T11:00:00+07:00', { weight_kg: 350 })]);
  const result = matching.preview({ tasks, agvs: [agvs[2]], map, states: states([agvs[2]]), now });
  assert.equal(result.ok, true);
  assert.equal(result.pairs.length, 0);
  assert.match(result.waiting[0].reason, /Vượt tải trọng/);
});

test('idle telemetry on an edge uses its remaining directed distance and a held task blocks reassignment', () => {
  const tasks = makeTasks([input('EDGE-JOB', 'A-01', 'D1-01', '2026-11-29T11:00:00+07:00')]);
  const agv = agvs[0];
  const edge = map.edges.find(item => item.to === 'A-01' && item.enabled !== false &&
    Number(item.width_m) >= Number(agv.width_m) + 2 * Number(agv.safe_distance_m));
  assert.ok(edge);
  const result = matching.preview({ tasks, agvs: [agv], map, states: [{
    agv_id: agv.agv_id, status: 'idle', task_id: null, current_edge_id: edge.id,
    edge_progress: 0.5, battery_pct: 100
  }], now });
  assert.equal(result.ok, true);
  assert.equal(result.pairs.length, 1);
  assert.equal(result.pairs[0].from_edge_id, edge.id);
  const blocked = matching.preview({ tasks, agvs: [agv], map, states: [{
    agv_id: agv.agv_id, status: 'idle', task_id: 'OLDER', current_node_id: agv.initial_node_id,
    battery_pct: 100
  }], now });
  assert.equal(blocked.ok, false);
  assert.match(blocked.errors[0], /còn giữ nhiệm vụ/);
});

test('working, charging, fault, maintenance and paused telemetry cannot receive new work', () => {
  const task = makeTasks([input('NEW', 'A-01', 'D1-01', '2026-11-29T11:00:00+07:00')]);
  for (const operating_state of ['working', 'charging', 'fault', 'maintenance', 'paused']) {
    const state = agvState.fromTelemetry({ agv_id: agvs[0].agv_id, operating_state,
      current_node_id: agvs[0].initial_node_id, battery_soc_pct: 100 });
    const result = matching.preview({ tasks: task, agvs: [agvs[0]], map, states: [state], now });
    assert.equal(result.ok, true);
    assert.equal(result.pairs.length, 0);
  }
});
