const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('fault before pickup requeues; fault after pickup waits for cargo confirmation', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-dispatch-fault-'));
  const previous = Object.fromEntries(['AGV_TASKS_FILE', 'AGV_INCIDENT_FILE', 'AGV_DISPATCH_FILE'].map(key => [key, process.env[key]]));
  process.env.AGV_TASKS_FILE = path.join(dir, 'tasks.json');
  process.env.AGV_INCIDENT_FILE = path.join(dir, 'incidents.json');
  process.env.AGV_DISPATCH_FILE = path.join(dir, 'dispatches.json');
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } fs.rmSync(dir, { recursive: true, force: true }); });
  const taskStore = require('../src/server/task-store');
  const incidentStore = require('../src/server/incident-store');
  const dynamic = require('../src/server/dynamic-simulation');
  const matching = require('../src/server/matching-service');
  const { createService } = require('../src/server/dispatch-fault');
  const map = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../data/warehouse/maps/warehouse-01.json'), 'utf8'));
  let sampleS = 10;
  const runtime = { current: () => ({ run_id: 'run-1', sample_elapsed_s: sampleS }),
    replaceDispatches: dynamic.save, restoreDispatches: dynamic.save };
  const service = createService({ warehouseStore: { loadCurrentMap: () => map }, simulationRuntime: runtime,
    loadAgvs: () => [{ agv_id: 'AGV-01', enabled: true }], audit: () => {} });
  const task = (id, dispatchId) => ({ task_id: id, start_point: 'A-01', start_node_id: 'A-01',
    destination: 'DOCK-1', assigned_agv: 'AGV-01', dispatch_id: dispatchId,
    status: 'Đã phân công', priority: { level: 'Bình thường' }, hold_active: false });
  const record = (id, dispatchId) => ({ task_id: id, agv_id: 'AGV-01', dispatch_id: dispatchId,
    run_id: 'run-1', started_elapsed_s: 0, loading_at_s: 20, completed_elapsed_s: 100, weight_kg: 10 });
  taskStore.saveTasks([task('BEFORE', 'D-1')]);
  dynamic.save({ revision: 0, records: [record('BEFORE', 'D-1')] });
  const actor = { username: 'phuong', role: 'admin' };
  const early = service.report('BEFORE', actor, 'AGV mất khả năng di chuyển trước khi lấy hàng.');
  assert.equal(early.incident.cargo.picked_up, false);
  assert.equal(taskStore.loadTasks()[0].status, 'Chờ ghép');
  assert.equal(matching.eligibleTask(taskStore.loadTasks()[0]), true);
  assert.equal(dynamic.load().records[0].faulted, true);
  assert.equal(dynamic.load().records[0].cancelled_elapsed_s, 10);
  assert.throws(() => service.report('BEFORE', actor, 'Báo lại cùng sự cố.'), /không có lệnh AGV/);
  service.clearAgv(early.incident.id, actor);
  assert.equal(dynamic.load().records[0].fault_cleared_elapsed_s, 10);

  taskStore.saveTasks([...taskStore.loadTasks(), task('AFTER', 'D-2')]);
  dynamic.save({ revision: 2, records: [...dynamic.load().records, record('AFTER', 'D-2')] });
  sampleS = 30;
  const late = service.report('AFTER', actor, 'AGV dừng sau khi đã bắt đầu bốc hàng.');
  assert.equal(late.incident.cargo.picked_up, true);
  assert.equal(taskStore.loadTasks().find(item => item.task_id === 'AFTER').hold_active, true);
  assert.equal(matching.eligibleTask(taskStore.loadTasks().find(item => item.task_id === 'AFTER')), false);
  assert.throws(() => service.clearAgv(late.incident.id, actor), /thu hồi hàng/);
  assert.throws(() => service.recoverCargo(late.incident.id, actor, { condition: 'intact', location: 'NOT-A-NODE' }), /bản đồ D3/);
  const damaged = service.recoverCargo(late.incident.id, actor, { condition: 'damaged', location: 'A-01' });
  assert.equal(damaged.incident.status, 'cargo_hold');
  assert.equal(matching.eligibleTask(damaged.task), false);
  const recovered = service.recoverCargo(late.incident.id, actor, { condition: 'intact', location: 'A-01' });
  assert.equal(recovered.incident.status, 'requeued');
  assert.equal(matching.eligibleTask(recovered.task), true);
  assert.equal(recovered.task.incident_id, undefined);
  service.clearAgv(late.incident.id, actor);
  assert.equal(dynamic.load().records.find(item => item.dispatch_id === 'D-2').fault_cleared_elapsed_s, 30);
});

test('waiting reason names AGV conditions while keeping task eligible', () => {
  const matching = require('../src/server/matching-service');
  const map = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../data/warehouse/maps/warehouse-01.json'), 'utf8'));
  const result = matching.preview({ map, agvs: [{ agv_id: 'AGV-01', enabled: true }],
    tasks: [{ task_id: 'WAIT-1', status: 'Chờ ghép', priority: { level: 'Bình thường' } }],
    states: [{ agv_id: 'AGV-01', status: 'charging' }] });
  assert.equal(result.ok, true);
  assert.equal(result.waiting.length, 1);
  assert.match(result.waiting[0].reason, /đang sạc/);
});
