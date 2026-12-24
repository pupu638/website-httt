const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const map = require('../data/warehouse/maps/warehouse-01.json');
const taskStore = require('../src/server/task-store');
const matching = require('../src/server/matching-service');
const simulationStore = require('../src/server/simulation-store');
const dynamic = require('../src/server/dynamic-simulation');

const workbook = XLSX.readFile('data/agv/agvs.xlsx');
const agvs = XLSX.utils.sheet_to_json(workbook.Sheets.AGVs, { defval: '', raw: true });
const base = simulationStore.loadDataset(map, agvs);
const now = Date.parse('2026-12-02T09:00:00+07:00');

test('dispatch unloads for 5 seconds, completes the task, then returns the AGV to its own bay', () => {
  const imported = taskStore.importRows([{
    task_id: 'NEW-1', start_point: 'D-03', destination: 'D2-02', weight_kg: 95,
    requested_at: '2026-12-02T08:59:00+07:00', deadline_at: '2026-12-02T12:00:00+07:00'
  }], map, now);
  assert.deepEqual(imported.errors, []);
  const sample = base.telemetry.find(row => row.agv_id === 'AGV-05' && row.elapsed_s === 0);
  const proposal = matching.preview({ tasks: imported.tasks, agvs, map,
    states: [{ agv_id: 'AGV-05', status: 'idle', current_node_id: sample.current_node_id,
      battery_pct: sample.battery_soc_pct }], now });
  assert.equal(proposal.pairs.length, 1);
  const record = dynamic.buildRecord({ pair: proposal.pairs[0], task: imported.tasks[0],
    agv: agvs.find(agv => agv.agv_id === 'AGV-05'), sample, map, elapsedS: 0, runId: base.manifest.run_id });
  assert.equal(record.completed_elapsed_s, record.delivery_at_s + 5);
  assert.ok(record.finish_elapsed_s > record.completed_elapsed_s);
  assert.equal(record.legs[2].phase, 'to_charger');
  assert.ok(record.legs[2].steps.some(step => step.to_node_id === 'N-DOCK-EXIT-STATION'));
  assert.equal(dynamic.pose(record, record.loading_at_s + 5, map).task_phase, 'loading');
  assert.equal(dynamic.pose(record, record.delivery_at_s + 2, map).task_phase, 'unloading');
  const returning = dynamic.pose(record, record.completed_elapsed_s + 2, map);
  assert.equal(returning.operating_state, 'working');
  assert.equal(returning.task_phase, 'to_charger');
  assert.equal(returning.task_id, null);
  const done = dynamic.pose(record, record.finish_elapsed_s + 2, map);
  assert.equal(done.operating_state, 'idle');
  assert.equal(done.current_node_id, 'P5');
  const data = dynamic.apply(base, map, { revision: 1, records: [record] });
  assert.equal(data.manifest.telemetry_rows, data.telemetry.length);
  assert.equal(data.manifest.duration_s % 2, 0);
  assert.ok(data.telemetry.some(row => row.agv_id === 'AGV-05' && row.current_edge_id && row.task_id === 'NEW-1'));
  assert.ok(data.events.some(event => event.task_id === 'NEW-1' && event.event_type === 'task_completed'));
  assert.ok(data.events.some(event => event.task_id === 'NEW-1' && event.event_type === 'arrived_charger'));
  const faultAt = record.loading_at_s + 12;
  const faulted = { ...record, cancelled_elapsed_s: faultAt, faulted: true, fault_picked_up: true };
  const stopped = dynamic.pose(faulted, faultAt + 4, map);
  assert.equal(stopped.operating_state, 'fault');
  assert.equal(stopped.load_state, 'loaded');
  assert.equal(stopped.fault_code, 'TASK_FAULT');
  const repaired = dynamic.pose({ ...faulted, fault_cleared_elapsed_s: faultAt + 6 }, faultAt + 8, map);
  assert.equal(repaired.operating_state, 'idle');
  assert.equal(repaired.load_state, 'empty');
  const assigned = { ...imported.tasks[0], assigned_agv: 'AGV-05' };
  assert.equal(dynamic.projectTasks([assigned], record.completed_elapsed_s, { records: [record] })[0].status, 'Hoàn thành');
});

test('AGVs delivering to the same handoff point park in separate bays', () => {
  const selected = [agvs[0], agvs[4]];
  const imported = taskStore.importRows(['RETURN-1', 'RETURN-5'].map((task_id, index) => ({
    task_id, start_point: index ? 'D-06' : 'C-02', destination: 'D1-02', weight_kg: 80,
    requested_at: '2026-12-02T08:59:00+07:00', deadline_at: '2026-12-02T12:00:00+07:00'
  })), map, now);
  assert.deepEqual(imported.errors, []);
  const samples = selected.map(agv => base.telemetry.find(row => row.agv_id === agv.agv_id && row.elapsed_s === 0));
  const proposal = matching.preview({ tasks: imported.tasks, agvs: selected, map, now,
    states: samples.map(row => ({ agv_id: row.agv_id, status: 'idle',
      current_node_id: row.current_node_id, battery_pct: row.battery_soc_pct })) });
  assert.equal(proposal.pairs.length, 2);
  const byTask = new Map(imported.tasks.map(task => [task.task_id, task]));
  const byAgv = new Map(selected.map(agv => [agv.agv_id, agv]));
  const bySample = new Map(samples.map(row => [row.agv_id, row]));
  const parked = proposal.pairs.map(pair => {
    const record = dynamic.buildRecord({ pair, task: byTask.get(pair.task_id), agv: byAgv.get(pair.agv_id),
      sample: bySample.get(pair.agv_id), map, elapsedS: 0, runId: base.manifest.run_id });
    return dynamic.pose(record, record.finish_elapsed_s + 2, map).current_node_id;
  });
  assert.deepEqual(new Set(parked), new Set(['P1', 'P5']));
});

test('import updates waiting tasks and preserves assigned tasks absent or present in the file', () => {
  const existing = [
    { task_id: 'RUNNING', assigned_agv: 'AGV-01', status: 'Đang thực hiện', weight_kg: 100 },
    { task_id: 'WAITING', assigned_agv: null, status: null, weight_kg: 100,
      requested_at: '2026-12-02T08:00:00+07:00', deadline_at: '2026-12-02T12:00:00+07:00', business_impact: 'normal' }
  ];
  const imported = [
    { task_id: 'RUNNING', weight_kg: 200 }, { task_id: 'WAITING', weight_kg: 150,
      requested_at: '2026-12-02T09:00:00+07:00', deadline_at: '2026-12-02T12:00:00+07:00', business_impact: 'normal' },
    { task_id: 'NEW', weight_kg: 80 }
  ];
  const result = taskStore.mergeImported(existing, imported);
  assert.deepEqual([result.created, result.updated, result.preserved], [1, 1, 1]);
  assert.equal(result.tasks[0].weight_kg, 100);
  assert.equal(result.tasks[1].weight_kg, 150);
  assert.equal(result.tasks[1].requested_at, '2026-12-02T08:00:00+07:00');
  assert.equal(result.tasks[2].task_id, 'NEW');
});
