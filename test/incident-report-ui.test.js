const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup({ refreshFails = false, incidents = [] } = {}) {
  const node = () => ({
    value: '', textContent: '', dataset: {}, classList: { toggle() {} },
    append() {}, after() {}, closest() { return this; },
    replaceChildren(first) { this.replacements = (this.replacements || 0) + 1; if (first?.value) this.value = first.value; },
    addEventListener(type, handler) { this[type] = handler; }
  });
  const nodes = new Map();
  const get = key => {
    if (!nodes.has(key)) nodes.set(key, node());
    return nodes.get(key);
  };
  const form = get('#incidentReportForm');
  const description = node(), button = node();
  form.querySelector = selector => selector.startsWith('button') ? button : description;
  form.reset = () => { description.value = ''; };
  description.value = 'AGV va vào kệ D khi chở hàng.';
  const requests = [];
  let signedIn = false, reply, deferState = false;
  const pendingStates = [];
  const poses = [], frames = new Map(); let frameId = 0;
  const window = { WarehouseMap: { getData() { return {}; }, updateSimulationTelemetry(rows) { poses.push(rows); },
    updateSimulationBlockedEdges() {}, updateSimulationRoutes() {} } };
  const snapshot = { agvs: [], events: [], feed: { mode: 'paused', sample_elapsed_s: 40 }, session_id: 'test',
    scenario: 'shelf_collision', incident_stage: 'pending_confirmation' };
  const fetch = async (url, options) => {
    requests.push([url, options.method || 'GET']);
    if (options.method === 'POST') return new Promise(resolve => { reply = resolve; });
    if (url === '/api/sandbox/state' && deferState) {
      const saved = structuredClone(snapshot);
      return new Promise(resolve => pendingStates.push(() => resolve({ ok: true, json: async () => saved })));
    }
    if (refreshFails) throw new Error('Mất kết nối');
    return { ok: true, json: async () => url === '/api/incidents' ? { incidents } : snapshot };
  };
  const document = { querySelector: get, createElement: node, activeElement: null };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/client/scripts/fault-scenario-selection.js'), 'utf8'), {
    document, window, fetch, setInterval() {},
    requestAnimationFrame(callback) { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame(id) { frames.delete(id); },
    sessionStorage: { getItem: () => signedIn ? 'test' : null },
    Option: class { constructor(label, value) { this.value = value; } },
  });
  signedIn = true;
  return { requests, description, button, message: get('#incidentMessage'), poses,
    deferState() { deferState = true; },
    respondState() { pendingStates.shift()(); },
    frame(time) { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback(time)); },
    snapshot, get, document, load: window.SandboxPlayback.load, refreshIncidents: window.SandboxPlayback.refreshIncidents,
    submit() {
      const event = { currentTarget: form, preventDefault() {} };
      const result = form.submit(event);
      event.currentTarget = null; // Trình duyệt kết thúc phân phối sự kiện trước khi fetch trả về.
      return result;
    },
    respond(ok, data) { reply({ ok, json: async () => data }); } };
}

test('mô phỏng vẽ theo các điểm rẽ trung gian, không nối tắt qua góc giữa hai bản tin', async () => {
  const ui = setup();
  ui.snapshot.feed = { mode: 'running', sample_elapsed_s: 0 };
  ui.snapshot.agvs = [{ agv_id: 'AGV-01', x_m: 0, y_m: 0, heading_deg: 0 }];
  ui.snapshot.trail = [{ t: 0, p: [['AGV-01', 0, 0, 0]] }];
  await ui.load();
  ui.snapshot.feed.sample_elapsed_s = 2;
  ui.snapshot.agvs = [{ agv_id: 'AGV-01', x_m: 1, y_m: 1, heading_deg: 270 }];
  ui.snapshot.trail.push({ t: 1, p: [['AGV-01', 1, 0, 270]] }, { t: 2, p: [['AGV-01', 1, 1, 270]] });
  await ui.load();
  ui.frame(0); ui.frame(500);
  assert.equal(ui.poses.at(-1)[0].x_m, .5);
  assert.equal(ui.poses.at(-1)[0].y_m, 0);
  assert.equal(ui.poses.at(-1)[0].heading_deg, 0);
  ui.frame(1500);
  assert.equal(ui.poses.at(-1)[0].x_m, 1);
  assert.equal(ui.poses.at(-1)[0].y_m, .5);
  assert.equal(ui.poses.at(-1)[0].heading_deg, 270);
});

test('đặt lại đưa xe về ngay và bỏ phản hồi polling cũ đến muộn', async () => {
  const ui = setup();
  ui.snapshot.feed = { mode: 'finished', sample_elapsed_s: 796 };
  ui.snapshot.incident_stage = 'closed';
  ui.snapshot.agvs = [{ agv_id: 'AGV-05', x_m: 51.787, y_m: 25.84, heading_deg: 180 }];
  await ui.load();
  ui.deferState();
  const stalePoll = ui.load();
  const resetting = ui.get('#resetSimulation').click();
  const reset = { ...structuredClone(ui.snapshot), history_run_id: null, incident_stage: null,
    feed: { mode: 'paused', sample_elapsed_s: 0 },
    agvs: [{ agv_id: 'AGV-05', x_m: 139.758, y_m: 6.08, heading_deg: 90 }],
    trail: [{ t: 0, p: [['AGV-05', 139.758, 6.08, 90]] }] };
  ui.respond(true, reset); await resetting;
  assert.equal(ui.poses.at(-1)[0].x_m, 139.758);
  ui.respondState(); await stalePoll;
  assert.equal(ui.poses.at(-1)[0].x_m, 139.758, 'polling cũ không được đưa xe trở lại cuối phiên');
  assert.equal(ui.get('#runSimulation').textContent.includes('Phát lại'), false);
});

test('đặt lại hủy hoạt ảnh đang chạy, chặn bấm lặp và lần chạy mới không lấy vệt cũ', async () => {
  const ui = setup();
  ui.snapshot.incident_stage = null;
  ui.snapshot.feed = { mode: 'running', sample_elapsed_s: 100 };
  ui.snapshot.agvs = [{ agv_id: 'AGV-05', x_m: 20, y_m: 6, heading_deg: 0 }];
  ui.snapshot.trail = [{ t: 100, p: [['AGV-05', 20, 6, 0]] }];
  await ui.load();
  ui.snapshot.feed.sample_elapsed_s = 102;
  ui.snapshot.trail.push({ t: 102, p: [['AGV-05', 22, 6, 0]] });
  await ui.load(); ui.frame(0); ui.frame(500);
  const resetting = ui.get('#resetSimulation').click();
  assert.equal(ui.get('#resetSimulation').disabled, true);
  await ui.get('#resetSimulation').click();
  assert.equal(ui.requests.filter(([url, method]) => url === '/api/sandbox/control' && method === 'POST').length, 1);
  const reset = { ...structuredClone(ui.snapshot), history_run_id: null, feed: { mode: 'paused', sample_elapsed_s: 0 },
    agvs: [{ agv_id: 'AGV-05', x_m: 139.758, y_m: 6.08, heading_deg: 90 }],
    trail: [{ t: 0, p: [['AGV-05', 139.758, 6.08, 90]] }] };
  ui.respond(true, reset); await resetting; ui.frame(1500);
  assert.equal(ui.poses.at(-1)[0].x_m, 139.758);
  const starting = ui.get('#runSimulation').click();
  ui.respond(true, { ...reset, history_run_id: 'new-run', feed: { mode: 'running', sample_elapsed_s: 0 } });
  await starting;
  assert.equal(ui.poses.at(-1)[0].x_m, 139.758);
});

test('máy chủ từ chối đặt lại thì giữ vị trí, hiển thị lỗi và không báo thành công', async () => {
  const ui = setup();
  ui.snapshot.incident_stage = null;
  ui.snapshot.agvs = [{ agv_id: 'AGV-05', x_m: 51.787, y_m: 25.84, heading_deg: 180 }];
  await ui.load();
  const resetting = ui.get('#resetSimulation').click();
  ui.respond(false, { error: 'Cần đóng sự cố trước khi đặt lại.' });
  await resetting;
  assert.equal(ui.poses.at(-1)[0].x_m, 51.787);
  assert.equal(ui.message.textContent, 'Cần đóng sự cố trước khi đặt lại.');
  assert.equal(ui.get('#resetSimulation').disabled, false);
});

test('incident polling preserves an operator draft and leaves an unchanged list in place', async () => {
  const incidents = [{ id: 'INC-CARGO', fault_code: 'CARGO_DROPPED', fault_name: 'AGV rớt hàng',
    status: 'closed', cargo: { state: 'recovered', weight_kg: 120, recovered_weight_kg: 120, location: 'D-03' } }];
  const ui = setup({ incidents });
  const list = ui.get('#incidentList');
  assert.equal(await ui.refreshIncidents(), true);
  assert.equal(list.replacements, 1);
  await ui.refreshIncidents({ background: true });
  assert.equal(list.replacements, 1);
  const checking = ui.refreshIncidents({ background: true });
  incidents[0].description = 'Mô tả mới từ phiên khác.';
  ui.document.activeElement = { closest: selector => selector === '#incidentList' ? list : null };
  await checking;
  assert.equal(list.replacements, 1);
  ui.document.activeElement = null;
  await ui.refreshIncidents({ background: true });
  assert.equal(list.replacements, 2);
});

test('tải lại đồng bộ kịch bản, giữ lựa chọn đang xem và cho đặt lại sau khi đóng', async () => {
  const ui = setup();
  const select = ui.get('#scenario'), reset = ui.get('#resetSimulation');
  await ui.load();
  assert.equal(select.value, 'shelf_collision');
  assert.equal(reset.disabled, true);
  select.value = 'basic';
  select.change();
  await ui.load();
  assert.equal(select.value, 'basic');
  select.value = 'shelf_collision';
  select.change();
  ui.snapshot.incident_stage = 'closed';
  await ui.load();
  assert.equal(reset.disabled, false);
  assert.doesNotMatch(ui.get('#simulationStatus').textContent, /dừng tại kệ/);
});

test('gửi thành công vẫn xóa biểu mẫu và cập nhật phiên sau khi sự kiện submit đã kết thúc', async () => {
  const ui = setup();
  const sent = ui.submit();
  ui.respond(true, { incident: { id: 'INC-TEST' } });
  await sent;
  assert.match(ui.message.textContent, /Đã gửi biên bản INC-TEST/);
  assert.equal(ui.description.value, '');
  assert.equal(ui.button.disabled, false);
  assert.ok(ui.requests.some(([url, method]) => url === '/api/incidents' && method === 'GET'));
  assert.ok(ui.requests.some(([url]) => url === '/api/sandbox/state'));
});

test('lỗi tải lại sau khi gửi vẫn giữ mã biên bản đã lưu', async () => {
  const ui = setup({ refreshFails: true });
  const sent = ui.submit();
  ui.respond(true, { incident: { id: 'INC-TEST' } });
  await sent;
  assert.match(ui.message.textContent, /Đã gửi biên bản INC-TEST.*tải lại trang/);
  assert.equal(ui.description.value, '');
  assert.equal(ui.button.disabled, false);
});

test('chặn gửi lặp khi đang chờ, giữ mô tả và cho thử lại khi máy chủ từ chối', async () => {
  const ui = setup();
  const sent = ui.submit();
  assert.equal(ui.button.disabled, true);
  await ui.submit();
  assert.equal(ui.requests.length, 1);
  ui.respond(false, { error: 'Chưa có va chạm kệ.' });
  await sent;
  assert.equal(ui.message.textContent, 'Chưa có va chạm kệ.');
  assert.match(ui.description.value, /AGV va vào kệ D/);
  assert.equal(ui.button.disabled, false);
  ui.snapshot.incident_stage = null;
  ui.snapshot.alerts = [{ id: 'ALT-D', type: 'shelf_collision', status: 'active', severity: 'critical',
    title: 'AGV-02 đã va vào kệ D', agv_ids: ['AGV-02'], acknowledged_at: '2026-12-01T02:00:40Z' }];
  await ui.load();
  assert.match(ui.message.textContent, /có thể gửi biên bản/);
  assert.match(ui.description.value, /AGV va vào kệ D/);
  const retry = ui.submit();
  ui.respond(true, { incident: { id: 'INC-RETRY' } });
  await retry;
  assert.match(ui.message.textContent, /Đã gửi biên bản INC-RETRY/);
  assert.equal(ui.description.value, '');
});
