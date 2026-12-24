const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('xlsx');
const warehouseStore = require('../src/server/warehouse-store');
const taskStore = require('../src/server/task-store');
const { createPlanner } = require('../src/server/sim-planner');

const map = warehouseStore.loadCurrentMap();
const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs, { defval: '', raw: true });
const row = (task_id, start_point, destination) => ({ task_id, start_point, destination, weight_kg: '50', deadline_at: '01/01/2030 10:00' });

test('import và ghép của mô phỏng giữ riêng theo tài khoản, không ghi nhiệm vụ thật', () => {
  const saved = taskStore.saveTasks;
  taskStore.saveTasks = () => assert.fail('mô phỏng không được ghi nhiệm vụ thật');
  try {
    const planner = createPlanner();
    assert.throws(() => planner.match('one', map, agvs), { status: 409 });
    assert.throws(() => planner.load('one', { rows: [row('', 'A-01', 'D1-01')] }, map, agvs), { status: 400 });
    planner.load('one', { rows: ['A-01', 'D-03', 'E-05', 'D-03', 'A-01', 'E-05'].map((from, i) => row(`T-${i}`, from, 'D1-01')),
      file_name: 'thu.csv' }, map, agvs);
    const plan = planner.match('one', map, agvs);
    assert.equal(plan.result.pairs.length, 5);
    assert.equal(new Set(plan.result.pairs.map(pair => pair.agv_id)).size, 5);
    assert.equal(plan.result.waiting.length, 0);
    assert.equal(plan.result.assignments.length, 6);
    assert.equal(plan.result.queue.length, 1);
    assert.equal(planner.view('two', map, agvs).tasks.length, 0);
    assert.equal(planner.clear('one', map, agvs).tasks.length, 0);
  } finally { taskStore.saveTasks = saved; }
});
