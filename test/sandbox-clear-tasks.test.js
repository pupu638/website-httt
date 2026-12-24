const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const XLSX = require('xlsx');
const warehouseStore = require('../src/server/warehouse-store');
const { createSandbox } = require('../src/server/scenario-sandbox');

const map = warehouseStore.loadCurrentMap();
const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs, { defval: '', raw: true });

test('xóa danh sách nhiệm vụ của phiên rồi khôi phục được', () => {
  for (const type of ['basic', 'shelf_collision', 'battery_depleted', 'cargo_dropped']) {
    let clock = 0;
    const sandbox = createSandbox({ map, agvs, owner: 'one', now: () => clock });
    const count = sandbox.select(type).sim_tasks.length;
    sandbox.control('start');
    clock += 100000;

    const cleared = sandbox.control('clear_tasks');
    assert.equal(cleared.tasks_cleared, true);
    assert.deepEqual([cleared.sim_tasks, cleared.routes, cleared.events, cleared.alerts], [[], [], [], []]);
    assert.equal(cleared.feed.sample_elapsed_s, 0);
    assert.ok(cleared.agvs.every(row => row.operating_state === 'idle' && !row.task_id));
    assert.throws(() => sandbox.control('start'), { status: 409 });
    clock += 100000;
    assert.equal(sandbox.current().feed.sample_elapsed_s, 0);

    const restored = sandbox.control('reset');
    assert.ok(!restored.tasks_cleared);
    assert.equal(restored.sim_tasks.length, count, type);
    sandbox.control('clear_tasks');
    assert.equal(sandbox.select(type).sim_tasks.length, count, type);
  }
});

test('đang có sự cố thì không được xóa nhiệm vụ', () => {
  let clock = 0;
  const sandbox = createSandbox({ map, agvs, owner: 'one', now: () => clock });
  sandbox.select('shelf_collision');
  sandbox.control('start');
  clock += 300000;
  sandbox.current();
  sandbox.setStage('pending_confirmation');
  assert.throws(() => sandbox.control('clear_tasks'), { status: 409 });
  assert.ok(sandbox.current().sim_tasks.length);
});
