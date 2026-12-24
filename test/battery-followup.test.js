// Sau sự cố hết pin: cờ pin nghi lỗi, chặn ghép việc, biên bản tổng hợp và nhắc khi chưa ai gửi biên bản.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'battery-followup-'));
process.env.AGV_INCIDENT_FILE = path.join(dir, 'incidents.json');
process.env.AGV_TASKS_FILE = path.join(dir, 'tasks.json');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const XLSX = require('xlsx');
const incidentStore = require('../src/server/incident-store');
const lifecycle = require('../src/server/incident-lifecycle');
const matchingService = require('../src/server/matching-service');
const { renderReport } = require('../src/server/incident-report');
const warehouseStore = require('../src/server/warehouse-store');
const { createSandbox } = require('../src/server/scenario-sandbox');
const map = warehouseStore.loadCurrentMap();
const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs);

const seed = id => ({ id, scope: 'simulation', fault_code: 'BATTERY_DEPLETED', agv_id: 'AGV-02', task_id: 'SIM-TASK-102',
  session_id: id, history_run_id: id, reporter: 'tester', status: 'confirmed', reported_at: new Date().toISOString(),
  zone: { edge_ids: ['E-015'], confirmed_at: new Date().toISOString() }, cargo: { state: 'recovered', location: 'D-03' },
  task: { state: 'Đưa vào hàng đợi ghép lại' }, history: [], notifications: [] });
const service = { method: 'charge', cause: 'cell_fault', old_battery_id: 'PIN-02A', location: 'Trạm P2',
  battery_soc_pct: 40, charged_soc_pct: 50 };
const step = (id, action, details) => lifecycle.batteryStep(id, action, 'admin', 'admin', details);

test('sạc lại viên pin nghi lỗi thì gắn cờ; kiểm tra đạt mới gỡ cờ', () => {
  incidentStore.save([seed('INC-A')]);
  step('INC-A', 'battery_service', service);
  assert.deepEqual(lifecycle.flaggedAgvs(), [], 'chưa mở khóa thì chưa gắn cờ');
  const closed = step('INC-A', 'test_release', { test_passed: true });
  assert.equal(closed.battery_flag.battery_id, 'PIN-02A');
  assert.deepEqual(lifecycle.flaggedAgvs(), ['AGV-02']);
  assert.throws(() => lifecycle.checkBattery('AGV-02', 'staff', 'employee', { result: 'passed', note: 'Đã đo.' }), /quản trị viên/);
  assert.throws(() => lifecycle.checkBattery('AGV-02', 'admin', 'admin', { result: 'passed', note: '' }), /Ghi chú/);
  assert.throws(() => lifecycle.checkBattery('AGV-02', 'admin', 'admin',
    { result: 'replaced', note: 'Cell số 3 yếu.', new_battery_id: 'pin-02a' }), /pin mới/);
  const checked = lifecycle.checkBattery('AGV-02', 'admin', 'admin', { result: 'passed', note: 'Đo nội trở đạt.' });
  assert.ok(checked.battery_flag.cleared_at);
  assert.equal(checked.history.at(-1).action, 'battery_checked');
  assert.deepEqual(lifecycle.flaggedAgvs(), []);
});

test('không sạc đủ trước chuyến thì không gắn cờ; thay pin ở hồ sơ sau gỡ cờ cũ', () => {
  incidentStore.save([seed('INC-B'), seed('INC-C'), seed('INC-D')]);
  step('INC-B', 'battery_service', { ...service, cause: 'not_charged' });
  step('INC-B', 'test_release', { test_passed: true });
  assert.deepEqual(lifecycle.flaggedAgvs(), []);
  step('INC-C', 'battery_service', service);
  step('INC-C', 'test_release', { test_passed: true });
  assert.deepEqual(lifecycle.flaggedAgvs(), ['AGV-02']);
  step('INC-D', 'battery_service', { ...service, method: 'replace', new_battery_id: 'PIN-09' });
  step('INC-D', 'test_release', { test_passed: true });
  assert.deepEqual(lifecycle.flaggedAgvs(), []);
  assert.match(incidentStore.all().find(item => item.id === 'INC-C').battery_flag.clear_note, /PIN-09/);
});

test('xe bị gắn cờ pin nghi lỗi không được ghép việc', () => {
  const agv = agvs.find(item => item.agv_id === 'AGV-02');
  const node = map.stations.find(item => item.id === agv.charging_station_id).node_id;
  const input = { map, agvs: [{ ...agv, enabled: true }], states: [{ agv_id: 'AGV-02', status: 'idle', current_node_id: node, battery_pct: 90 }],
    tasks: [{ task_id: 'T-1', status: 'pending', priority: { level: 'Cao' }, weight_kg: 50 }] };
  assert.deepEqual(matchingService.preview(input).available_agvs, ['AGV-02']);
  const blocked = matchingService.preview({ ...input, flaggedAgvs: ['AGV-02'] });
  assert.deepEqual([blocked.available_agvs, blocked.pairs], [[], []]);
  assert.match(blocked.waiting[0].reason, /pin nghi lỗi/);
});

test('biên bản tổng hợp không chèn được mã HTML từ nội dung người dùng nhập', () => {
  const html = renderReport({ ...seed('INC-E'), scene_report: { description: '<script>alert(1)</script>', submitted_by: 'tester' } });
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>'));
});

test('hết pin mà chưa gửi biên bản: nhắc sau 60 giây, sau 180 giây báo quản trị viên, gửi rồi thì hết nhắc', () => {
  let now = 1000;
  const sandbox = createSandbox({ map, agvs, owner: 'tester', now: () => now });
  const advance = seconds => { now += seconds * 1000; return sandbox.current(); };
  sandbox.select('battery_depleted');
  const faultS = sandbox.control('start').feed.fault_at_s;
  const reminders = state => state.alerts.filter(alert => alert.type.startsWith('report_')).map(alert => alert.type);
  const early = advance(faultS + 58);
  assert.deepEqual([early.report_overdue, reminders(early)], [null, []]);
  const reminded = advance(2);
  assert.deepEqual([reminded.report_overdue.escalated, reminders(reminded)], [false, ['report_missing']]);
  const escalated = advance(120);
  assert.deepEqual([escalated.report_overdue.escalated, reminders(escalated)], [true, ['report_overdue']]);
  const filed = sandbox.setStage('pending_confirmation');
  assert.equal(filed.report_overdue, null);
  assert.deepEqual(reminders(advance(2)), []);
});

test('nhân viên được xác nhận và ghi lắp pin, chạy thử mở đường chỉ dành cho quản trị viên', () => {
  incidentStore.save([{ ...seed('INC-F'), status: 'pending_confirmation', zone: { edge_ids: ['E-015'] } }]);
  const staff = (action, details) => lifecycle.batteryStep('INC-F', action, 'nhanvien', 'employee', details);
  const swap = { ...service, method: 'replace', new_battery_id: 'PIN-10' };
  assert.equal(staff('confirm_scene', {}).status, 'confirmed');
  assert.throws(() => staff('battery_service', { ...swap, staff_arrived: false }), /chưa mang pin/);
  assert.equal(staff('battery_service', { ...swap, staff_arrived: true }).status, 'repaired');
  assert.throws(() => staff('test_release', { test_passed: true }), /quản trị viên/);
  assert.equal(step('INC-F', 'test_release', { test_passed: true }).status, 'closed');
});
