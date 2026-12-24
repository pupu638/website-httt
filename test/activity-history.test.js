const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { createActivityLog } = require('../src/server/activity-log');
const { createMovementRecorder } = require('../src/server/movement-recorder');
const { createHub } = require('../src/server/agv-realtime');

function tempFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-history-test-'));
  return { dir, file: path.join(dir, name) };
}

test('lọc theo ngày và ca dùng giờ Việt Nam, đọc lại được sau khi khởi động lại', t => {
  const { dir, file } = tempFile('activity.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let current = '2026-12-10T01:00:00Z';                       // 08:00 VN, ca sáng
  const log = createActivityLog({ file, now: () => new Date(current) });
  log.record({ category: 'auth', action: 'login', actor: 'phuong', summary: 'sáng' });
  current = '2026-12-10T08:00:00Z';                           // 15:00 VN, ca chiều
  log.record({ category: 'task', action: 'create', task_id: 'T-1', summary: 'chiều' });
  current = '2026-12-10T16:00:00Z';                           // 23:00 VN, ngoài ca
  log.record({ category: 'matching', action: 'assign', agv_id: 'AGV-01', task_id: 'T-1', status: 'failure', summary: 'đêm' });
  current = '2026-12-10T18:00:00Z';                           // 01:00 ngày 11/12 giờ VN
  log.record({ category: 'movement', action: 'state', agv_id: 'AGV-02', summary: 'qua ngày' });

  const summaries = query => log.query(query).items.map(entry => entry.summary);
  assert.deepEqual(summaries({}), ['qua ngày', 'đêm', 'chiều', 'sáng']);
  assert.deepEqual(summaries({ shift: 'morning' }), ['sáng']);
  assert.deepEqual(summaries({ shift: 'afternoon' }), ['chiều']);
  assert.deepEqual(summaries({ shift: 'off' }), ['qua ngày', 'đêm']);
  assert.deepEqual(summaries({ from: '2026-12-11', to: '2026-12-11' }), ['qua ngày']);
  assert.deepEqual(summaries({ from: '2026-12-10', to: '2026-12-10' }), ['đêm', 'chiều', 'sáng']);
  assert.deepEqual(summaries({ category: 'matching' }), ['đêm']);
  assert.deepEqual(summaries({ agv_id: 'agv-02' }), ['qua ngày']);
  assert.deepEqual(summaries({ status: 'failure' }), ['đêm']);
  assert.deepEqual(summaries({ q: 'T-1' }), ['đêm', 'chiều']);
  assert.deepEqual(summaries({ allowedCategories: ['task', 'movement'] }), ['qua ngày', 'chiều']);

  const filtered = log.query({ from: '2026-12-10', to: '2026-12-10', category: 'task' });
  assert.equal(filtered.summary.counts.auth, 1, 'số đếm theo dạng bỏ qua bộ lọc dạng');
  assert.equal(filtered.summary.hourly[15], 1);
  assert.equal(filtered.summary.shifts.afternoon, 1);

  const paged = log.query({ pageSize: 3, page: 2 });
  assert.deepEqual(paged.items.map(entry => entry.summary), ['sáng']);
  assert.equal(paged.pages, 2);

  fs.appendFileSync(file, 'dòng hỏng\n');
  const reopened = createActivityLog({ file });
  assert.equal(reopened.query({}).total, 4);
});

test('ghi nhật ký lỗi không làm hỏng thao tác gọi nó', () => {
  const { dir, file } = tempFile('activity.jsonl');
  const log = createActivityLog({ file: path.join(dir, 'x'.repeat(10), '\0bad') });
  const originalError = console.error; console.error = () => {};
  try { assert.equal(log.record({ category: 'auth', action: 'login' }), null); }
  finally { console.error = originalError; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('lịch sử di chuyển chỉ ghi khi trạng thái đổi, kèm thuộc tính và kết nối', () => {
  const { dir, file } = tempFile('activity.jsonl');
  const log = createActivityLog({ file });
  const hub = createHub();
  const recorder = createMovementRecorder({ hub, log });
  const base = { agv_id: 'AGV-01', epoch: 1, x_m: 10, y_m: 5, battery_soc_pct: 90, timestamp: '2026-12-10T01:00:00Z' };
  let seq = 0;
  const send = extra => hub.ingest({ ...base, seq: seq++, ...extra }, { now: Date.now() });
  try {
    send({ operating_state: 'idle' });
    send({ operating_state: 'idle', battery_soc_pct: 89 });                  // không đổi trạng thái → không ghi
    send({ operating_state: 'working', task_id: 'T-1', task_phase: 'to_pickup', speed_mps: 1.2 });
    send({ operating_state: 'working', task_id: 'T-1', task_phase: 'to_pickup', speed_mps: 1.3 });
    send({ operating_state: 'working', task_id: 'T-1', task_phase: 'to_dropoff' });
    send({ operating_state: 'fault', fault_code: 'E-07' });
    const items = log.query({ category: 'movement' }).items.reverse();
    assert.equal(items.length, 4);
    assert.match(items[0].summary, /bắt đầu phiên/);
    assert.match(items[1].summary, /Rảnh → Đang làm việc \(đến điểm lấy hàng\) · T-1/);
    assert.equal(items[1].details.speed_mps, 1.2);
    assert.equal(items[1].details.x_m, 10);
    assert.match(items[2].summary, /đến điểm giao hàng/);
    assert.equal(items[3].status, 'failure');
    assert.equal(items[3].task_id, 'T-1', 'transition out of a task remains searchable by task ID');
    assert.equal(items[3].details.fault_code, 'E-07');

    recorder.checkConnections();                                            // lần đầu chỉ ghi nhớ, chưa phát sinh bản ghi
    recorder.checkConnections({ epoch: 1, agvs: [{ ...base, operating_state: 'fault',
      connection: { status: 'offline', last_seen_at: base.timestamp, age_s: 30 } }] });
    const link = log.query({ category: 'movement' }).items[0];
    assert.equal(link.action, 'connection');
    assert.match(link.summary, /Trực tuyến → Mất kết nối/);
  } finally { recorder.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

async function freePort() {
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

test('API /api/history ghi đủ đăng nhập, tài khoản, nhiệm vụ, ghép cặp và phân quyền xem', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-history-api-'));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(dir, 'tasks.json'), '[]');
  fs.writeFileSync(path.join(dir, 'dispatches.json'), '{"revision":0,"records":[]}');
  const child = spawn(process.execPath, ['src/server/server.js'], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore',
    env: { ...process.env, PORT: String(port), AGV_TASKS_FILE: path.join(dir, 'tasks.json'),
      AGV_DISPATCH_FILE: path.join(dir, 'dispatches.json'), AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
      AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl') } });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(base)).ok) break; } catch {}
    if (attempt > 80 || child.exitCode !== null) throw new Error('Server thử nghiệm không khởi động.');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  async function api(endpoint, token, method = 'GET', body) {
    const response = await fetch(base + endpoint, { method, headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  }
  assert.equal((await api('/api/history')).status, 401);
  assert.equal((await api('/api/login', null, 'POST', { username: 'phuong', password: 'sai' })).status, 401);
  const admin = (await api('/api/login', null, 'POST', { username: 'phuong', password: DEMO_PASSWORD })).data.token;
  assert.equal((await api('/api/register', null, 'POST', { fullName: 'Thành Viên', username: 'tv1', phone: '090', email: 'tv@x.vn', password: 'abc12345' })).status, 201);
  assert.equal((await api('/api/members/tv1/approve', admin, 'POST')).status, 200);
  const deadline = new Date(Date.now() + 24 * 3600000).toISOString();
  const task = { task_id: 'HIS-1', start_point: 'D-03', destination: 'D2-02', weight_kg: 95, deadline_at: deadline };
  assert.equal((await api('/api/tasks', admin, 'POST', task)).status, 201);
  assert.equal((await api('/api/tasks', admin, 'POST', task)).status, 409);
  assert.equal((await api('/api/tasks/import', admin, 'POST', { file_name: 'demo.xlsx', rows: [{ ...task, task_id: 'HIS-2' }] })).status, 200);
  assert.equal((await api('/api/tasks/import', admin, 'POST', { file_name: 'loi.xlsx', rows: [{ task_id: 'HIS-3' }] })).status, 400);
  const preview = (await api('/api/tasks/matching/preview', admin, 'POST', { source: 'simulation' })).data;
  assert.ok(preview.pairs.length >= 1);
  const pair = preview.pairs[0];
  assert.equal((await api('/api/tasks/matching/commit', admin, 'POST', { run_id: preview.telemetry.run_id,
    dispatch_revision: preview.telemetry.dispatch_revision, preview_revision: preview.preview_revision,
    pairs: [{ task_id: pair.task_id, agv_id: pair.agv_id }] })).status, 200);

  const history = async (query, token = admin) => (await api(`/api/history?${query}`, token));
  const auth = (await history('category=auth')).data;
  const authActions = auth.items.map(item => `${item.action}:${item.status}`);
  for (const expected of ['login:failure', 'login:success', 'register:success', 'approve:success'])
    assert.ok(authActions.includes(expected), `thiếu ${expected} trong ${authActions}`);
  assert.ok(!JSON.stringify(auth).includes('"hash"') && !JSON.stringify(auth).includes(DEMO_PASSWORD), 'không lộ mật khẩu');

  const tasks = (await history('category=task')).data;
  const taskActions = tasks.items.map(item => `${item.action}:${item.status}`);
  for (const expected of ['create:success', 'create:failure', 'import:success', 'import:failure'])
    assert.ok(taskActions.includes(expected), `thiếu ${expected} trong ${taskActions}`);
  assert.equal(tasks.items.find(item => item.action === 'import' && item.status === 'success').details.file_name, 'demo.xlsx');

  const matching = (await history('category=matching')).data;
  assert.equal(matching.items[0].action, 'assign');
  assert.equal(matching.items[0].agv_id, pair.agv_id);
  assert.equal(matching.items[0].actor, 'phuong');
  assert.equal(matching.items[0].details.trigger, 'manual');

  const movement = (await history('category=movement')).data;
  assert.ok(movement.total >= 1, 'kênh D5 phải sinh lịch sử di chuyển');
  assert.ok(movement.items.every(item => item.agv_id && 'battery_soc_pct' in item.details));

  const day = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const todayOnly = (await history(`from=${day}&to=${day}`)).data;
  assert.equal(todayOnly.total, (await history('')).data.total);
  assert.equal((await history('from=2000-01-01&to=2000-01-02')).data.total, 0);
  assert.equal((await history('shift=nope')).status, 400);
  assert.equal((await history('from=abc')).status, 400);
  assert.equal((await history('from=2026-12-10&to=2026-12-01')).status, 400);

  const member = (await api('/api/login', null, 'POST', { username: 'tv1', password: 'abc12345' })).data.token;
  assert.equal((await history('category=auth', member)).status, 400);
  const memberAll = (await history('', member)).data;
  assert.ok(memberAll.items.every(item => item.category !== 'auth'));
  assert.deepEqual(memberAll.filters.categories.map(item => item.id).sort(), ['agv', 'alert', 'incident', 'matching', 'movement', 'task']);
  // Lịch sử mô phỏng nằm ở kho riêng; lịch sử thực tế không còn nhóm 'simulation'.
  assert.equal((await history('category=simulation')).status, 400);
  await api('/api/logout', member, 'POST');
  assert.ok((await history('category=auth&q=logout')).data.items.some(item => item.action === 'logout' && item.actor === 'tv1'));
});
