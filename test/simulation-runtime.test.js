const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const map = require('../data/warehouse/maps/warehouse-01.json');
const runtime = require('../src/server/simulation-runtime');
const warehouse = require('../src/server/warehouse-store');

const workbook = XLSX.readFile('data/agv/agvs.xlsx');
const agvs = XLSX.utils.sheet_to_json(workbook.Sheets.AGVs, { defval: '', raw: true });

test('the backend clock exposes the same five sampled AGVs to every reader', async () => {
  runtime.control('reset', map, agvs);
  const before = runtime.current(map, agvs);
  assert.equal(before.mode, 'paused');
  assert.equal(before.sample_elapsed_s, 0);
  assert.equal(before.agvs.length, 5);
  runtime.control('start', map, agvs);
  await new Promise(resolve => setTimeout(resolve, 25));
  const readerOne = runtime.current(map, agvs);
  const readerTwo = runtime.current(map, agvs);
  assert.equal(readerOne.mode, 'running');
  assert.equal(readerOne.sample_elapsed_s, readerTwo.sample_elapsed_s);
  assert.deepEqual(readerOne.agvs, readerTwo.agvs);
  runtime.control('pause', map, agvs);
  assert.equal(runtime.current(map, agvs).mode, 'paused');
  runtime.control('reset', map, agvs);
});

test('mid-edge routing follows remaining one-way distance', () => {
  const agv = agvs[0];
  const edge = map.edges.find(item => item.direction === 'one_way' && item.enabled !== false &&
    Number(item.width_m) >= Number(agv.width_m) + 2 * Number(agv.safe_distance_m));
  assert.ok(edge);
  const route = warehouse.estimateRouteFromPosition(map,
    { current_edge_id: edge.id, edge_progress: 0.25, to: edge.to, payload_kg: 0 }, agv);
  assert.equal(route.ok, true);
  assert.equal(route.partial_edge.direction, 'forward');
  assert.ok(Math.abs(route.distance_m - edge.length_m * 0.75) < 0.002);
});

test('dock aliases navigate to handoff points rather than visual dead ends', () => {
  const result = warehouse.estimateRoute(map, { from: 'A-01', to: 'DOCK-1', payload_kg: 100 }, agvs[0]);
  assert.equal(result.ok, true);
  assert.equal(result.to.snapped_node, 'D1-02');
});
