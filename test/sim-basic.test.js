const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const XLSX = require('xlsx');
const warehouseStore = require('../src/server/warehouse-store');
const { createSandbox } = require('../src/server/scenario-sandbox');

const map = warehouseStore.loadCurrentMap();
const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs, { defval: '', raw: true });

test('kịch bản cơ bản: xe nhường nhau, cảnh báo lỗi động cơ và mất liên lạc, chờ xác nhận sửa, xong đủ 5 việc', () => {
  let now = 0;
  const sandbox = createSandbox({ map, agvs, owner: 'test', now: () => now });
  sandbox.control('start');
  const seen = new Set(), near = [];
  let state;
  for (let t = 0; t <= 2000; t += 2) {
    now = t * 1000;
    if (t === 100) state = sandbox.resolveMotorFault('test', '');
    state = sandbox.current();
    for (const alert of state.alerts) seen.add(alert.type);
    for (const [i, a] of state.agvs.entries()) for (const b of state.agvs.slice(i + 1))
      if ((a.speed_mps || b.speed_mps) && Math.hypot(a.x_m - b.x_m, a.y_m - b.y_m) < 2) near.push(`${a.agv_id}/${b.agv_id}@${t}`);
    if (state.feed.mode === 'finished') break;
  }
  assert.deepEqual(near, []);
  assert.ok(seen.has('motor_fault') && seen.has('task_link_loss'));
  assert.equal(new Set(state.sim_tasks.map(task => task.agv_id)).size, 5);
  assert.ok(state.sim_tasks.every(task => task.status === 'completed'));
  assert.throws(() => sandbox.resolveMotorFault('test', ''), { status: 409 });
});

test('chưa xác nhận sửa thì AGV-04 đứng yên đến hết phiên', () => {
  let now = 0;
  const sandbox = createSandbox({ map, agvs, owner: 'test', now: () => now });
  sandbox.control('start');
  now = 700000;
  const state = sandbox.current();
  assert.equal(state.agvs.find(row => row.agv_id === 'AGV-04').operating_state, 'fault');
  assert.equal(state.motor_fault.resolved_s, null);
});