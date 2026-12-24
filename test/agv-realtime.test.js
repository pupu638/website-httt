const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const map = require('../data/warehouse/maps/warehouse-01.json');
const simulationStore = require('../src/server/simulation-store');
const telemetryFields = require('../src/server/telemetry-fields');
const taskStore = require('../src/server/task-store');
const matching = require('../src/server/matching-service');
const { createHub } = require('../src/server/agv-realtime');
const { createFeeder } = require('../src/server/agv-feed');

const workbook = XLSX.readFile('data/agv/agvs.xlsx');
const agvs = XLSX.utils.sheet_to_json(workbook.Sheets.AGVs, { defval: '', raw: true });
const data = simulationStore.loadDataset(map, agvs, 'data/agv/simulation-demo');

function message(overrides = {}) {
  return { agv_id: 'AGV-09', seq: 1, timestamp: '2026-12-01T02:00:00.000Z', x_m: 10, y_m: 20,
    battery_soc_pct: 80, operating_state: 'idle', task_id: null, current_node_id: 'P1', ...overrides };
}
function fakeRuntime(elapsedS, mode = 'running') {
  return {
    current: () => ({ run_id: data.manifest.run_id, map_id: map.map_id, map_version: map.version, mode,
      elapsed_ms: elapsedS * 1000, sample_elapsed_s: elapsedS, interval_s: 2, duration_s: data.manifest.duration_s,
      dispatch_revision: 0, agvs: data.telemetry.filter(row => row.elapsed_s === elapsedS) }),
    playbackData: () => data
  };
}

test('every telemetry row carries the full column set and consistent derived fields', () => {
  assert.deepEqual(data.manifest.telemetry_columns, telemetryFields.COLUMN_NAMES);
  for (const row of data.telemetry) {
    assert.deepEqual(telemetryFields.missingColumns(row), []);
    assert.equal(new Date(row.received_at) - new Date(row.timestamp), row.latency_ms);
    assert.ok(row.battery_voltage_v > 40 && row.battery_voltage_v < 60);
  }
  const rows = id => data.telemetry.filter(row => row.agv_id === id);
  const odometer = rows('AGV-01').map(row => row.distance_traveled_m);
  assert.ok(odometer.every((value, index) => index === 0 || value >= odometer[index - 1]));
  assert.ok(odometer.at(-1) > 100);
  const moving = rows('AGV-01').find(row => row.current_edge_id && row.route_id);
  assert.ok(moving.route_remaining_m > 0 && moving.route_eta_s > 0 && moving.next_node_id && moving.destination_node_id);
  assert.ok(rows('AGV-03').find(row => row.operating_state === 'charging').battery_current_a < 0);
  assert.equal(rows('AGV-05')[0].estimated_free_in_s, 0);
  assert.ok(rows('AGV-03').find(row => row.elapsed_s === 100).estimated_free_in_s > 0);
  assert.ok(rows('AGV-01').some(row => row.link_status === 'lost'));
});

test('the hub keeps only the newest message and accepts corrections of the same sample', () => {
  const hub = createHub();
  assert.equal(hub.ingest(message({ seq: 5, x_m: 50 }), { now: 0 }).accepted, true);
  assert.equal(hub.ingest(message({ seq: 5, x_m: 99 }), { now: 0 }).reason, 'duplicate');
  assert.equal(hub.ingest(message({ seq: 4, x_m: 1 }), { now: 0 }).reason, 'out_of_order');
  assert.equal(hub.ingest(message({ seq: 5, x_m: 60, data_revision: 1 }), { now: 0 }).accepted, true);
  assert.equal(hub.snapshot({ now: 0 }).agvs[0].x_m, 60);
  assert.equal(hub.ingest(message({ seq: 6, x_m: 70 }), { now: 0 }).accepted, true);
  assert.equal(hub.history('AGV-09').samples, 2);
  assert.equal(hub.ingest(message({ seq: 7, battery_soc_pct: 140 }), { now: 0 }).reason, 'invalid');
  assert.equal(hub.ingest(message({ agv_id: 'bad id!', seq: 8 }), { now: 0 }).reason, 'invalid');
  assert.equal(hub.ingest(message({ seq: 1, epoch: -1 }), { now: 0 }).reason, 'out_of_order');
});

test('history detects a missing sample after since_seq and incomplete limited windows', () => {
  const hub = createHub();
  hub.ingest(message({ seq: 1, distance_traveled_m: 0 }));
  hub.ingest(message({ seq: 3, distance_traveled_m: 15 }));
  const full = hub.history('AGV-09');
  assert.equal(full.gaps, 1);
  assert.equal(full.complete, false);
  const incremental = hub.history('AGV-09', { sinceSeq: 1 });
  assert.deepEqual(incremental.rows.map(row => row.seq), [3]);
  assert.equal(incremental.gaps, 1);
  assert.equal(incremental.complete, false);
  const limited = hub.history('AGV-09', { limit: 1 });
  assert.equal(limited.truncated, true);
  assert.equal(limited.complete, false);

  const retained = createHub({ historyLimit: 2 });
  for (const seq of [0, 1, 2]) retained.ingest(message({ seq }));
  assert.equal(retained.history('AGV-09').complete, false, 'evicted samples cannot form a complete history');
  assert.equal(retained.history('AGV-09', { sinceSeq: 0 }).complete, true,
    'the retained window is complete when the cursor starts at its first sample');
});

test('silent AGVs become stale then offline and are never offered for matching', () => {
  const hub = createHub();
  const started = Date.now();
  hub.setFeed({ mode: 'running' }, { now: started });
  hub.ingest(message(), { now: started });
  const at = seconds => started + seconds * 1000;
  assert.equal(hub.matchingStates({ now: at(1) })[0].status, 'idle');
  const stale = hub.matchingStates({ now: at(7) })[0];
  assert.equal(stale.connection, 'stale');
  assert.equal(stale.status, 'unknown');
  assert.equal(hub.snapshot({ now: at(12) }).agvs[0].connection.status, 'offline');
  hub.setFeed({ mode: 'paused' }, { now: at(12) });
  assert.equal(hub.snapshot({ now: at(60) }).agvs[0].connection.status, 'offline', 'pausing cannot restore a lost link');
  assert.equal(hub.matchingStates({ now: at(60) })[0].status, 'unknown');
  hub.setFeed({ mode: 'running' }, { now: at(60) });
  assert.equal(hub.snapshot({ now: at(61) }).agvs[0].connection.status, 'offline', 'resuming without a message cannot restore a lost link');
  hub.ingest(message({ seq: 2 }), { now: at(62) });
  assert.equal(hub.snapshot({ now: at(62) }).agvs[0].connection.status, 'online');
});

test('a healthy paused AGV stays online, but a missing simulated AGV becomes offline', () => {
  const started = Date.now();
  let elapsed = 90, mode = 'running', now = started;
  const hub = createHub();
  const runtime = { current: () => fakeRuntime(elapsed, mode).current(), playbackData: () => data };
  const feeder = createFeeder({ hub, runtime, loadMap: () => map, loadAgvs: () => agvs, now: () => now });
  const status = (id, time) => hub.snapshot({ now: time }).agvs.find(row => row.agv_id === id).connection.status;
  feeder.sync();
  elapsed = 100; mode = 'paused'; now = started + 1000;
  feeder.sync();
  assert.equal(status('AGV-01', started + 2000), 'online', 'a recent last message is initially online');
  assert.equal(status('AGV-01', started + 12000), 'offline', 'known link loss must keep aging while paused');
  assert.equal(status('AGV-02', started + 12000), 'online', 'a healthy AGV is deliberately frozen');
  assert.equal(hub.matchingStates({ now: started + 12000 }).find(row => row.agv_id === 'AGV-01').status, 'unknown');
  mode = 'running'; now = started + 12000;
  feeder.sync();
  assert.equal(status('AGV-01', started + 12000), 'offline', 'resuming a lost link cannot refresh its clock');
  assert.equal(status('AGV-02', started + 12000), 'online');
});

test('the feeder publishes sampled rows, drops lost-link messages and restarts the epoch on reset', () => {
  const hub = createHub();
  const feeder = createFeeder({ hub, runtime: fakeRuntime(0), loadMap: () => map, loadAgvs: () => agvs });
  feeder.sync();
  assert.equal(hub.snapshot().agvs.length, 5);

  const at100 = createFeeder({ hub, runtime: fakeRuntime(100), loadMap: () => map, loadAgvs: () => agvs });
  at100.sync();
  assert.equal(hub.snapshot().agvs.find(row => row.agv_id === 'AGV-01').elapsed_s, 0, 'AGV-01 sent nothing while its link was lost');
  assert.equal(hub.snapshot().agvs.find(row => row.agv_id === 'AGV-02').elapsed_s, 100);
  assert.ok(hub.snapshot().routes.some(route => route.agv_id === 'AGV-02'));
  assert.equal(hub.routeHistory({ agvId: 'AGV-02' })[0].agv_id, 'AGV-02');

  assert.ok(hub.snapshot().events.length > 0);
  const accepted = hub.snapshot().stats.accepted;
  at100.sync();
  assert.equal(hub.snapshot().stats.accepted, accepted, 'syncing the same sample twice adds nothing');
});

test('a backwards clock starts a new epoch and clears history', () => {
  const hub = createHub();
  let elapsed = 40;
  const runtime = { current: () => fakeRuntime(elapsed).current(), playbackData: () => data };
  const feeder = createFeeder({ hub, runtime, loadMap: () => map, loadAgvs: () => agvs });
  feeder.sync(); const epoch = hub.epoch;
  elapsed = 42; feeder.sync();
  assert.equal(hub.epoch, epoch);
  assert.equal(hub.history('AGV-02').samples, 2);
  elapsed = 0; feeder.sync();
  assert.equal(hub.epoch, epoch + 1);
  assert.equal(hub.history('AGV-02').samples, 1);
});

test('matching reads the hub: only online idle AGVs are paired', () => {
  const hub = createHub();
  const feeder = createFeeder({ hub, runtime: fakeRuntime(200), loadMap: () => map, loadAgvs: () => agvs });
  feeder.sync();
  const imported = taskStore.importRows([
    { task_id: 'RT-1', start_point: 'D-03', destination: 'D2-02', weight_kg: 90, deadline_at: '2026-12-02T12:00:00+07:00' },
    { task_id: 'RT-2', start_point: 'D-03', destination: 'D2-01', weight_kg: 80, deadline_at: '2026-12-02T12:00:00+07:00' }
  ], map, Date.parse('2026-12-02T09:00:00+07:00'));
  assert.deepEqual(imported.errors, []);
  const states = hub.matchingStates();
  const proposal = matching.preview({ tasks: imported.tasks, agvs, map, states });
  assert.equal(proposal.ok, true, proposal.errors?.join(' '));
  assert.deepEqual(proposal.available_agvs, ['AGV-03']);
  assert.equal(proposal.pairs.length, 1);
  assert.equal(proposal.pairs[0].agv_id, 'AGV-03');
  const age = hub.matchingStates({ now: Date.now() + 30000 }).find(state => state.agv_id === 'AGV-03');
  assert.equal(age.status, 'unknown', 'running feed with no new message: data too old to dispatch on');
});
