const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
// AGV xuất phát từ trạm: mốc AGV-02 va kệ (FAULT_S) lấy từ manifest; chạy 32× để test nhanh.
const FAULT_S = JSON.parse(fs.readFileSync(path.resolve(__dirname,
  '../data/agv/fault-scenarios/shelf_collision-runtime/manifest.json'), 'utf8')).fault_at_s;

test('phiên va kệ tách khỏi D5 và task thật; quản trị viên mở đường rồi mở khóa xe', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-sandbox-'));
  const account = (username, role) => { const salt = crypto.randomBytes(16).toString('hex');
    return { username, role, fullName: username, salt, hash: crypto.scryptSync('123', salt, 64).toString('hex') }; };
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ accounts: [account('one', 'member'),
    account('two', 'member'), account('boss', 'admin')], pending: [] }));
  const port = 46000 + Math.floor(Math.random() * 1000), base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORT: String(port), AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
    AGV_TASKS_FILE: path.join(dir, 'tasks.json'), AGV_INCIDENT_FILE: path.join(dir, 'incidents.json'),
    AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl'), AGV_DISPATCH_FILE: path.join(dir, 'dispatches.json'),
    AGV_INCIDENT_PHOTO_DIR: path.join(dir, 'photos') };
  let server;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function start() { server = spawn(process.execPath, ['src/server/server.js'], { cwd: path.resolve(__dirname, '..'),
    env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let error = ''; server.stderr.on('data', chunk => { error += chunk; });
    for (let i = 0; i < 50; i++) { await pause(100); try { if ((await fetch(base)).ok) return; } catch {} }
    throw new Error(`Server không chạy: ${error}`); }
  async function api(url, token, method = 'GET', body) { const response = await fetch(base + url, { method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    return { status: response.status, data: await response.json() }; }
  try {
    await start();
    const login = async username => (await api('/api/login', null, 'POST', { username, password: '123' })).data.token;
    let one = await login('one'), two = await login('two'), boss = await login('boss');
    assert.ok(one && two && boss);
    const operational = (await api('/api/agv/realtime', one)).data.feed.run_id;
    const a = (await api('/api/sandbox/state', one)).data;
    const b = (await api('/api/sandbox/state', two)).data;
    assert.notEqual(a.session_id, b.session_id);
    assert.equal((await api('/api/sandbox/select', one, 'POST', { id: 'shelf_collision' })).status, 200);
    await api('/api/sandbox/control', one, 'POST', { action: 'speed', speed: 32 });
    await api('/api/sandbox/control', one, 'POST', { action: 'start' });
    await pause(FAULT_S / 32 * 1000 + 1300);
    assert.equal((await api('/api/sandbox/state', two)).data.scenario, 'basic');
    assert.equal((await api('/api/agv/realtime', one)).data.feed.run_id, operational);
    // Về 1× để xe chưa kịp được kéo về trạm (đường tự mở) trong lúc kiểm tra hồ sơ.
    await api('/api/sandbox/control', one, 'POST', { action: 'speed', speed: 1 });
    const rejectedReport = await api('/api/incidents', one, 'POST', { description: 'Có va chạm cần xác minh tại kệ D.' });
    assert.equal(rejectedReport.status, 201);
    const rejectedId = rejectedReport.data.incident.id;
    assert.equal((await api(`/api/incidents/${rejectedId}/reject`, one, 'POST', { note: 'Không đúng' })).status, 403);
    const rejected = await api(`/api/incidents/${rejectedId}/reject`, boss, 'POST', { note: 'Ảnh camera cho thấy báo cáo nhầm thời điểm.' });
    assert.equal(rejected.data.incident.status, 'rejected');
    assert.equal(rejected.data.incident.notifications.at(-1).to, 'one');
    const report = await api('/api/incidents', one, 'POST', { description: 'AGV va vào kệ khi đang chở hàng.' });
    assert.equal(report.status, 201);
    const id = report.data.incident.id;
    // Biên bản hiện trường: không bắt buộc đủ mục, đã gửi thì khóa.
    assert.equal(report.data.incident.scene_report.description, 'AGV va vào kệ khi đang chở hàng.');
    assert.equal(report.data.incident.scene_report.agv_condition, '');
    assert.equal(report.data.incident.scene_report.submitted_by, 'one');
    assert.equal((await api(`/api/incidents/${id}/scene_report`, one, 'POST', { description: 'Sửa lại' })).status, 409);
    assert.equal(report.data.incident.cargo.state, 'on_faulted_agv');
    assert.deepEqual(report.data.incident.zone.edge_ids, ['E-015']);
    assert.deepEqual((await api('/api/sandbox/state', one)).data.traffic.blocked_edges, ['E-015']);
    // Sự cố chưa đóng: không đặt lại được, nhưng phiên vẫn tạm dừng/tiếp tục được.
    assert.equal((await api('/api/sandbox/control', one, 'POST', { action: 'reset' })).status, 409);
    assert.equal((await api('/api/sandbox/control', one, 'POST', { action: 'pause' })).status, 200);
    assert.equal((await api('/api/incidents', two)).data.incidents.length, 0);
    assert.equal((await api('/api/history?category=simulation', two)).status, 400);
    assert.equal((await api('/api/history?category=simulation', boss)).status, 400, 'lịch sử thực tế không còn nhóm mô phỏng');
    const simHistory = async (token, query = '') => (await api(`/api/simulation-history${query}`, token)).data;
    const bossSim = await simHistory(boss);
    assert.equal(bossSim.total > 0, true);
    assert.deepEqual(bossSim.filters.categories.map(item => item.id).sort(), ['alert', 'event', 'incident', 'matching', 'position', 'route', 'session']);
    assert.ok(bossSim.items.every(item => item.session_id && item.owner), 'mọi bản ghi mô phỏng gắn với phiên và chủ phiên');
    assert.equal((await simHistory(two)).total > 0, true, 'phiên của chính tài khoản two cũng được ghi');
    assert.ok((await simHistory(two)).items.every(item => item.owner === 'two'), 'nhân viên chỉ thấy phiên của mình');
    assert.ok((await simHistory(one, '?category=matching')).items.some(item => item.agv_id === 'AGV-02' && item.task_id === 'SIM-TASK-102'),
      'ghi AGV nào được ghép với hàng nào');
    assert.ok((await simHistory(one, '?category=route')).items.some(item => item.action === 'distance'), 'ghi quãng đường');
    assert.ok((await simHistory(one, '?category=route')).items.some(item => item.action === 'started'), 'ghi lộ trình');
    const realHistory = (await api('/api/history', boss)).data;
    assert.ok(realHistory.items.every(item => !item.session_id), 'lịch sử thực tế không lẫn bản ghi mô phỏng');
    // Cảnh báo trong phiên mô phỏng: có cảnh báo, được xem bởi ai thì ghi lại, và gắn với sự cố.
    const stateWithAlert = (await api('/api/sandbox/state', one)).data;
    const simAlert = stateWithAlert.alerts.find(item => item.agv_ids.includes('AGV-02') && item.type === 'shelf_collision');
    assert.ok(simAlert, 'phiên mô phỏng sinh cảnh báo cho AGV-02');
    assert.equal(simAlert.type, 'shelf_collision');
    assert.equal(simAlert.severity, 'critical');
    assert.equal(simAlert.rack_id, 'RACK-D');
    assert.equal((await api('/api/alerts', one)).data.active.some(item => item.id === simAlert.id), false, 'cảnh báo mô phỏng không lẫn cảnh báo thật');
    assert.equal((await api(`/api/sandbox/alerts/${simAlert.id}/ack`, two, 'POST')).status, 404, 'phiên khác không xác nhận được cảnh báo này');
    // Liên kết hai chiều: biên bản sự cố ghi cảnh báo trước đó, cảnh báo trỏ tới sự cố.
    assert.ok(report.data.incident.alert_ids.includes(simAlert.id), 'biên bản sự cố ghi các cảnh báo trước đó');
    assert.equal(report.data.incident.alerts.find(item => item.id === simAlert.id).type, simAlert.type);
    assert.equal(simAlert.incident_id, id, 'cảnh báo trỏ tới sự cố');
    const acknowledged = (await api(`/api/sandbox/alerts/${simAlert.id}/ack`, one, 'POST')).data.alert;
    assert.equal(acknowledged.acknowledged_by, 'one');
    const alertHistory = (await simHistory(one, '?category=alert')).items;
    assert.ok(alertHistory.some(item => item.action === 'opened' && item.details.alert_id === simAlert.id));
    assert.ok(alertHistory.some(item => item.action === 'acknowledged' && item.actor === 'one'));
    server.kill(); await new Promise(resolve => server.once('exit', resolve));
    await start();
    one = await login('one'); two = await login('two'); boss = await login('boss');
    const resumed = await api('/api/sandbox/join', one, 'POST', { incident_id: id });
    const resumedAlert = resumed.data.alerts.find(item => item.id === simAlert.id);
    assert.ok(resumedAlert, 'khởi động lại giữ nguyên mã cảnh báo đang xử lý');
    assert.equal(resumedAlert.acknowledged_by, 'one');
    assert.equal(resumedAlert.acknowledged_at, acknowledged.acknowledged_at);
    assert.equal(resumedAlert.started_at, simAlert.started_at);
    assert.equal(resumedAlert.incident_id, id);
    assert.equal((await simHistory(one, '?category=alert')).total, alertHistory.length);
    assert.ok(alertHistory.some(item => item.action === 'linked' && item.details.type === 'shelf_collision' &&
      item.details.rack_id === 'RACK-D' && item.details.incident_id === id));
    assert.equal((await api(`/api/incidents/${id}/clear_scene`, two, 'POST')).status, 404);
    assert.equal((await api('/api/sandbox/join', boss, 'POST', { incident_id: id })).status, 200);
    // Quản trị viên mở đường sớm, trong lúc xe chưa được đưa về.
    assert.equal((await api(`/api/incidents/${id}/clear_scene`, one, 'POST', {})).status, 403);
    assert.equal((await api(`/api/incidents/${id}/release`, boss, 'POST', {})).status, 409, 'phải mở đường trước');
    const cleared = await api(`/api/incidents/${id}/clear_scene`, boss, 'POST', {});
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.incident.status, 'confirmed');
    assert.ok(cleared.data.incident.zone.reopened_at);
    assert.equal((await api('/api/tasks', boss)).data.tasks.length, 0);
    assert.equal(fs.existsSync(path.join(dir, 'tasks.json')), false);
    const opened = (await api('/api/sandbox/state', one)).data;
    assert.equal(opened.traffic.zone_confirmed, true);
    assert.deepEqual(opened.traffic.blocked_edges, [], 'xác nhận an toàn là đường được mở ngay');
    // Chạy tiếp tới khi xe và hàng được đưa về.
    await api('/api/sandbox/control', boss, 'POST', { action: 'speed', speed: 32 });
    await api('/api/sandbox/control', boss, 'POST', { action: 'start' });
    let returned;
    for (let i = 0; i < 40 && returned?.cargo.state !== 'recovered'; i++) {
      await pause(300);
      await api('/api/sandbox/state', boss);
      returned = (await api('/api/incidents', one)).data.incidents.find(item => item.id === id);
    }
    assert.deepEqual([returned.cargo.state, returned.cargo.condition, returned.cargo.location], ['recovered', 'intact', 'D-03']);
    assert.equal(returned.zone.reopened_by, 'boss', 'đã mở đường rồi thì không ghi mở lại lần nữa');
    assert.equal((await api(`/api/incidents/${id}/supplement`, one, 'POST', { text: 'Kệ D bị xô lệch nhưng hàng vẫn trên xe.' })).status, 200);
    assert.equal((await api(`/api/incidents/${id}/photos`, one, 'POST', { filename: 'fake.png', mime_type: 'image/png', data_base64: Buffer.from('bad').toString('base64') })).status, 400);
    assert.equal((await api(`/api/incidents/${id}/photos`, one, 'POST', { filename: 'large.png', mime_type: 'image/png', data_base64: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') })).status, 400);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/tAAAAABJRU5ErkJggg==', 'base64');
    const uploaded = await api(`/api/incidents/${id}/photos`, one, 'POST', { filename: 'hien-truong.png', mime_type: 'image/png', data_base64: png.toString('base64') });
    assert.equal(uploaded.status, 200);
    const photoId = uploaded.data.incident.photos[0].id;
    assert.equal((await fetch(`${base}/api/incidents/${id}/photos/${photoId}`, { headers: { Authorization: `Bearer ${one}` } })).status, 200);
    assert.equal((await fetch(`${base}/api/incidents/${id}/photos/${photoId}`, { headers: { Authorization: `Bearer ${two}` } })).status, 404);
    assert.ok(uploaded.data.incident.notifications.some(entry => entry.to === 'one' && entry.action === 'clear_scene'));
    const released = await api(`/api/incidents/${id}/release`, boss, 'POST', {});
    assert.equal(released.data.incident.status, 'closed');
    // Mở khóa xong AGV-02 rảnh hoặc đã nhận ngay việc đang chờ, không còn bảo trì/sự cố.
    assert.ok(['idle', 'working'].includes((await api('/api/sandbox/state', boss)).data.agvs.find(row => row.agv_id === 'AGV-02').operating_state));
    server.kill(); await new Promise(resolve => server.once('exit', resolve));
    await start();
    const bossAgain = await login('boss');
    const restored = await api('/api/sandbox/join', bossAgain, 'POST', { incident_id: id });
    assert.ok(['idle', 'working'].includes(restored.data.agvs.find(row => row.agv_id === 'AGV-02').operating_state));
    const closedAlert = restored.data.alerts_recent.find(item => item.id === simAlert.id);
    assert.equal(closedAlert?.status, 'cleared');
    assert.equal(closedAlert.acknowledged_by, 'one');
    const reset = await api('/api/sandbox/control', bossAgain, 'POST', { action: 'reset' });
    assert.equal(reset.data.incident_stage, null);
    assert.equal(reset.data.feed.sample_elapsed_s, 0);
    await api('/api/sandbox/control', bossAgain, 'POST', { action: 'speed', speed: 32 });
    await api('/api/sandbox/control', bossAgain, 'POST', { action: 'start' });
    await pause(FAULT_S / 32 * 1000 + 1200);
    const replay = (await api('/api/sandbox/state', bossAgain)).data;
    assert.equal(replay.feed.mode, 'running', 'sự cố không làm dừng phiên');
    assert.ok(replay.feed.sample_elapsed_s >= FAULT_S);
    assert.deepEqual(replay.traffic.blocked_edges, ['E-015']);
    const replayAlert = replay.alerts.find(item => item.type === 'shelf_collision');
    assert.notEqual(replayAlert.id, simAlert.id);
    assert.equal(replayAlert.acknowledged_at, null);
    assert.equal((await fetch(`${base}/api/incidents/${id}/photos/${photoId}`, { headers: { Authorization: `Bearer ${bossAgain}` } })).status, 200);
  } finally {
    server?.kill();
    const root = path.resolve(os.tmpdir()) + path.sep, target = path.resolve(dir);
    if (target.startsWith(root) && path.basename(target).startsWith('agv-sandbox-')) fs.rmSync(target, { recursive: true, force: true });
  }
});
