// Continuous collision checks in metres. Every proposal is checked before any row is committed.
// Straight motion uses swept oriented rectangles; a turn uses a circumscribed circle so that
// every intermediate orientation is covered. This also protects interpolation between samples.
const { vehiclePolygon } = require('./alert-geometry');
const EPS = 0.005; // telemetry is rounded to millimetres
const distance = (a, b) => Math.hypot(a.x_m - b.x_m, a.y_m - b.y_m);
const radius = agv => Math.hypot(Number(agv.length_m), Number(agv.width_m)) / 2;
const margin = (a, b) => Math.max(Number(a.safe_distance_m) || 0, Number(b.safe_distance_m) || 0) +
  (Number(a.position_accuracy_m) || 0) + (Number(b.position_accuracy_m) || 0) + EPS;
const stationary = row => [{ u: 0, row }, { u: 1, row }];
function at(path, u) {
  const right = path.findIndex(point => point.u >= u);
  if (right <= 0) return path[Math.max(0, right)].row;
  const a = path[right - 1], b = path[right], f = (u - a.u) / (b.u - a.u);
  return { ...a.row, x_m: a.row.x_m + (b.row.x_m - a.row.x_m) * f,
    y_m: a.row.y_m + (b.row.y_m - a.row.y_m) * f,
    heading_deg: u === b.u ? b.row.heading_deg : a.row.heading_deg };
}
function closest(a, endA, b, endB) {
  const x = a.x_m - b.x_m, y = a.y_m - b.y_m;
  const dx = endA.x_m - a.x_m - endB.x_m + b.x_m;
  const dy = endA.y_m - a.y_m - endB.y_m + b.y_m;
  const u = dx * dx + dy * dy ? Math.max(0, Math.min(1, -(x * dx + y * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(x + u * dx, y + u * dy);
}
function swept(a, endA, configA, b, endB, configB) {
  const gap = margin(configA, configB);
  if (closest(a, endA, b, endB) > radius(configA) + radius(configB) + gap) return false;
  const heading = (p, q) => distance(p, q) < 1e-8 ? p.heading_deg
    : (360 - Math.atan2(q.y_m - p.y_m, q.x_m - p.x_m) * 180 / Math.PI) % 360;
  const ha = heading(a, endA), hb = heading(b, endB);
  const turns = (x, y) => Math.abs(((x - y + 540) % 360) - 180) > 0.2;
  // Turns happen at the path vertices, not throughout the preceding straight segment.
  const envelope = radius(configA) + radius(configB) + gap;
  if ((turns(a.heading_deg, ha) || turns(b.heading_deg, hb)) && distance(a, b) <= envelope) return true;
  if ((turns(endA.heading_deg, ha) || turns(endB.heading_deg, hb)) && distance(endA, endB) <= envelope) return true;
  a = { ...a, heading_deg: ha }; b = { ...b, heading_deg: hb };
  const pa = vehiclePolygon(a, configA), pb = vehiclePolygon(b, configB);
  if (!pa || !pb) throw new Error('Không đủ kích thước/vị trí để kiểm tra va chạm AGV.');
  const vx = endA.x_m - a.x_m - endB.x_m + b.x_m;
  const vy = endA.y_m - a.y_m - endB.y_m + b.y_m;
  let enter = 0, leave = 1;
  for (const polygon of [pa, pb]) for (let i = 0; i < 2; i++) {
    const p = polygon[i], q = polygon[i + 1], length = Math.hypot(q.y - p.y, p.x - q.x);
    const x = (q.y - p.y) / length, y = (p.x - q.x) / length;
    const project = points => points.map(point => point.x * x + point.y * y);
    const aa = project(pa), bb = project(pb), speed = vx * x + vy * y;
    const low = Math.min(...bb) - Math.max(...aa) - gap;
    const high = Math.max(...bb) - Math.min(...aa) + gap;
    if (Math.abs(speed) < 1e-10) { if (low > 0 || high < 0) return false; }
    else { enter = Math.max(enter, Math.min(low / speed, high / speed));
      leave = Math.min(leave, Math.max(low / speed, high / speed)); }
    if (enter > leave) return false;
  }
  return true;
}
function conflict(a, b) {
  const times = [...new Set([...a.path, ...b.path].map(point => point.u))].sort((x, y) => x - y);
  for (let i = 1; i < times.length; i++) if (swept(at(a.path, times[i - 1]), at(a.path, times[i]), a.agv,
    at(b.path, times[i - 1]), at(b.path, times[i]), b.agv)) return true;
  return false;
}
// Exclusive narrow/reverse corridor. Reservations include a turning envelope and safety margin.
function corridorConflict(points, agv, motion) {
  for (let i = 1; i < points.length; i++) for (let j = 1; j < motion.path.length; j++) {
    const a = points[i - 1], b = points[i], c = motion.path[j - 1].row, d = motion.path[j].row;
    const limit = radius(agv) + radius(motion.agv) + margin(agv, motion.agv);
    // Segment/segment intersection, or minimum endpoint distance to the other segment.
    const cross = (p, q, r) => (q.x_m - p.x_m) * (r.y_m - p.y_m) - (q.y_m - p.y_m) * (r.x_m - p.x_m);
    const intersects = cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0;
    if (intersects || Math.min(closest(a, b, c, c), closest(a, b, d, d),
      closest(c, d, a, a), closest(c, d, b, b)) <= limit) return true;
  }
  return false;
}
// The same input produces the same result regardless of fleet iteration order.
// A stopped vehicle stays an obstacle. Waiting never disables the boundary.
function resolve(motions) {
  const ordered = [...motions].sort((a, b) => (b.priority || 0) - (a.priority || 0) ||
    (b.waited || 0) - (a.waited || 0) || a.id.localeCompare(b.id));
  const held = new Map();
  const moving = motion => !held.has(motion.id) && motion.path.some(point => distance(point.row, motion.before) > 1e-8 ||
    point.row.heading_deg !== motion.before.heading_deg);
  const chosen = motion => held.has(motion.id) ? { ...motion, path: stationary(motion.before) } : motion;
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < ordered.length; i++) for (let j = i + 1; j < ordered.length; j++) {
      const a = ordered[i], b = ordered[j];
      if ((!moving(a) && !moving(b)) || !conflict(chosen(a), chosen(b))) continue;
      // Give way to the vehicle that can actually clear the conflict. Arbitrarily stopping it
      // can trap both vehicles at a merge even though one could safely leave the junction.
      const aCanClear = moving(a) && !conflict(a, { ...b, path: stationary(b.before) });
      const bCanClear = moving(b) && !conflict(b, { ...a, path: stationary(a.before) });
      const loser = !moving(a) ? b : !moving(b) ? a : !aCanClear && bCanClear ? a : b;
      const winner = loser === a ? b : a;
      held.set(loser.id, winner.id); changed = true;
    }
  }
  return held;
}
module.exports = { conflict, corridorConflict, resolve, stationary, closest, margin, radius, at };
