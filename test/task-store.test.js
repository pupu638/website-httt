const test = require('node:test');
const assert = require('node:assert/strict');
const tasks = require('../src/server/task-store');
const warehouse = require('../src/server/warehouse-store');

const map = warehouse.loadCurrentMap();
const now = Date.parse('2026-11-25T13:30:00+07:00');
const row = (taskId, deadline, extra = {}) => ({
  task_id: taskId, start_point: 'Kệ A box 1', destination: 'D1-01',
  deadline_at: deadline, requested_at: '2026-11-25T13:20:00+07:00', weight_kg: 100, ...extra
});

test('import maps shelf position to D3 and leaves dispatch fields empty', () => {
  const result = tasks.importRows([row('T-1', '25/11/2026 15:00')], map, now);
  assert.deepEqual(result.errors, []);
  const task = result.tasks[0];
  assert.equal(task.start_point, 'A-01');
  assert.equal(task.start_node_id, 'A-01');
  assert.equal(task.start_x_m, 14.734);
  assert.equal(task.start_y_m, 69.445);
  assert.equal(task.weight_kg, 100);
  assert.equal(task.loading_seconds, 10);
  assert.equal(task.unloading_seconds, 5);
  assert.equal(task.handling_minutes, 0.25);
  assert.equal(task.priority.level, 'Bình thường');
  for (const field of ['status', 'progress_percent', 'assigned_agv', 'distance_m']) assert.equal(task[field], null);
});

test('priority tiers follow deadline, impact, waiting time and held flag', () => {
  const rows = [
    row('NORMAL', '2026-11-25T15:00:00+07:00'),
    row('HIGH', '2026-11-25T13:50:00+07:00'),
    row('URGENT', '2026-11-25T13:25:00+07:00'),
    row('HELD', '2026-11-25T13:25:00+07:00', { hold_status: 'Bị hoãn - chưa được nhận' }),
    row('IMPACT', '2026-11-25T15:00:00+07:00', { business_impact: 'critical' }),
    row('WAITED', '2026-11-25T15:00:00+07:00', { requested_at: '2026-11-25T12:00:00+07:00' })
  ];
  const result = tasks.importRows(rows, map, now);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.tasks.map(task => task.priority.level), [
    'Bình thường', 'Cao', 'Khẩn cấp', 'Bị hoãn - chưa được nhận', 'Khẩn cấp', 'Cao'
  ]);
  assert.equal(tasks.priority(result.tasks[0], now + 75 * 60000).level, 'Cao');
});

test('invalid dates, unmapped boxes and mismatched coordinates reject the import', () => {
  const result = tasks.importRows([
    row('T-1', '25/11/2026 15:00', { start_x_m: 999 }),
    row('T-1', '31/02/2026 14:00', { start_point: 'Kệ A box 9', weight_kg: '' })
  ], map, now);
  assert.ok(result.errors.some(error => error.includes('start_x_m')));
  assert.ok(result.errors.some(error => error.includes('trùng')));
  assert.ok(result.errors.some(error => error.includes('deadline_at')));
  assert.ok(result.errors.some(error => error.includes('start_point')));
  assert.ok(result.errors.some(error => error.includes('weight_kg')));
});

test('every rack bay and dock handoff resolves to a distinct D3 node', () => {
  for (const rack of map.racks) {
    const letter = rack.id.slice(-1);
    const locations = Array.from({ length: rack.bays }, (_, index) =>
      tasks.location(map, `${letter}-${String(index + 1).padStart(2, '0')}`));
    assert.ok(locations.every(Boolean));
    assert.equal(new Set(locations.map(location => location.node_id)).size, rack.bays);
  }
  for (const id of ['D1-01', 'D1-02', 'D1-03', 'D2-01', 'D2-02', 'D2-03']) {
    assert.equal(tasks.location(map, id).node_id, id);
  }
  assert.equal(tasks.location(map, 'DOCK-1').node_id, 'D1-02');
  assert.equal(tasks.location(map, 'DOCK-2').node_id, 'D2-02');
});
