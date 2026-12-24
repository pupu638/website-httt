const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const map = require('../data/warehouse/maps/warehouse-01.json');
const { loadDataset } = require('../src/server/simulation-store');

const workbook = XLSX.readFile('data/agv/agvs.xlsx');
const agvs = XLSX.utils.sheet_to_json(workbook.Sheets.AGVs, { defval: '', raw: true });

test('tracking dataset aligns five AGVs with the current directed map', () => {
  const data = loadDataset(map, agvs, 'data/agv/simulation-demo');
  assert.equal(data.telemetry.length, 1505);
  assert.equal(new Set(data.telemetry.map(row => row.agv_id)).size, 5);
  assert.deepEqual([...new Set(data.telemetry.filter(row => row.agv_id === 'AGV-01').map(row => row.elapsed_s))],
    Array.from({ length: 301 }, (_, index) => index * 2));
  const edges = new Map(map.edges.map(edge => [edge.id, edge]));
  for (const step of data.route_steps) {
    const edge = edges.get(step.edge_id);
    assert.ok((edge.from === step.from_node_id && edge.to === step.to_node_id) ||
      (edge.direction === 'bidirectional' && edge.to === step.from_node_id && edge.from === step.to_node_id));
  }
  assert.ok(data.events.some(event => event.event_type === 'fault_detected' && event.agv_id === 'AGV-04'));
  assert.ok(data.events.some(event => event.event_type === 'task_completed'));
  for (const agvId of ['AGV-01', 'AGV-02', 'AGV-05']) {
    const events = data.events.filter(event => event.agv_id === agvId);
    for (const operation of ['loading', 'unloading']) {
      const start = events.find(event => event.event_type === `${operation}_started`);
      const finish = events.find(event => event.event_type === `${operation}_completed`);
      if (start && finish) assert.equal(finish.elapsed_s - start.elapsed_s, 10);
    }
  }
});

test('playback rejects a changed map version', () => {
  assert.throws(() => loadDataset({ ...map, version: map.version + 1 }, agvs), /tạo lại dataset/);
});
