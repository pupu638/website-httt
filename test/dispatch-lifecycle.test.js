const test = require('node:test');
const assert = require('node:assert/strict');
const { createDispatcher } = require('../src/server/dispatch-service');
const { projectTasks } = require('../src/server/dynamic-simulation');
const { acknowledgeDispatches } = require('../src/server/simulation-runtime');

test('completed dispatch is saved once, logged with task and AGV, and stays complete after clock reset', () => {
  const task = { task_id: 'T-1', assigned_agv: 'AGV-01', dispatch_id: 'D-1',
    status: 'Đã phân công', progress_percent: 0, assigned_at: '2026-12-10T01:00:00Z', distance_m: 80 };
  const record = { task_id: 'T-1', agv_id: 'AGV-01', dispatch_id: 'D-1', run_id: 'RUN',
    map_id: 'MAP', map_version: 1, completed_elapsed_s: 10, round_no: 1,
    pickup_node_id: 'A', destination_node_id: 'B' };
  let stored = [task], elapsed = 12, saves = 0;
  const entries = [];
  const dispatcher = createDispatcher({
    taskStore: { withLock: action => action(), loadTasks: () => structuredClone(stored),
      saveTasks: tasks => { stored = structuredClone(tasks); saves++; } },
    warehouseStore: { loadCurrentMap: () => ({ map_id: 'MAP', version: 1 }) },
    simulationRuntime: { current: () => ({ run_id: 'RUN', sample_elapsed_s: elapsed }) },
    dynamic: { load: () => ({ records: [record] }) }, loadAgvs: () => [],
    audit: entry => entries.push(entry), now: () => new Date('2026-12-10T01:01:00Z')
  });
  assert.equal(dispatcher.completeDueTasks(), 1);
  assert.equal(dispatcher.completeDueTasks(), 0);
  assert.equal(saves, 1);
  assert.equal(stored[0].status, 'Hoàn thành');
  assert.equal(stored[0].progress_percent, 100);
  assert.equal(stored[0].started_shift, 'morning');
  assert.equal(stored[0].completed_shift, 'morning');
  assert.deepEqual(entries.map(e => [e.category, e.action, e.task_id, e.agv_id]),
    [['task', 'complete', 'T-1', 'AGV-01']]);
  elapsed = 0;
  assert.equal(projectTasks(stored, elapsed, { records: [record] })[0].status, 'Hoàn thành');
});

test('manual pause stops automatic dispatch while keeping auto mode enabled', () => {
  const dispatcher = createDispatcher({ audit: () => {} });
  dispatcher.setAuto(true);
  dispatcher.onSimulationControl('pause');
  assert.equal(dispatcher.auto, true);
  assert.equal(dispatcher.autoTick(), null);
});

test('simulated AGV rejects a command when busy or disconnected', () => {
  const records = [{ task_id: 'T-1', agv_id: 'AGV-01', run_id: 'R', started_elapsed_s: 0 }];
  const snapshot = { run_id: 'R', sample_elapsed_s: 0,
    agvs: [{ agv_id: 'AGV-01', operating_state: 'working', task_id: 'OTHER', link_status: 'ok' }] };
  assert.equal(acknowledgeDispatches(records, snapshot)[0].accepted, false);
  snapshot.agvs[0] = { agv_id: 'AGV-01', operating_state: 'idle', task_id: null, link_status: 'lost' };
  assert.equal(acknowledgeDispatches(records, snapshot)[0].accepted, false);
});

test('cancel is rejected after loading starts, without changing task or dispatch', () => {
  const task = { task_id: 'T-1', assigned_agv: 'AGV-01', dispatch_id: 'D-1', status: 'Đang thực hiện' };
  const record = { task_id: 'T-1', agv_id: 'AGV-01', dispatch_id: 'D-1', loading_at_s: 10 };
  let saved = false;
  const dispatcher = createDispatcher({ taskStore: { withLock: action => action(), loadTasks: () => [task],
    saveTasks: () => { saved = true; } }, warehouseStore: { loadCurrentMap: () => ({}) },
    loadAgvs: () => [], simulationRuntime: { current: () => ({ sample_elapsed_s: 12 }) },
    feeder: { sync() {} }, dynamic: { load: () => ({ revision: 1, records: [record] }) },
    hub: { matchingStates: () => [{ agv_id: 'AGV-01', connection: 'online', task_id: 'T-1' }] } });
  assert.throws(() => dispatcher.cancelTask('T-1'), /đã tới bước bốc hàng/);
  assert.equal(saved, false);
  assert.equal(task.status, 'Đang thực hiện');
});
