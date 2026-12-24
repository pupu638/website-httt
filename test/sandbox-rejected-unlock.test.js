const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const XLSX = require('xlsx');
const warehouseStore = require('../src/server/warehouse-store');
const { createSandbox } = require('../src/server/scenario-sandbox');

const map = warehouseStore.loadCurrentMap();
const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs, { defval: '', raw: true });

test('báo cáo bị từ chối không khóa phiên; hồ sơ đang xử lý vẫn khóa', () => {
  for (const type of ['shelf_collision', 'battery_depleted', 'cargo_dropped']) {
    let clock = 0;
    const open = () => {
      const sandbox = createSandbox({ map, agvs, owner: 'one', now: () => clock });
      sandbox.select(type);
      sandbox.control('start');
      clock += 300000;
      sandbox.current();
      sandbox.setStage('pending_confirmation');
      assert.throws(() => sandbox.select('basic'), { status: 409 }, type);
      assert.throws(() => sandbox.control('reset'), { status: 409 }, type);
      sandbox.setStage('rejected');
      return sandbox;
    };
    assert.equal(open().select('basic').scenario, 'basic', type);
    assert.equal(open().control('clear_tasks').tasks_cleared, true, type);
    const reset = open().control('reset');
    assert.equal(reset.incident_stage, null, type);
    assert.equal(reset.feed.sample_elapsed_s, 0, type);
    assert.deepEqual(reset.traffic.blocked_edges, [], type);
    // Phát lại từ đầu sau khi phiên chạy hết cũng được.
    const sandbox = open();
    sandbox.control('start');
    clock += 3000000;
    assert.equal(sandbox.current().feed.mode, 'finished', type);
    const replayed = sandbox.control('start');
    assert.equal(replayed.feed.mode, 'running', type);
    assert.equal(replayed.incident_stage, null, type);
  }
});
