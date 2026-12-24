// Hình học phẳng D3, đơn vị mét. Tọa độ telemetry là tâm xe; heading 0° hướng đông.
const finite = value => typeof value === 'number' && Number.isFinite(value);

function vehiclePolygon(row, agv) {
  const length = Number(agv?.length_m), width = Number(agv?.width_m);
  if (![row?.x_m, row?.y_m, row?.heading_deg].every(finite) ||
    !Number.isFinite(length) || !Number.isFinite(width) || length <= 0 || width <= 0) return null;
  const radians = row.heading_deg * Math.PI / 180;
  const forward = { x: Math.cos(radians), y: -Math.sin(radians) };
  const side = { x: -forward.y, y: forward.x };
  return [[1, 1], [1, -1], [-1, -1], [-1, 1]].map(([f, s]) => ({
    x: row.x_m + f * length / 2 * forward.x + s * width / 2 * side.x,
    y: row.y_m + f * length / 2 * forward.y + s * width / 2 * side.y
  }));
}

function rackPolygon(rack) {
  const x = Number(rack?.x_m), y = Number(rack?.y_m);
  const width = Number(rack?.width_m), height = Number(rack?.height_m);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }];
}

function translated(polygon, dx, dy) { return polygon.map(point => ({ x: point.x + dx, y: point.y + dy })); }
function velocity(row) {
  const speed = Number(row.speed_mps);
  if (!Number.isFinite(speed) || speed <= 0) return { x: 0, y: 0 };
  const radians = row.heading_deg * Math.PI / 180;
  return { x: Math.cos(radians) * speed, y: -Math.sin(radians) * speed };
}

function overlaps(a, b) {
  for (const polygon of [a, b]) for (let index = 0; index < polygon.length; index++) {
    const first = polygon[index], second = polygon[(index + 1) % polygon.length];
    const axis = { x: second.y - first.y, y: first.x - second.x };
    const project = points => points.map(point => point.x * axis.x + point.y * axis.y);
    const pa = project(a), pb = project(b);
    if (Math.max(...pa) < Math.min(...pb) || Math.max(...pb) < Math.min(...pa)) return false;
  }
  return true;
}
function pointSegmentDistance(point, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, lengthSquared = dx * dx + dy * dy;
  const ratio = lengthSquared ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared)) : 0;
  return Math.hypot(point.x - a.x - ratio * dx, point.y - a.y - ratio * dy);
}
function polygonDistance(a, b) {
  if (overlaps(a, b)) return 0;
  let distance = Infinity;
  for (const [from, to] of [[a, b], [b, a]]) for (const point of from)
    for (let index = 0; index < to.length; index++)
      distance = Math.min(distance, pointSegmentDistance(point, to[index], to[(index + 1) % to.length]));
  return distance;
}

// Kịch bản va kệ từ phía đông. Giữ cao độ của mẫu trên tuyến, dịch tâm
// theo trục X cho tới khi điểm ngoài cùng bên trái thân xe vừa chạm kệ.
function eastRackContact(row, agv, rack) {
  const target = rackPolygon(rack);
  const body = vehiclePolygon({ ...row, x_m: 0 }, agv);
  if (!target || !body) throw new Error('Không đủ dữ liệu hình học để mô phỏng va kệ.');
  const x_m = Math.max(...target.map(p => p.x)) - Math.min(...body.map(p => p.x));
  const contact = { x_m, y_m: row.y_m };
  if (polygonDistance(translated(body, x_m, 0), target) > 1e-9)
    throw new Error(`Vị trí ${row.agv_id} nằm ngoài mặt đông của ${rack.id}.`);
  return contact;
}

module.exports = { vehiclePolygon, rackPolygon, translated, velocity, polygonDistance, eastRackContact };
