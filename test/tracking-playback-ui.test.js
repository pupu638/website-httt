const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('tracking marks stale positions and formats routes with optional ETA', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/client/scripts/tracking-playback.js'), 'utf8');
  const createNode = tagName => ({ tagName, children: [], className: '', textContent: '',
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    addEventListener() {} });
  const fleet = createNode('div'), overviewFleet = createNode('div'), heading = createNode('div');
  const alertList = createNode('div'), alertCount = createNode('b');
  const view = () => { const classes = new Set(); return { classList: {
    toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
    contains(name) { return classes.has(name); }
  } }; };
  const trackingView = view(), overviewView = view();
  const elements = { '#trackingFleet': fleet, '#fleetList': overviewFleet, '#trackingAlerts': alertList,
    '#trackingAlertCount': alertCount, '#view-tracking .heading-status': heading,
    '#view-tracking': trackingView, '#view-overview': overviewView };
  const document = { querySelector: selector => elements[selector] || null,
    querySelectorAll: () => [], createElement: createNode };
  const poses = [], markedAlerts = [];
  const window = { WarehouseMap: { updateAgvTelemetry: rows => poses.push(rows),
    updateAgvAlerts: rows => markedAlerts.push(rows), updateActiveRoutes() {} } };
  let signedIn = false;
  const snapshot = (x, route = {}) => ({ generated_at: '2026-12-11T10:00:00.000Z',
    feed: { mode: 'paused', sample_elapsed_s: 10, duration_s: 60, interval_s: 2 }, routes: [], events: [],
    agvs: [{ agv_id: 'AGV-01', x_m: x, y_m: 20, heading_deg: 0, battery_soc_pct: 80,
      operating_state: 'working', task_id: 'T-1', connection: { status: 'online', last_seen_at: '2026-12-11T10:00:00.000Z' }, ...route }] });
  const alertSnapshot = snapshot(10, { route_remaining_m: 5 });
  alertSnapshot.alerts = [{ id: 'ALT-1', type: 'rack_proximity', title: 'Nguy cơ va kệ RACK-A',
    severity: 'warning', agv_ids: ['AGV-01'], rack_id: 'RACK-A',
    details: { clearance_m: 0.4, predicted_clearance_m: 0.1 }, started_at: '2026-12-11T10:00:00.000Z' }];
  const replies = [new Error('No initial data'), alertSnapshot,
    new Error('Network down'), snapshot(12, { route_remaining_m: 7, route_eta_s: 35 }),
    snapshot(13, { route_remaining_m: 'invalid', route_eta_s: 35 }),
    { ...snapshot(99, { connection: { status: 'offline', last_seen_at: '2026-12-11T10:00:00.000Z' } }), alerts: [
      { id: 'ALT-2', type: 'position_anomaly', title: 'Vị trí hoặc tuyến AGV-01 bất thường',
        severity: 'warning', agv_ids: ['AGV-01'], details: { reasons: ['Tọa độ nằm ngoài D3.'] },
        started_at: '2026-12-11T10:00:00.000Z' },
      { id: 'ALT-3', type: 'battery_reserve', title: 'Pin không đủ chuyến đi',
        severity: 'warning', agv_ids: ['AGV-01'], details: { current_soc_pct: 22,
          after_return_pct: 17, reserve_pct: 20 }, started_at: '2026-12-11T10:00:00.000Z' },
      { id: 'ALT-4', type: 'task_link_loss', title: 'Mất liên lạc',
        severity: 'critical', agv_ids: ['AGV-01'], task_id: 'T-1',
        details: { connection: 'offline', data_age_s: 11 }, started_at: '2026-12-11T10:00:00.000Z' }
    ] }];
  const fetch = async () => {
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return { ok: true, json: async () => next };
  };
  vm.runInNewContext(source, { document, window, fetch, sessionStorage: { getItem: () => signedIn ? 'token' : null },
    setInterval() {}, requestAnimationFrame() {}, cancelAnimationFrame() {}, performance: { now: () => 0 } });
  signedIn = true;

  await window.AgvPlayback.reload();
  assert.equal(fleet.children[0].textContent, 'Chưa có dữ liệu telemetry AGV.');
  assert.equal(trackingView.classList.contains('telemetry-unavailable'), true);

  await window.AgvPlayback.reload();
  assert.equal(poses.at(-1)[0].connection.status, 'online');
  assert.equal(fleet.children[0].children[2].textContent, 'Đang hoạt động');
  const detail = () => fleet.children[0].children[1].children[1].textContent;
  assert.match(detail(), /còn 5 m/);
  assert.doesNotMatch(detail(), /NaN|~/);
  assert.equal(alertCount.textContent, '1 cảnh báo đang xảy ra');
  assert.match(alertList.children[0].children[1].textContent, /khoảng hở 0.4 m/);
  assert.equal(alertList.children[0].children[3].textContent, 'Đã xem');
  assert.equal(markedAlerts.at(-1)[0].id, 'ALT-1');
  assert.equal(trackingView.classList.contains('telemetry-unavailable'), false);

  await window.AgvPlayback.reload();
  assert.equal(poses.at(-1)[0].connection.status, 'unknown');
  assert.equal(poses.at(-1)[0].x_m, 10, 'the last verified position remains visible');
  assert.match(fleet.children[0].className, /link-down/);
  assert.equal(fleet.children[0].children[2].textContent, 'Chưa cập nhật');
  assert.match(heading.textContent, /dữ liệu cuối/);
  assert.equal(trackingView.classList.contains('telemetry-unavailable'), true);
  assert.equal(alertCount.textContent, '1 cảnh báo từ dữ liệu cuối');
  assert.match(alertList.children[0].textContent, /chưa xác nhận còn xảy ra/);
  assert.match(alertList.children[1].className, /telemetry-stale/);
  assert.equal(alertList.children[1].children[3].disabled, true);

  await window.AgvPlayback.reload();
  assert.equal(poses.at(-1)[0].connection.status, 'online');
  assert.equal(poses.at(-1)[0].x_m, 12);
  assert.equal(fleet.children[0].children[2].textContent, 'Đang hoạt động');
  assert.match(detail(), /còn 7 m \(~00:35\)/);
  assert.doesNotMatch(heading.textContent, /Không cập nhật được/);
  assert.equal(trackingView.classList.contains('telemetry-unavailable'), false);
  assert.equal(alertCount.textContent, '0 cảnh báo đang xảy ra');

  await window.AgvPlayback.reload();
  assert.doesNotMatch(detail(), /NaN|còn/);

  await window.AgvPlayback.reload();
  assert.equal(poses.at(-1).length, 0, 'unverified coordinates must not reach the map');
  assert.equal(alertCount.textContent, '3 cảnh báo đang xảy ra');
  assert.match(alertList.children[0].children[1].textContent, /ngoài D3/);
  assert.match(alertList.children[1].children[1].textContent, /17%/);
  assert.match(alertList.children[2].children[1].textContent, /mất kết nối 11 giây/);
});
