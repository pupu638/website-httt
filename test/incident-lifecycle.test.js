const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('sự cố kết thúc task nhất quán và AGV chỉ được mở sau kiểm tra, sửa chữa', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-lifecycle-'));
  const previous = { tasks: process.env.AGV_TASKS_FILE, incidents: process.env.AGV_INCIDENT_FILE,
    journal: process.env.AGV_INCIDENT_TX_FILE };
  process.env.AGV_TASKS_FILE = path.join(dir, 'tasks.json');
  process.env.AGV_INCIDENT_FILE = path.join(dir, 'incidents.json');
  process.env.AGV_INCIDENT_TX_FILE = path.join(dir, 'incident.transaction');
  const taskPath = require.resolve('../src/server/task-store');
  const incidentPath = require.resolve('../src/server/incident-store');
  const lifecyclePath = require.resolve('../src/server/incident-lifecycle');
  delete require.cache[taskPath]; delete require.cache[incidentPath]; delete require.cache[lifecyclePath];
  try {
    const tasks = require(taskPath), incidents = require(incidentPath), lifecycle = require(lifecyclePath);
    const reported = incidents.report({ reporter: 'worker', description: 'Va chạm kệ D, xe dừng chở hàng.',
      runId: 'TEST-SHELF', sample: { agv_id: 'AGV-02', task_id: 'SIM-TASK-102',
        x_m: 104.1, y_m: 42.1, current_edge_id: 'E-015', timestamp: new Date().toISOString() } });
    assert.throws(() => lifecycle.transition(reported.id, 'confirm', 'worker', 'member'), { status: 403 });
    const originalSave = incidents.save;
    incidents.save = () => { throw new Error('interrupted write'); };
    assert.throws(() => lifecycle.transition(reported.id, 'confirm', 'admin', 'admin'), /interrupted write/);
    incidents.save = originalSave;
    assert.equal(fs.existsSync(incidents.JOURNAL), true);
    assert.equal(lifecycle.recover(), true);
    assert.equal(fs.existsSync(incidents.JOURNAL), false);
    const task = tasks.loadTasks().find(item => item.task_id === 'SIM-TASK-102');
    assert.equal(task.status, 'Đã hủy');
    assert.equal(task.incident_id, reported.id);
    assert.match(task.cancel_reason, /Sự cố/);
    assert.throws(() => lifecycle.transition(reported.id, 'close', 'admin', 'admin', 'An toàn'), { status: 409 });
    lifecycle.transition(reported.id, 'inspect', 'worker', 'member', 'Đã kiểm tra hiện trường');
    lifecycle.transition(reported.id, 'start_repair', 'worker', 'member');
    lifecycle.transition(reported.id, 'finish_repair', 'worker', 'member', 'Đã sửa bánh xe và cảm biến');
    assert.throws(() => lifecycle.transition(reported.id, 'close', 'worker', 'member', 'Đã an toàn'), { status: 403 });
    const closed = lifecycle.transition(reported.id, 'close', 'admin', 'admin', 'Đã kiểm tra an toàn trước mở khóa');
    assert.equal(closed.status, 'closed');
    assert.equal(closed.history.length, 5);

    const shelf = incidents.report({ reporter: 'worker', runId: 'DELAYED-TOW', scope: 'simulation',
      cargoAssessment: 'intact', sample: { agv_id: 'AGV-02', task_id: 'SIM-TASK-102', fault_code: 'SHELF_COLLISION',
        payload_kg: 120, load_state: 'loaded', current_edge_id: 'E-015' } });
    lifecycle.shelfStep(shelf.id, 'clear_scene', 'admin', 'admin');
    const earlyClose = lifecycle.shelfStep(shelf.id, 'release', 'admin', 'admin');
    assert.equal(earlyClose.cargo.state, 'on_faulted_agv', 'mở khóa không được tự xác nhận đã thu hồi hàng');
    assert.equal(earlyClose.task.reassignment_allowed, false);
    const arrived = lifecycle.returnShelfCargo(shelf.id, { from: 'D-03' });
    assert.equal(arrived.cargo.state, 'recovered');
    assert.equal(arrived.task.reassignment_allowed, true);
    const count = arrived.history.length;
    assert.equal(lifecycle.returnShelfCargo(shelf.id).history.length, count, 'không ghi thu hồi hàng hai lần');

    for (const [condition, location, weight, reason, destination] of [
      ['damaged', 'D-03', 120, /hư hỏng/], ['intact', 'D-03', 119, /119\/120/], ['unknown', 'D-03', 120, /chưa xác nhận/i],
      ['intact', 'Vùng kiểm định', 120, /điểm lấy hàng hợp lệ/], ['missing', 'Không tìm thấy', 0, /thất lạc/],
      ['intact', 'D-03', 120, /chưa có tuyến/i, 'TEST-UNREACHABLE']
    ]) {
      const cargo = incidents.report({ reporter: 'worker', description: 'Hàng rơi trên E-015.', runId: `DROP-${condition}-${weight}-${location}`,
        scope: 'simulation', automatic: true, cargoDrop: { weight_kg: 120, edge_id: 'E-015' },
        sample: { agv_id: 'AGV-02', task_id: 'SIM-TASK-102', fault_code: 'CARGO_DROPPED', destination_node_id: destination } });
      lifecycle.transition(cargo.id, 'inspect', 'worker', 'member', 'Cơ cấu giữ hàng an toàn.', { restraint_result: 'safe' });
      lifecycle.updateReport(cargo.id, 'confirm_zone', 'admin', { note: 'Vùng đã cách ly.' });
      if (condition === 'damaged') {
        assert.throws(() => lifecycle.recordCargo(cargo.id, 'worker', {
          condition: 'missing', location, recovered_weight_kg: 120, floor_cleared: true }), { status: 400 });
        const partial = lifecycle.recordCargo(cargo.id, 'worker', {
          condition, location, recovered_weight_kg: 75, floor_cleared: false, note: 'Còn bao bì trên mặt đường.'
        });
        assert.equal(partial.cargo.state, 'recovery_in_progress');
        assert.equal(partial.cargo.floor_cleared_at, null);
        assert.equal(partial.history.at(-1).action, 'cargo_recovery_progress');
        assert.throws(() => lifecycle.transition(cargo.id, 'close', 'admin', 'admin', 'Đường đã an toàn.'), { status: 409 });
      }
      lifecycle.recordCargo(cargo.id, 'worker', { condition, location, recovered_weight_kg: weight, floor_cleared: true });
      assert.throws(() => lifecycle.transition(cargo.id, 'start_repair', 'worker', 'member'), { status: 409 });
      assert.throws(() => lifecycle.transition(cargo.id, 'close', 'worker', 'member', 'Đường đã an toàn.'), { status: 403 });
      assert.throws(() => lifecycle.transition(cargo.id, 'close', 'admin', 'admin', 'Đường đã an toàn.'), /D2-01/);
      const cleared = lifecycle.transition(cargo.id, 'close', 'admin', 'admin', 'Đường đã an toàn.', { agv_at_safe_point: true });
      assert.equal(cleared.history.at(-2).from, 'inspected');
      assert.equal(cleared.history.at(-1).action, 'task_disposition');
      assert.match(cleared.history.at(-1).note, reason);
      assert.equal(cleared.zone.reopened_by, 'admin');
      assert.equal(cleared.task.disposition, 'cargo_hold');
      assert.equal(cleared.task.reassignment_allowed, false);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      const name = { tasks:'AGV_TASKS_FILE', incidents:'AGV_INCIDENT_FILE', journal:'AGV_INCIDENT_TX_FILE' }[key];
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    delete require.cache[taskPath]; delete require.cache[incidentPath]; delete require.cache[lifecyclePath];
    const base = path.resolve(os.tmpdir()) + path.sep, target = path.resolve(dir);
    if (target.startsWith(base) && path.basename(target).startsWith('agv-lifecycle-')) fs.rmSync(target, { recursive: true, force: true });
  }
});
