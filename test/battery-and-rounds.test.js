const DEMO_PASSWORD = require('./support/demo-password');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const XLSX = require('xlsx');
const map = require('../data/warehouse/maps/warehouse-01.json');
const warehouse = require('../src/server/warehouse-store');
const taskStore = require('../src/server/task-store');
const matching = require('../src/server/matching-service');
const dynamic = require('../src/server/dynamic-simulation');
const batteryModel = require('../src/server/battery-model');

const workbook = XLSX.readFile('data/agv/agvs.xlsx');
const agvs = XLSX.utils.sheet_to_json(workbook.Sheets.AGVs, { defval: '', raw: true });
const now = Date.parse('2026-12-02T09:00:00+07:00');
const makeTasks = rows => {
  const result = taskStore.importRows(rows, map, now);
  assert.deepEqual(result.errors, []);
  return result.tasks;
};
const input = (id, from, to, weight = 100) => ({ task_id: id, start_point: from, destination: to, weight_kg: weight,
  requested_at: '2026-12-02T08:50:00+07:00', deadline_at: '2026-12-03T09:00:00+07:00' });

test('battery model predicts the energy the simulated AGV actually uses', () => {
  const agv = agvs[1], tasks = makeTasks([input('B-1', 'D-03', 'D2-02', 120)]);
  const station = map.stations.find(item => item.id === agv.charging_station_id);
  const proposal = matching.preview({ tasks, agvs: [agv], map, now,
    states: [{ agv_id: agv.agv_id, status: 'idle', current_node_id: station.node_id, battery_pct: 80 }] });
  const pair = proposal.pairs[0];
  assert.ok(pair, 'a feasible pair exists');
  const sample = { current_node_id: station.node_id, x_m: 0, y_m: 0, battery_energy_wh: agv.battery_capacity_wh * 0.8, battery_soc_pct: 80 };
  const node = map.nodes.find(item => item.id === station.node_id);
  Object.assign(sample, { x_m: node.x_m, y_m: node.y_m });
  const record = dynamic.buildRecord({ pair, task: tasks[0], agv, sample, map, elapsedS: 0, runId: 'TEST' });
  const used = record.start_battery_wh - dynamic.pose(record, record.finish_elapsed_s, map).battery_energy_wh;
  assert.ok(Math.abs(used - pair.estimated_energy_wh) / used < 0.02, `predicted ${pair.estimated_energy_wh} Wh, simulated ${used} Wh`);
  assert.ok(pair.soc_after_dropoff_pct > pair.remaining_battery_pct, 'returning to the charger costs more charge');
});

test('a heavier load costs more energy and a low battery is refused when the return trip would breach the reserve', () => {
  const agv = agvs[0];
  const empty = warehouse.estimateRoute(map, { from: 'P1', to: 'A-01', payload_kg: 0 }, agv);
  const light = warehouse.estimateRoute(map, { from: 'A-01', to: 'D1-01', payload_kg: 50 }, agv);
  const heavy = warehouse.estimateRoute(map, { from: 'A-01', to: 'D1-01', payload_kg: 450 }, agv);
  const back = warehouse.estimateRoute(map, { from: 'D1-01', to: 'P1', payload_kg: 0 }, agv);
  const trip = (loaded, socPct) => batteryModel.estimateTrip({ agv, empty, loaded, returnRoute: back, socPct });
  assert.ok(trip(heavy, 80).energy_total_wh > trip(light, 80).energy_total_wh);
  assert.equal(trip(light, 80).feasible, true);
  assert.equal(trip(light, 22).feasible, false);
});

test('equal distance: the fuller battery takes the longer job (rule 2)', () => {
  const [a, b] = agvs;
  const tasks = makeTasks([input('SHORT', 'A-01', 'A-04', 80), input('LONG', 'A-01', 'D2-03', 80)]);
  const states = [{ agv_id: a.agv_id, status: 'idle', current_node_id: 'P1', battery_pct: 50 },
    { agv_id: b.agv_id, status: 'idle', current_node_id: 'P1', battery_pct: 95 }];
  const result = matching.preview({ tasks, agvs: [a, b], map, states, now });
  const byTask = new Map(result.pairs.map(pair => [pair.task_id, pair]));
  assert.ok(byTask.get('LONG').delivery_distance_m > byTask.get('SHORT').delivery_distance_m);
  assert.equal(byTask.get('LONG').agv_id, b.agv_id, 'fuller battery gets the longer trip');
  assert.equal(byTask.get('SHORT').agv_id, a.agv_id);
  assert.ok(byTask.get('LONG').candidates.length === 2 && byTask.get('LONG').reason);
});

test('distance outranks battery: a much closer AGV wins even with less charge', () => {
  const [a, b] = agvs;
  const tasks = makeTasks([input('ONLY', 'E-05', 'D1-03', 80)]);
  const near = warehouse.estimateRoute(map, { from: 'P4', to: 'E-05' }, a).distance_m;
  const far = warehouse.estimateRoute(map, { from: 'P1', to: 'E-05' }, a).distance_m;
  const closer = near < far ? 'P4' : 'P1';
  const states = [{ agv_id: a.agv_id, status: 'idle', current_node_id: closer, battery_pct: 60 },
    { agv_id: b.agv_id, status: 'idle', current_node_id: closer === 'P4' ? 'P1' : 'P4', battery_pct: 95 }];
  const result = matching.preview({ tasks, agvs: [a, b], map, states, now });
  assert.equal(result.pairs[0].agv_id, a.agv_id);
});

async function freePort() {
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}

test('auto mode matches the first wave of five and leaves the rest waiting; AGVs finish at their own bays', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-rounds-test-'));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(dir, 'tasks.json'), '[]');
  fs.writeFileSync(path.join(dir, 'dispatches.json'), '{"revision":0,"records":[]}');
  const child = spawn(process.execPath, ['src/server/server.js'], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore',
    env: { ...process.env, PORT: String(port), AGV_TASKS_FILE: path.join(dir, 'tasks.json'),
      AGV_DISPATCH_FILE: path.join(dir, 'dispatches.json'), AGV_ACCOUNTS_FILE: path.join(dir, 'accounts.json'),
      AGV_ACTIVITY_FILE: path.join(dir, 'activity.jsonl') } });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let attempt = 0; attempt < 80; attempt++) {
    try { if ((await fetch(base)).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const login = await (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'phuong', password: DEMO_PASSWORD }) })).json();
  const call = async (endpoint, method = 'GET', body) => {
    const response = await fetch(base + endpoint, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
      body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  };
  const stamp = Date.now() - 600000;
  const fmt = instant => new Date(instant).toISOString();
  const spots = [['A-01', 'D1-01'], ['B-04', 'D2-01'], ['C-02', 'D1-02'], ['D-03', 'D2-02'], ['E-01', 'D1-03'], ['A-05', 'D2-03']];
  const rows = spots.map(([from, to], index) => ({ task_id: `W-${index + 1}`, start_point: from, destination: to, weight_kg: 60 + index * 10,
    requested_at: fmt(stamp), deadline_at: fmt(Date.now() + (index + 1) * 3600000) }));
  assert.equal((await call('/api/tasks/import', 'POST', { rows })).status, 200);
  assert.equal((await call('/api/dispatch/auto', 'POST', { enabled: true })).data.auto, true);
  let rounds;
  for (let attempt = 0; attempt < 40; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 250));
    rounds = (await call('/api/dispatch/rounds')).data;
    if (rounds.rounds.length) break;
  }
  assert.equal(rounds.rounds.length, 1);
  assert.equal(rounds.rounds[0].trigger, 'auto');
  assert.equal(rounds.rounds[0].pairs.length, 5);
  assert.equal(new Set(rounds.rounds[0].pairs.map(pair => pair.agv_id)).size, 5);
  const tasks = (await call('/api/tasks')).data.tasks;
  assert.equal(tasks.filter(task => task.assigned_agv).length, 5);
  assert.equal(tasks.filter(task => !task.assigned_agv).length, 1, 'the sixth task waits for a free AGV');
  const pair = rounds.rounds[0].pairs[0];
  const playback = (await call('/api/simulation/agv')).data;
  const last = playback.telemetry.filter(row => row.agv_id === pair.agv_id).at(-1);
  const assignedAgv = agvs.find(agv => agv.agv_id === pair.agv_id);
  const station = map.stations.find(item => item.id === assignedAgv.charging_station_id);
  assert.equal(last.current_node_id, station.node_id, 'the AGV ends at its own parking bay');
  assert.equal(last.operating_state, 'idle');
  assert.equal((await call('/api/simulation/control', 'POST', { action: 'speed', speed: 3 })).status, 409);
});
