const { test } = require('node:test');
const assert = require('node:assert/strict');
const traffic = require('../src/server/traffic-boundary');
const agv = { length_m: 1.2, width_m: 0.8, safe_distance_m: 0.6, position_accuracy_m: 0.03 };
const row = (x_m, y_m, heading_deg = 0) => ({ x_m, y_m, heading_deg });
const motion = (id, from, to, extra = {}) => ({ id, agv, before: from, next: to,
  path: [{ u: 0, row: from }, { u: 1, row: to }], ...extra });

test('swept boundary catches vehicles swapping places between two clear samples', () => {
  const a = motion('A', row(-4, 0), row(4, 0));
  const b = motion('B', row(4, 0, 180), row(-4, 0, 180));
  assert.equal(traffic.conflict(a, b), true);
  assert.equal(traffic.resolve([a, b]).size, 2, 'neither vehicle can drive through a stationary opponent');
});

test('junction crossings, stationary obstacles and following traffic use relative motion', () => {
  const a = motion('A', row(-4, 0), row(4, 0));
  assert.ok(traffic.conflict(a, motion('B', row(0, -4, 270), row(0, 4, 270))));
  assert.ok(traffic.conflict(a, motion('B', row(0, 0), row(0, 0))));
  const lead = motion('B', row(-1, 0), row(7, 0));
  assert.equal(traffic.conflict(a, lead), false, 'following at a safe constant gap must keep moving');
  assert.equal(traffic.resolve([a, lead]).size, 0);
});

test('turning envelope and actual D2 dimensions participate in collision checks', () => {
  const turning = motion('A', row(0, 0), row(0, 0, 90));
  const b = motion('B', row(0, 1.8), row(0, 1.8));
  assert.ok(traffic.conflict(turning, b));
  const large = motion('A', row(-5, 0), row(5, 0), { agv: { ...agv, width_m: 4 } });
  assert.ok(traffic.conflict(large, motion('B', row(0, 2.5), row(0, 2.5))));
});

test('a long wait never authorizes passing through another vehicle', () => {
  const a = motion('A', row(-4, 0), row(4, 0), { waited: 600 });
  const b = motion('B', row(0, 0), row(0, 0));
  assert.equal(traffic.resolve([a, b]).get('A'), 'B');
});

test('right of way is deterministic and lets the vehicle with a clear exit leave first', () => {
  const a = motion('A', row(-2.7, 0), row(-1.8, 0));
  const b = motion('B', row(0, 0.02, 90), row(0, -0.88, 90));
  const first = traffic.resolve([a, b]);
  assert.deepEqual([...first], [...traffic.resolve([b, a])]);
  assert.equal(first.has('B'), false);
});

test('corridor reservations exclude oncoming entry until the current occupant leaves', () => {
  const corridor = [row(0, 0), row(20, 0), row(20, 10)];
  assert.ok(traffic.corridorConflict(corridor, agv, motion('B', row(20, 14), row(20, 9, 90))));
  assert.ok(traffic.corridorConflict(corridor, agv, motion('B', row(8, 0), row(8, 0))));
  assert.equal(traffic.corridorConflict(corridor, agv, motion('B', row(8, 4), row(10, 4))), false);
});
