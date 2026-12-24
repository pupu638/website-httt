const { test } = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const path = require('node:path');
const warehouseStore = require('../src/server/warehouse-store');
const { createSandbox } = require('../src/server/scenario-sandbox');
const { vehiclePolygon, rackPolygon, polygonDistance } = require('../src/server/alert-geometry');
// AGV xuất phát từ trạm: mốc AGV-02 va kệ (FAULT_S) lấy từ manifest.
const FAULT_S = JSON.parse(require('node:fs').readFileSync(path.resolve(__dirname,
  '../data/agv/fault-scenarios/shelf_collision-runtime/manifest.json'), 'utf8')).fault_at_s;

function setup(width) {
  const map = warehouseStore.loadCurrentMap();
  const book = XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx'));
  const agvs = XLSX.utils.sheet_to_json(book.Sheets.AGVs);
  const vehicle = agvs.find(row => row.agv_id === 'AGV-02');
  if (width) vehicle.width_m = width;
  let time = 1000;
  const sandbox = createSandbox({ map, agvs, owner: 'test', now: () => time });
  sandbox.select('shelf_collision');
  sandbox.control('start');
  return { map, vehicle, sandbox, advance(seconds) { time += seconds * 1000; return sandbox.current(); } };
}

test('AGV-02 chạm đúng mặt đông kệ D, không có khe hở hay xuyên kệ khi đổi chiều rộng xe', () => {
  for (const width of [undefined, 0.94]) {
    const { map, vehicle, advance } = setup(width);
    const rack = rackPolygon(map.racks.find(row => row.id === 'RACK-D'));
    const body = snapshot => vehiclePolygon(snapshot.agvs.find(row => row.agv_id === 'AGV-02'), vehicle);
    assert.ok(polygonDistance(body(advance(FAULT_S - 2)), rack) > 0);
    const impact = body(advance(2));
    const gap = Math.min(...impact.map(p => p.x)) - Math.max(...rack.map(p => p.x));
    assert.ok(Math.abs(gap) < 1e-9, 'Khoảng hở có dấu (m) = ' + gap);
    assert.ok(polygonDistance(impact, rack) < 1e-9);
  }
});

test('sự cố không dừng phiên; xe có tuyến qua đoạn phong tỏa được thuật toán tìm đường tính lại tuyến hợp lệ rồi giao hàng', () => {
  const { sandbox, advance } = setup();
  const fault = advance(FAULT_S);
  assert.equal(fault.feed.sample_elapsed_s, FAULT_S);
  assert.equal(fault.feed.mode, 'running');
  assert.deepEqual(fault.traffic.blocked_edges, ['E-015']);
  // Chưa gửi biên bản nên xe chưa được dời: đoạn E-015 còn phong tỏa suốt phiên.
  // AGV-03 sạc xong nhận SIM-TASK-105 (D-03 → E-08) đã giữ chỗ, đoạn giao hàng vốn đi qua E-015.
  const third = state => state.agvs.find(row => row.agv_id === 'AGV-03');
  let detour = null, onDetour = 0;
  const seen = new Set();
  for (let second = FAULT_S + 2; second <= 1400; second += 2) {
    const state = advance(2);
    for (const row of state.agvs) if (row.agv_id !== 'AGV-02') assert.notEqual(row.current_edge_id, 'E-015', `${row.agv_id} giây ${second}`);
    assert.deepEqual(state.traffic.waiting_agvs, []);
    if (third(state).detour) onDetour++;
    detour ||= state.traffic.detours.find(item => item.agv_id === 'AGV-03');
    for (const event of state.events) if (event.agv_id === 'AGV-03') seen.add(`${event.event_type}:${event.task_id}`);
  }
  assert.ok(detour?.ok);
  assert.equal(detour.from, 'D-03');
  assert.equal(detour.to, 'E-08');
  assert.ok(!detour.edge_path.includes('E-015'));
  assert.deepEqual(detour.reversed_edges, [], 'có đường đúng chiều thì không đi ngược chiều');
  assert.ok(onDetour > 0);
  const end = sandbox.current();
  assert.equal(end.feed.mode, 'finished');
  assert.ok(end.feed.duration_s > 600, 'phiên kéo dài đủ để các xe làm hết hàng đợi');
  for (const type of ['reroute_completed', 'arrived_dropoff', 'task_completed'])
    assert.ok(seen.has(`${type}:SIM-TASK-105`), type);
  assert.equal(third(end).current_node_id, 'P3');
  assert.equal(third(end).operating_state, 'idle');
});

test('10 nhiệm vụ được ghép ngay từ đầu, xe nối việc; việc bị đường phong tỏa chặn thì chờ mở đường', () => {
  const { sandbox, advance } = setup();
  const start = sandbox.current();
  assert.equal(start.sim_tasks.length, 10);
  assert.ok(start.sim_tasks.every(task => task.agv_id), 'việc nào cũng có xe nhận hoặc giữ chỗ');
  assert.deepEqual(start.sim_tasks.filter(task => task.status === 'reserved').length, 6);
  assert.equal(start.sim_tasks.find(task => task.task_id === 'SIM-TASK-102').agv_id, 'AGV-02');
  const end = advance(1400);
  assert.equal(end.feed.mode, 'finished');
  const status = Object.fromEntries(end.sim_tasks.map(task => [task.task_id.slice(-3), task.status]));
  // Chưa ai báo sự cố: 102 đứng ở "gián đoạn"; 106, 108 giao vào khu D2 nên chờ mở đường; việc khác xong hết.
  assert.equal(status['102'], 'interrupted');
  assert.deepEqual([status['106'], status['108']], ['waiting_road', 'waiting_road']);
  for (const id of ['101', '103', '104', '105', '107', '109', '110']) assert.equal(status[id], 'completed', id);
});

test('mở khóa AGV-02 và mở đường: xe nhận lại việc, cả 10 nhiệm vụ hoàn thành', () => {
  const { sandbox, advance } = setup();
  advance(FAULT_S + 10);
  sandbox.setStage('pending_confirmation');
  advance(200);
  sandbox.setStage('confirmed', true, null, { reopened: true });
  advance(200);
  sandbox.setStage('closed', true);
  let worked = false;
  for (let i = 0; i < 600; i++) {
    const row = advance(2).agvs.find(item => item.agv_id === 'AGV-02');
    if (row.task_id && row.operating_state === 'working') worked = true;
  }
  const end = sandbox.current();
  assert.ok(worked, 'AGV-02 được mở khóa thì quay lại nhận việc');
  assert.ok(end.sim_tasks.every(task => task.status === 'completed'),
    end.sim_tasks.map(task => `${task.task_id}:${task.status}`).join(' '));
});

test('đóng hồ sơ trước khi kéo xe xong: AGV-02 vẫn phải về trạm rồi mới nhận việc', () => {
  const { sandbox, advance } = setup();
  advance(FAULT_S);
  sandbox.setStage('confirmed');
  sandbox.setStage('closed', true);
  const towed = advance(30).agvs.find(row => row.agv_id === 'AGV-02');
  assert.deepEqual([towed.being_towed, towed.operating_state, towed.fault_code], [true, 'maintenance', null]);
  let back = advance(30);
  assert.equal(back.shelf_recovery, null, 'không xác nhận về trạm chỉ vì đã đủ 60 giây');
  for (let waited = 0; !back.shelf_recovery && waited < 180; waited += 2) back = advance(2);
  assert.ok(back.shelf_recovery);
  assert.equal(back.feed.sample_elapsed_s, back.shelf_recovery.returned_s);
  assert.notEqual(back.agvs.find(row => row.agv_id === 'AGV-02').operating_state, 'maintenance');
});

test('trong lúc xử lý sự cố vẫn tạm dừng/tiếp tục được, chỉ đặt lại sau khi đóng; đóng sớm thì xe đi đường gốc', () => {
  const { sandbox, advance } = setup();
  advance(FAULT_S);
  sandbox.setStage('confirmed');
  assert.equal(sandbox.control('pause').feed.mode, 'paused');
  assert.equal(sandbox.control('start').feed.mode, 'running');
  assert.throws(() => sandbox.control('reset'), /đóng sự cố/);
  const closed = sandbox.setStage('closed', true);
  assert.deepEqual(closed.traffic.blocked_edges, []);
  const moving = advance(420 - FAULT_S);
  assert.equal(moving.agvs.find(row => row.agv_id === 'AGV-03').current_edge_id, 'E-015');
  assert.deepEqual(moving.traffic.detours, []);
  assert.equal(sandbox.control('reset').feed.sample_elapsed_s, 0);
});
test('va kệ: xe thực sự về trạm mới đưa nhiệm vụ vào hàng đợi và ghép cho AGV khác', () => {
  const { sandbox, advance } = setup();
  advance(FAULT_S + 10);
  const recorded = sandbox.setStage('pending_confirmation');
  const recordedS = recorded.feed.sample_elapsed_s;
  const vehicle = (state, id) => state.agvs.find(row => row.agv_id === id);
  const before = advance(2);
  assert.equal(vehicle(before, 'AGV-02').operating_state, 'maintenance');
  assert.deepEqual(before.traffic.blocked_edges, ['E-015'], 'đang kéo xe thì đường còn phong tỏa');
  assert.notEqual(vehicle(before, 'AGV-02').current_node_id, 'P2');
  assert.equal(before.traffic.reassignment, null);
  let back = advance(58);
  for (let waited = 0; !back.shelf_recovery && waited < 180; waited += 2) back = advance(2);
  assert.ok(back.shelf_recovery);
  assert.ok(back.feed.sample_elapsed_s >= recordedS + 60);
  assert.equal(back.feed.sample_elapsed_s, back.shelf_recovery.returned_s);
  assert.equal(vehicle(back, 'AGV-02').current_node_id, 'P2');
  assert.equal(vehicle(back, 'AGV-02').operating_state, 'maintenance');
  assert.equal(vehicle(back, 'AGV-02').task_id, null);
  const plan = back.traffic.reassignment;
  assert.equal(plan.task_id, 'SIM-TASK-102');
  assert.deepEqual(back.traffic.blocked_edges, [], 'xe đã rời đường thì mở phong tỏa ngay');
  // Đang bận nên được giữ chỗ: AGV-03 giao xong 102 sớm nhất trong các xe khả thi.
  assert.equal(plan.matched_agv_id, 'AGV-03');
  assert.deepEqual([plan.order, plan.launched], [1, false]);
  const options = plan.candidates.filter(item => item.ok);
  assert.deepEqual(options.map(item => item.agv_id).sort(), ['AGV-01', 'AGV-03', 'AGV-04', 'AGV-05']);
  assert.equal(Math.min(...options.map(item => item.done_s)), options.find(item => item.chosen).done_s);
  assert.deepEqual(plan.reversed_edges, [], 'đường đã mở nên không phải đi ngược chiều');
  const task = back.sim_tasks.find(item => item.task_id === 'SIM-TASK-102');
  assert.deepEqual([task.status, task.agv_id, task.original_agv_id], ['reserved', 'AGV-03', 'AGV-02']);
  assert.ok(back.events.some(event => event.agv_id === 'AGV-02' && event.event_type === 'returned_to_station'));
  let loaded = false, assigned = false;
  for (let i = 0; i < 600; i++) {
    const state = advance(2);
    const third = vehicle(state, 'AGV-03');
    if (third.task_id === 'SIM-TASK-102') {
      assert.equal(state.sim_tasks.find(item => item.task_id === 'SIM-TASK-102').status, 'reassigned');
      if (third.payload_kg === 120) loaded = true;
    }
    if (state.events.some(event => event.agv_id === 'AGV-03' && event.event_type === 'task_assigned' &&
      event.task_id === 'SIM-TASK-102')) assigned = true;
  }
  const end = sandbox.current();
  assert.ok(assigned && loaded, 'AGV-03 xong việc đang làm rồi chạy thẳng sang bốc 120 kg tại D-03');
  assert.equal(end.feed.mode, 'finished');
  assert.equal(vehicle(end, 'AGV-03').current_node_id, 'P3');
  assert.equal(end.sim_tasks.find(item => item.task_id === 'SIM-TASK-102').status, 'completed');
});
