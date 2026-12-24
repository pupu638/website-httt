const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const XLSX = require('xlsx');
const fs = require('node:fs');
const warehouseStore = require('../src/server/warehouse-store');
const FAULT_S = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'data', 'agv', 'fault-scenarios',
  'shelf_collision-runtime', 'manifest.json'), 'utf8')).fault_at_s;

const dir = path.resolve(__dirname, '..', 'data', 'agv', 'fault-scenarios');
const cases = {
  shelf_collision: 'SHELF_COLLISION',
  battery_depleted: 'BATTERY_DEPLETED',
  cargo_dropped: 'CARGO_DROPPED',
  person_collision: 'PERSON_COLLISION'
};

for (const [id, code] of Object.entries(cases)) {
  test(`${id}: một sự cố sau khi AGV-02 đã lấy hàng`, () => {
    const book = XLSX.readFile(path.join(dir, `${id}.xlsx`));
    const rows = name => XLSX.utils.sheet_to_json(book.Sheets[name], { defval: null });
    const telemetry = rows('Telemetry');
    const events = rows('Events');
    const incidents = rows('Incident');
    assert.equal(telemetry.length, 1505);
    assert.equal(telemetry.filter(row => row.fault_code != null && row.agv_id !== 'AGV-02').length, 0);
    assert.equal(telemetry.filter(row => row.agv_id === 'AGV-02').length, 301);
    const before = telemetry.find(row => row.agv_id === 'AGV-02' && row.elapsed_s === FAULT_S - 2);
    const at = telemetry.find(row => row.agv_id === 'AGV-02' && row.elapsed_s === FAULT_S);
    const after = telemetry.find(row => row.agv_id === 'AGV-02' && row.elapsed_s === 600);
    assert.equal(before.load_state, 'loaded');
    assert.equal(before.task_phase, 'to_dropoff');
    assert.equal(before.fault_code, null);
    assert.equal(at.fault_code, code);
    assert.equal(at.operating_state, 'fault');
    assert.equal(at.speed_mps, 0);
    assert.equal(at.task_id, 'SIM-TASK-102');
    assert.equal(XLSX.SSF.format('yyyy-mm-dd hh:mm:ss', at.timestamp),
      new Date(Date.parse('2026-12-01T02:00:00Z') + FAULT_S * 1000).toISOString().slice(0, 19).replace('T', ' '));
    assert.equal(after.x_m, at.x_m);
    assert.equal(after.y_m, at.y_m);
    assert.equal(after.fault_code, code);
    assert.equal(events.filter(row => row.event_type === 'fault_detected').length, 1);
    assert.equal(events.filter(row => row.agv_id === 'AGV-02' && row.event_type === 'task_completed').length, 0);
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].fault_code, code);
    if (id === 'shelf_collision') {
      const rack = warehouseStore.loadCurrentMap().racks.find(item => item.id === 'RACK-D');
      const fleet = XLSX.readFile(path.join(dir, '..', 'agvs.xlsx'));
      const vehicle = XLSX.utils.sheet_to_json(fleet.Sheets.AGVs).find(item => item.agv_id === at.agv_id);
      const config = Object.fromEntries(rows('Scenario').map(row => [row.field, row.value]));
      const runtime = fs.readFileSync(path.join(dir, 'shelf_collision-runtime', 'telemetry.jsonl'), 'utf8')
        .trim().split(/\r?\n/).map(JSON.parse).filter(row => row.fault_code === code);
      assert.equal(at.heading_deg, 90);
      assert.ok(Math.abs(at.x_m - vehicle.width_m / 2 - (rack.x_m + rack.width_m)) < 1e-9);
      assert.ok(at.y_m >= rack.y_m && at.y_m <= rack.y_m + rack.height_m);
      assert.deepEqual([config.fault_x_m, config.fault_y_m], [at.x_m, at.y_m]);
      assert.deepEqual([incidents[0].x_m, incidents[0].y_m], [at.x_m, at.y_m]);
      assert.equal(runtime.length, (600 - FAULT_S) / 2 + 1);
      for (const row of runtime) {
        assert.deepEqual([row.x_m, row.y_m, row.distance_traveled_m], [at.x_m, at.y_m, at.distance_traveled_m]);
      }
    }
    if (id === 'battery_depleted') assert.equal(at.battery_soc_pct, 0);
    if (id === 'cargo_dropped') assert.equal(at.payload_kg, 0);
    else assert.equal(at.payload_kg, 120);
  });
}
