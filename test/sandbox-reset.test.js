const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const XLSX = require('xlsx');
const { createSandbox } = require('../src/server/scenario-sandbox');
const map = require('../src/server/warehouse-store').loadCurrentMap();
const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs);
const poses = snapshot => snapshot.agvs.map(row => [row.agv_id, row.x_m, row.y_m, row.heading_deg,
  row.operating_state, row.task_id, row.fault_code]);

for (const type of ['basic', 'shelf_collision', 'battery_depleted', 'cargo_dropped']) {
  test(`${type}: đặt lại khôi phục cả 5 xe và giữ vị trí khi chưa chạy`, () => {
    let now = 0;
    const sandbox = createSandbox({ map, agvs, owner: 'reset-test', now: () => now });
    const initial = sandbox.select(type);
    sandbox.control('start'); now = 100000; sandbox.current();
    const reset = sandbox.control('reset');
    assert.equal(reset.feed.mode, 'paused');
    assert.equal(reset.feed.sample_elapsed_s, 0);
    assert.equal(reset.history_run_id, null);
    assert.deepEqual(poses(reset), poses(initial));
    assert.equal(reset.agvs.length, 5);
    now += 100000;
    assert.deepEqual(poses(sandbox.current()), poses(initial));
    const replay = sandbox.control('start');
    assert.equal(replay.feed.sample_elapsed_s, 0);
    assert.deepEqual(poses(replay), poses(initial));
  });
}

test('va kệ: đặt lại sau xử lý và hết phiên xóa tuyến cũ, đưa AGV-05 về P5 rồi chạy lại từ đầu', () => {
  let now = 0;
  const sandbox = createSandbox({ map, agvs, owner: 'reset-test', now: () => now });
  const initial = sandbox.select('shelf_collision');
  sandbox.control('start'); now = 280000; sandbox.current(); sandbox.setStage('pending_confirmation');
  now = 400000; sandbox.current(); sandbox.setStage('confirmed', true, null, { reopened: true });
  sandbox.setStage('closed', true); now = 3000000;
  const finished = sandbox.current(); assert.equal(finished.feed.mode, 'finished');
  const reset = sandbox.control('reset');
  assert.deepEqual(poses(reset), poses(initial));
  assert.equal(reset.shelf_recovery, null);
  assert.equal(reset.traffic.reassignment, null);
  assert.deepEqual(reset.traffic.blocked_edges, []);
  assert.equal(reset.incident_stage, null);
  assert.equal(reset.feed.sample_elapsed_s, 0);
  const fifth = reset.agvs.find(row => row.agv_id === 'AGV-05'), station = map.nodes.find(node => node.id === 'P5');
  // A route may already be assigned at t=0; verify the physical station position.
  assert.ok(Math.hypot(fifth.x_m - station.x_m, fifth.y_m - station.y_m) < .001);
  assert.ok(reset.trail.every(point => point.t === 0));
  const replay = sandbox.control('start');
  assert.notEqual(replay.history_run_id, finished.history_run_id);
  now += 100000;
  const next = sandbox.current(); assert.equal(next.feed.sample_elapsed_s, 100);
  assert.ok(next.sim_tasks.every(task => task.status !== 'completed'));
});
