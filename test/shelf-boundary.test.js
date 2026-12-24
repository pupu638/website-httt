const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
const { createSandbox } = require('../src/server/scenario-sandbox');
const { createSimulationHistory } = require('../src/server/simulation-history');
const { vehiclePolygon, polygonDistance } = require('../src/server/alert-geometry');
const map = require('../src/server/warehouse-store').loadCurrentMap();
const agvs = XLSX.utils.sheet_to_json(XLSX.readFile(path.resolve(__dirname, '../data/agv/agvs.xlsx')).Sheets.AGVs);
const configs = new Map(agvs.map(agv => [agv.agv_id, agv]));
function setup(options = {}) {
  let now = 0;
  const sandbox = createSandbox({ map, agvs, owner: 'boundary-test', now: () => now, ...options });
  sandbox.select('shelf_collision'); sandbox.control('start');
  return { sandbox, at(s) { now = s * 1000; return sandbox.current(); } };
}
const interpolate = (p, q, u) => ({ x_m: p[1] + (q[1] - p[1]) * u,
  y_m: p[2] + (q[2] - p[2]) * u, heading_deg: u === 1 ? q[3] : p[3] });
// Independent oracle: inspect the actual browser trail, including turns. Check samples between
// vertices AND the exact closest approach of the two centres, not just the telemetry endpoints.
function checkSegment(a, b) {
  for (let i = 0; i < a.p.length; i++) for (let j = i + 1; j < a.p.length; j++) {
    const p = a.p[i], q = b.p.find(row => row[0] === p[0]);
    const r = a.p[j], s = b.p.find(row => row[0] === r[0]);
    const x = p[1] - r[1], y = p[2] - r[2];
    const dx = q[1] - p[1] - s[1] + r[1], dy = q[2] - p[2] - s[2] + r[2];
    const closest = dx * dx + dy * dy ? Math.max(0, Math.min(1, -(x * dx + y * dy) / (dx * dx + dy * dy))) : 0;
    for (const u of [0, .25, .5, .75, 1, closest]) {
      const gap = polygonDistance(vehiclePolygon(interpolate(p, q, u), configs.get(p[0])),
        vehiclePolygon(interpolate(r, s, u), configs.get(r[0])));
      assert.ok(gap > 0.01, `${p[0]}/${r[0]} intersect at ${a.t + (b.t - a.t) * u}s (gap ${gap})`);
    }
  }
}
function verifyTrail(snapshot, since) {
  const points = snapshot.trail.filter(point => point.t >= since);
  assert.ok(points.length && points[0].t <= since, 'trail must contain the entire interval being checked');
  for (let i = 1; i < points.length; i++) checkSegment(points[i - 1], points[i]);
}

for (const reportS of [252, 262, 300, 600, 1000]) test(`va kệ báo ở giây ${reportS}: không xuyên xe trên toàn bộ quỹ đạo, cả 10 việc hoàn thành`, () => {
  const { sandbox, at } = setup();
  let last = at(0), returned = null, delayed = false;
  for (let s = 2; s <= 2200; s += 2) {
    let snapshot = at(s);
    verifyTrail(snapshot, last.feed.sample_elapsed_s);
    if (s === reportS) snapshot = sandbox.setStage('pending_confirmation');
    if (s === reportS + 2) snapshot = sandbox.setStage('confirmed', true, null, { reopened: true });
    if (s === reportS + 4) snapshot = sandbox.setStage('closed', true);
    const recovery = snapshot.shelf_recovery;
    if (s >= reportS + 60 && !recovery) delayed = true;
    if (recovery && returned === null) {
      returned = recovery.returned_s;
      assert.equal(returned, snapshot.feed.sample_elapsed_s);
      const row = snapshot.agvs.find(row => row.agv_id === 'AGV-02'), station = map.nodes.find(node => node.id === 'P2');
      assert.ok(Math.hypot(row.x_m - station.x_m, row.y_m - station.y_m) < .001,
        'xe phải tới đúng trạm; sau đó có thể nhận nhiệm vụ mới ngay trong cùng nhịp');
    }
    if (s > reportS && !recovery) {
      assert.equal(snapshot.traffic.reassignment, null);
      assert.equal(snapshot.agvs.find(row => row.agv_id === 'AGV-02').operating_state, 'maintenance');
    }
    last = snapshot;
    if (snapshot.feed.mode === 'finished') break;
  }
  assert.equal(last.feed.mode, 'finished');
  assert.ok(last.sim_tasks.every(task => task.status === 'completed'));
  assert.ok(returned >= reportS + 60);
  if (reportS === 1000) assert.ok(delayed && returned > reportS + 60, 'tow must wait for existing corridor traffic');
});

test('tua nhanh, tạm dừng và khôi phục trong lúc chờ kéo không đổi vị trí hay mốc về trạm', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-boundary-'));
  try {
    const history = createSimulationHistory({ file: path.join(dir, 'history.jsonl') });
    const { sandbox, at } = setup({ history });
    at(1000); sandbox.setStage('pending_confirmation', false, null, { assessment: 'damaged' });
    at(1002); sandbox.setStage('confirmed', true, null, { reopened: true });
    at(1004); sandbox.setStage('closed', true);
    at(1060); const before = sandbox.control('pause');
    assert.equal(before.shelf_recovery, null);
    const restored = createSandbox({ map, agvs, owner: 'boundary-test', id: sandbox.id, history });
    const after = restored.restore({ status: 'closed', zoneConfirmed: true, scenario: 'shelf_collision',
      cargoStatus: { assessment: 'damaged', reopened: true } });
    const positions = state => state.agvs.map(row => [row.agv_id, row.x_m, row.y_m, row.operating_state]);
    assert.deepEqual(positions(after), positions(before));
    assert.equal(after.shelf_recovery, null);
    assert.deepEqual(after.sim_tasks, before.sim_tasks);
    assert.deepEqual(positions(at(1100)), positions(before), 'pause must freeze the tow');
    sandbox.control('speed', 16); sandbox.control('start');
    let last = sandbox.current();
    for (let real = 1102; real <= 1180; real += 2) {
      const snapshot = at(real); verifyTrail(snapshot, last.feed.sample_elapsed_s); last = snapshot;
    }
    assert.equal(last.sim_tasks.find(task => task.task_id === 'SIM-TASK-102').status, 'held');
    sandbox.replacementReady();
    for (let real = 1182; real <= 1260; real += 2) {
      const snapshot = at(real); verifyTrail(snapshot, last.feed.sample_elapsed_s); last = snapshot;
    }
    assert.ok(last.sim_tasks.every(task => task.status === 'completed'));
  } finally {
    const target = path.resolve(dir), base = path.resolve(os.tmpdir()) + path.sep;
    if (target.startsWith(base) && path.basename(target).startsWith('agv-boundary-')) fs.rmSync(target, { recursive: true, force: true });
  }
});
