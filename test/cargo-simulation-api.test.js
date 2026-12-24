const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
// AGV xuất phát từ trạm: AGV-02 lấy xong hàng ở LOADED_S và rớt hàng ở FAULT_S (đọc từ manifest).
const FAULT_S = JSON.parse(fs.readFileSync(path.resolve(__dirname,
  '../data/agv/fault-scenarios/cargo_dropped-runtime/manifest.json'), 'utf8')).fault_at_s;
const LOADED_S = FAULT_S - 30;

test('rớt hàng: nhân viên gửi sự cố thì lưu sự cố; 3 giây sau hàng được xếp lại, mở đường, AGV chạy tiếp nhiệm vụ', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-api-'));
  const salt = crypto.randomBytes(16).toString('hex');
  const accounts = ['admin', 'member'].map(role => ({
    username: role + 'test', fullName: role, role, salt,
    hash: crypto.scryptSync('123', salt, 64).toString('hex')
  }));
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ accounts, pending: [] }));
  const port = 49000 + crypto.randomInt(1000);
  const env = { ...process.env, PORT: String(port),
    AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'), AGV_TASKS_FILE: path.join(dir, 'tasks.json'),
    AGV_INCIDENT_FILE: path.join(dir, 'incidents.json'), AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl'),
    AGV_DISPATCH_FILE: path.join(dir, 'dispatch.json'), AGV_SIMULATION_HISTORY_FILE: path.join(dir, 'sim.jsonl') };
  const start = () => spawn(process.execPath, ['src/server/server.js'], { cwd: path.resolve(__dirname, '..'),
    windowsHide: true, stdio: 'ignore', env });
  let server = start();
  async function stop() {
    if (server.exitCode !== null || server.signalCode !== null) return;
    const exit = once(server, 'exit');
    server.kill();
    await exit;
  }
  t.after(async () => {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  let token;
  async function api(url, body, status = 200) {
    const response = await fetch(base + url, { method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const data = await response.json();
    assert.equal(response.status, status, data.error);
    return data;
  }
  async function login() {
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(base)).ok) break; } catch {}
      if (server.exitCode !== null || i === 99) throw Error('Máy chủ thử không khởi động được');
      await delay(50);
    }
    token = (await api('/api/login', { username: 'admintest', password: '123' })).token;
  }
  const control = (action, extra = {}) => api('/api/sandbox/control', { action, ...extra });
  const stateNow = () => api('/api/sandbox/state');
  const seek = async (second) => {
    const deadline = Date.now() + (second + 64) * 1000 / 32;
    for (;;) {
      const snapshot = await stateNow();
      if (snapshot.feed.sample_elapsed_s >= second) return snapshot;
      assert.ok(Date.now() < deadline, `Chưa đến giây ${second}, đang ở ${snapshot.feed.sample_elapsed_s}`);
      await delay(snapshot.feed.sample_elapsed_s < second - 96 ? 2000 : 40);
    }
  };
  const agv02 = state => state.agvs.find(row => row.agv_id === 'AGV-02');
  await login();
  await api('/api/sandbox/select', { id: 'cargo_dropped' });
  await api('/api/incidents', { description: 'Báo cáo thủ công khi chưa xảy ra sự cố.' }, 409);
  await control('speed', { speed: 32 });
  await control('start');
  const pickup = await seek(LOADED_S);
  assert.equal(agv02(pickup).payload_kg, 120);
  const pausedPickup = await control('pause');
  await stop();
  server = start();
  await login();
  const restoredPickup = await stateNow();
  assert.equal(restoredPickup.history_run_id, pickup.history_run_id);
  assert.equal(restoredPickup.feed.sample_elapsed_s, pausedPickup.feed.sample_elapsed_s);
  assert.equal(restoredPickup.feed.speed, 32);
  await control('start');

  // Rớt hàng: số tải về 0 khi chưa tới dock, cảnh báo, AGV dừng; chưa có hồ sơ nào cho tới khi nhân viên gửi sự cố.
  const state = await seek(FAULT_S);
  assert.equal(state.feed.mode, 'running', 'rớt hàng không làm dừng phiên');
  assert.equal(state.incident_stage, null);
  assert.equal(agv02(state).payload_kg, 0);
  assert.equal(agv02(state).fault_code, 'CARGO_DROPPED');
  assert.deepEqual(state.traffic.blocked_edges, ['E-015']);
  const alert = state.alerts.find(row => row.type === 'cargo_dropped');
  assert.equal(alert.severity, 'critical');
  assert.equal(alert.details.confirmed, true);
  assert.equal(alert.details.current_edge_id, 'E-015');
  assert.equal((await api('/api/incidents')).incidents.length, 0, 'rớt hàng không tự lập hồ sơ');
  await api(`/api/sandbox/alerts/${alert.id}/ack`, {});

  // Nhân viên gửi sự cố: hồ sơ được lưu; xe vẫn chờ 3 giây rồi hàng được xếp lại.
  const submitted = (await api('/api/incidents', { description: 'AGV-02 làm rơi 120 kg hàng trên E-015.',
    cargo_condition: 'Hàng còn nguyên trên mặt đường.' }, 201)).incident;
  assert.equal(submitted.fault_code, 'CARGO_DROPPED');
  assert.equal(submitted.status, 'pending_confirmation');
  assert.equal(submitted.cargo.weight_kg, 120);
  assert.equal(submitted.scene_report.description, 'AGV-02 làm rơi 120 kg hàng trên E-015.');
  assert.equal(submitted.history_run_id, state.history_run_id);
  assert.ok(submitted.alert_ids.includes(alert.id));
  await api('/api/incidents', { description: 'Gửi lần hai.' }, 409);
  let reloaded;
  for (let i = 0; i < 400; i++) { reloaded = await stateNow(); if (reloaded.cargo_reload) break; await delay(40); }
  assert.ok(reloaded.cargo_reload, 'sau 3 giây mô phỏng hàng được xếp lại');
  assert.equal(agv02(reloaded).payload_kg, 120, 'AGV ghi nhận đủ tải');
  assert.equal(agv02(reloaded).fault_code, null);
  assert.deepEqual(reloaded.traffic.blocked_edges, []);
  assert.equal(reloaded.cargo_reload.task_id, 'SIM-TASK-102');
  assert.equal(reloaded.incident_stage, 'closed');
  assert.ok(reloaded.sim_tasks.find(task => task.task_id === 'SIM-TASK-102').status === 'resumed' ||
    reloaded.sim_tasks.find(task => task.task_id === 'SIM-TASK-102').status === 'completed');
  const [incident] = (await api('/api/incidents')).incidents;
  assert.equal(incident.id, submitted.id);
  assert.equal(incident.status, 'closed');
  assert.equal(incident.closed_by, 'system');
  assert.equal(incident.cargo.state, 'recovered');
  assert.equal(incident.cargo.reloaded_on_agv, true);
  assert.equal(incident.task.disposition, 'resumed_after_reload');
  assert.ok(incident.zone.reopened_at);

  // AGV giao nốt nhiệm vụ.
  const done = await seek(380);
  assert.equal(done.sim_tasks.find(task => task.task_id === 'SIM-TASK-102').status, 'completed');
  await control('pause');
  const history = (category, runId = state.history_run_id) => api(`/api/simulation-history?session_id=${state.session_id}&history_run_id=${runId}&category=${category}&page_size=5000`);
  // Lịch sử trả về mới nhất trước; đảo lại để đọc theo thời gian.
  const events = (await history('event')).items.filter(row => row.agv_id === 'AGV-02').map(row => row.details.event_type).reverse();
  for (const event of ['loading_completed', 'fault_detected', 'task_interrupted', 'cargo_reloaded', 'task_resumed', 'unloading_completed', 'task_completed'])
    assert.ok(events.includes(event), event);
  assert.ok(events.indexOf('task_interrupted') < events.indexOf('task_resumed'));
  const incidentActions = (await history('incident')).items.map(row => row.action);
  for (const action of ['reported', 'cargo_reloaded', 'cargo_recovered', 'close']) assert.ok(incidentActions.includes(action), action);
  assert.deepEqual((await history('alert')).items.filter(row => row.details.alert_id === alert.id).map(row => row.action).reverse(),
    ['opened', 'acknowledged', 'linked', 'cleared']);
  assert.ok((await history('route')).items.some(row => row.action === 'unblocked'));
  assert.ok((await history('matching')).items.some(row => row.action === 'task_resumed' && row.task_id === 'SIM-TASK-102'));
  assert.equal(fs.existsSync(env.AGV_TASKS_FILE), false);

  // Khởi động lại máy chủ: vào lại phiên từ hồ sơ sự cố vẫn thấy xe đã chạy tiếp, đường đã mở.
  const beforeRestart = await stateNow();
  await stop();
  server = start();
  await login();
  const restored = await api('/api/sandbox/join', { incident_id: incident.id });
  assert.equal(restored.scenario, 'cargo_dropped');
  assert.equal(restored.incident_stage, 'closed');
  assert.deepEqual(restored.traffic.blocked_edges, []);
  assert.equal(restored.feed.elapsed_ms, beforeRestart.feed.elapsed_ms);
  assert.deepEqual([agv02(restored).x_m, agv02(restored).y_m], [agv02(beforeRestart).x_m, agv02(beforeRestart).y_m]);
  assert.equal(restored.sim_tasks.find(task => task.task_id === 'SIM-TASK-102').status, 'completed');

  // Phát lại lần mới: cảnh báo, hồ sơ và lịch sử của lần mới tách khỏi lần cũ.
  const replayStarted = await control('replay');
  assert.equal(replayStarted.session_id, state.session_id);
  assert.notEqual(replayStarted.history_run_id, state.history_run_id);
  const replay = await seek(FAULT_S);
  assert.notEqual(replay.alerts.find(row => row.type === 'cargo_dropped').id, alert.id);
  assert.equal(replay.incident_stage, null);
  assert.ok(replay.alerts_recent.every(row => row.id !== alert.id), 'bảng cảnh báo lần mới không chứa cảnh báo đã đóng của lần cũ');
  const next = (await api('/api/incidents', { description: 'Rớt hàng lần chạy lại.' }, 201)).incident;
  assert.notEqual(next.history_run_id, incident.history_run_id);
  assert.equal((await api('/api/incidents')).incidents.length, 2);
  await api('/api/sandbox/join', { incident_id: incident.id }, 409);

  // Nhánh forklift: đóng hồ sơ lần trước, phát lại rồi chọn forklift.
  await seek(FAULT_S + 16);
  await control('replay');
  await seek(FAULT_S);
  await api('/api/incidents', { description: 'Sai cách xử lý.', cargo_handling: 'drone' }, 400);
  const lift = (await api('/api/incidents', { description: 'Thùng vỡ đai, không xếp lại được.', cargo_handling: 'forklift' }, 201)).incident;
  assert.deepEqual([lift.status, lift.cargo_handling, lift.confirmed_by, lift.cargo.state], ['confirmed', 'forklift', 'admintest', 'on_floor']);
  assert.ok(lift.zone.confirmed_at);
  for (const action of ['inspect', 'close']) await api(`/api/incidents/${lift.id}/${action}`, { note: 'Luồng cũ' }, 409);
  await api(`/api/incidents/${lift.id}/release`, {}, 409);
  // Khởi động lại giữa chừng vẫn giữ nhánh forklift.
  await control('pause');
  await stop();
  server = start();
  await login();
  assert.equal((await stateNow()).cargo_forklift.dock_node_id, 'D2-01');
  await control('start');
  let delivered;
  for (let i = 0; i < 600; i++) { delivered = await stateNow(); if (delivered.cargo_forklift?.delivered) break; await delay(40); }
  assert.ok(delivered.cargo_forklift.delivered);
  assert.deepEqual(delivered.traffic.blocked_edges, []);
  const find = async () => (await api('/api/incidents')).incidents.find(item => item.id === lift.id);
  const stored = await find();
  assert.deepEqual([stored.status, stored.cargo.state, stored.task.disposition], ['confirmed', 'recovered', 'completed_by_forklift']);
  assert.ok(stored.agv_returned_at && stored.zone.reopened_at);
  assert.equal((await api(`/api/incidents/${lift.id}/release`, { note: 'Đã sửa cơ cấu giữ hàng.' })).incident.status, 'closed');
  const released = await stateNow();
  assert.equal(released.incident_stage, 'closed');
  assert.equal(agv02(released).operating_state, 'idle');
  const actions = (await history('incident', lift.history_run_id)).items.map(row => row.action);
  for (const action of ['reported', 'agv_returned', 'cargo_returned', 'road_reopened', 'release']) assert.ok(actions.includes(action), action);
  token = (await api('/api/login', { username: 'membertest', password: '123' })).token;
  await api('/api/sandbox/join', { incident_id: next.id }, 404);
});
