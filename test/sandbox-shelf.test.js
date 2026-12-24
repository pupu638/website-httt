const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
const warehouseStore = require('../src/server/warehouse-store');
const { createSandbox } = require('../src/server/scenario-sandbox');
const { createSimulationHistory } = require('../src/server/simulation-history');
const FAULT_S = JSON.parse(fs.readFileSync(path.resolve(__dirname,
  '../data/agv/fault-scenarios/shelf_collision-runtime/manifest.json'), 'utf8')).fault_at_s;

const map = warehouseStore.loadCurrentMap();
const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs);

function setup(options = {}) {
  let time = 0;
  const sandbox = createSandbox({ map, agvs, owner: 'test', now: () => time, ...options });
  sandbox.select('shelf_collision');
  sandbox.control('start');
  return { sandbox, advance(seconds) {
    let snapshot;
    for (let left = seconds; left > 0; left -= 2) { time += Math.min(2, left) * 1000; snapshot = sandbox.current(); }
    return snapshot || sandbox.current();
  } };
}
const statuses = snapshot => Object.fromEntries(snapshot.sim_tasks.map(task => [task.task_id.slice(-3), task.status]));
const positions = snapshot => snapshot.agvs.map(row => [row.agv_id, row.x_m, row.y_m, row.task_id, row.operating_state]);

test('xe không chạy đè lên nhau trong suốt phiên 10 nhiệm vụ', () => {
  const { sandbox, advance } = setup();
  advance(FAULT_S + 10);
  sandbox.setStage('pending_confirmation');
  advance(200);
  sandbox.setStage('closed', true);
  let snapshot;
  for (let i = 0; i < 600; i++) {
    snapshot = advance(2);
    const rows = snapshot.agvs;
    for (let a = 0; a < rows.length; a++) for (let b = a + 1; b < rows.length; b++) {
      if (!(rows[a].speed_mps > 0 || rows[b].speed_mps > 0)) continue;
      const gap = Math.hypot(rows[a].x_m - rows[b].x_m, rows[a].y_m - rows[b].y_m);
      assert.ok(gap > 1.2, `${rows[a].agv_id}/${rows[b].agv_id} cách ${gap} m ở giây ${snapshot.feed.sample_elapsed_s}`);
    }
  }
  assert.equal(snapshot.feed.mode, 'finished');
});

test('thao tác xử lý sự cố không làm đổi diễn biến đã phát trước đó', () => {
  const plain = setup(), handled = setup();
  plain.advance(FAULT_S + 100);
  handled.advance(FAULT_S + 100);
  const before = handled.sandbox.current();
  handled.sandbox.setStage('pending_confirmation', false, null, { assessment: 'damaged' });
  const after = handled.sandbox.current();
  assert.deepEqual(positions(after), positions(before));
  assert.deepEqual(statuses(after), statuses(plain.sandbox.current()));
});

test('hàng hư hỏng: chỉ SIM-TASK-102 bị giữ, việc khác vẫn chạy; có hàng thay thì hoàn thành', () => {
  const { sandbox, advance } = setup();
  advance(FAULT_S + 10);
  sandbox.setStage('pending_confirmation', false, null, { assessment: 'damaged' });
  const held = advance(1300);
  assert.equal(statuses(held)['102'], 'held');
  for (const id of ['101', '103', '104', '105', '107', '109', '110']) assert.equal(statuses(held)[id], 'completed', id);
  sandbox.replacementReady();
  assert.equal(statuses(advance(900))['102'], 'completed');
});

test('dời xe sau khi phiên đã chạy hết: đường tự mở, việc đang chờ mở đường được chạy tiếp và hoàn thành', () => {
  const { sandbox, advance } = setup();
  const stuck = advance(1400);
  assert.equal(stuck.feed.mode, 'finished');
  assert.deepEqual([statuses(stuck)['106'], statuses(stuck)['108']], ['waiting_road', 'waiting_road']);
  const reported = sandbox.setStage('pending_confirmation');
  assert.equal(reported.feed.mode, 'running');
  assert.deepEqual(reported.traffic.blocked_edges, ['E-015'], 'xe chưa được dời thì đường vẫn phong tỏa');
  const end = advance(1200);
  assert.deepEqual(end.traffic.blocked_edges, []);
  assert.equal(end.feed.mode, 'finished');
  assert.ok(Object.values(statuses(end)).every(status => status === 'completed'), JSON.stringify(statuses(end)));
});

test('khởi động lại sau khi mở khóa: phân công, hàng đợi và vị trí giữ nguyên, không ghi trùng lịch sử', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-shelf-restore-'));
  try {
    const history = createSimulationHistory({ file: path.join(dir, 'simulation-history.jsonl') });
    const { sandbox, advance } = setup({ history });
    advance(FAULT_S + 10);
    sandbox.setStage('pending_confirmation');
    advance(200);
    sandbox.setStage('confirmed', true, null, { reopened: true });
    advance(200);
    sandbox.setStage('closed', true);
    advance(60);
    sandbox.control('pause');
    const before = sandbox.current();
    const matched = () => history.query({ category: 'matching', pageSize: 5000 }).total;
    const count = matched();
    const restored = createSandbox({ map, agvs, owner: 'test', id: sandbox.id, history });
    const after = restored.restore({ status: 'closed', zoneConfirmed: true, incident_id: 'INC-S', agv_id: 'AGV-02',
      cargoStatus: { reopened: true } });
    assert.equal(after.feed.sample_elapsed_s, before.feed.sample_elapsed_s);
    assert.deepEqual(after.sim_tasks, before.sim_tasks);
    assert.deepEqual(positions(after), positions(before));
    assert.equal(matched(), count);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
