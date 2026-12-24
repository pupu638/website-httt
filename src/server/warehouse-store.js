const fs = require('./persistent-fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const WAREHOUSE_DIR = process.env.AGV_WAREHOUSE_DIR || path.join(PROJECT_ROOT, 'data', 'warehouse');
const MAPS_DIR = path.join(WAREHOUSE_DIR, 'maps');
const HISTORY_DIR = path.join(WAREHOUSE_DIR, 'history');
const CURRENT_MAP_FILE = path.join(WAREHOUSE_DIR, 'current-map.json');

function readJson(filename) { return JSON.parse(fs.readFileSync(filename, 'utf8')); }
function mapFilename(mapId) { return path.join(MAPS_DIR, `${String(mapId).toLowerCase()}.json`); }
function round(value, digits = 3) { return Number(Number(value).toFixed(digits)); }
function distance(a, b) { return Math.hypot(Number(b.x_m) - Number(a.x_m), Number(b.y_m) - Number(a.y_m)); }
function uniqueErrors(items, label, errors) {
  const seen = new Set();
  for (const item of items || []) {
    const id = String(item?.id || '').trim();
    if (!id) errors.push(`${label} thiếu id.`);
    else if (seen.has(id.toLowerCase())) errors.push(`${label} trùng id: ${id}.`);
    seen.add(id.toLowerCase());
  }
}
function insideMap(map, x, y) {
  const width = Number(map.coordinate_system?.width_m), height = Number(map.coordinate_system?.height_m);
  return Number.isFinite(Number(x)) && Number.isFinite(Number(y)) && Number(x) >= 0 && Number(y) >= 0 && Number(x) <= width && Number(y) <= height;
}
function rectInsideMap(map, item) {
  return insideMap(map, item.x_m, item.y_m)
    && insideMap(map, Number(item.x_m) + Number(item.width_m), Number(item.y_m) + Number(item.height_m));
}
function loadCurrentMap() {
  const pointer = readJson(CURRENT_MAP_FILE);
  return loadMap(pointer.map_id);
}
function loadMap(mapId) {
  const filename = mapFilename(mapId);
  if (!fs.existsSync(filename)) return null;
  return readJson(filename);
}
function listMaps() {
  fs.mkdirSync(MAPS_DIR, { recursive: true });
  const current = fs.existsSync(CURRENT_MAP_FILE) ? readJson(CURRENT_MAP_FILE).map_id : null;
  return fs.readdirSync(MAPS_DIR).filter(name => name.endsWith('.json')).map(name => {
    const map = readJson(path.join(MAPS_DIR, name));
    return { map_id: map.map_id, name: map.name, version: map.version, status: map.status, updated_at: map.updated_at, current: map.map_id === current };
  });
}
function validateMap(input) {
  const map = JSON.parse(JSON.stringify(input || {})), errors = [], warnings = [];
  if (!/^[A-Za-z0-9_-]+$/.test(String(map.map_id || ''))) errors.push('map_id chỉ được chứa chữ, số, dấu gạch ngang và gạch dưới.');
  if (!map.name) errors.push('name là bắt buộc.');
  const cs = map.coordinate_system || {};
  if (cs.type !== 'local_cartesian') errors.push('coordinate_system.type phải là local_cartesian.');
  if (cs.unit !== 'meter') errors.push('coordinate_system.unit phải là meter.');
  if (!(Number(cs.width_m) > 0) || !(Number(cs.height_m) > 0)) errors.push('Kích thước map phải lớn hơn 0.');
  const cellSize = Number(map.grid?.cell_size_m);
  if (!(cellSize > 0)) errors.push('grid.cell_size_m phải lớn hơn 0.');
  else {
    const expectedColumns = Math.round(Number(cs.width_m) / cellSize), expectedRows = Math.round(Number(cs.height_m) / cellSize);
    if (Number(map.grid.columns) !== expectedColumns) errors.push(`grid.columns phải bằng ${expectedColumns}.`);
    if (Number(map.grid.rows) !== expectedRows) errors.push(`grid.rows phải bằng ${expectedRows}.`);
  }
  for (const group of ['nodes', 'edges', 'racks', 'zones', 'stations', 'docks', 'service_points', 'restricted_zones']) uniqueErrors(map[group], group, errors);
  const nodeById = new Map((map.nodes || []).map(node => [String(node.id), node]));
  const rackIds = new Set((map.racks || []).map(rack => rack.id));
  for (const node of map.nodes || []) if (!insideMap(map, node.x_m, node.y_m)) errors.push(`Node ${node.id} nằm ngoài map hoặc có tọa độ không hợp lệ.`);
  for (const group of ['racks', 'zones', 'restricted_zones']) {
    for (const item of map[group] || []) if (!rectInsideMap(map, item)) errors.push(`${group} ${item.id} nằm ngoài map hoặc có kích thước không hợp lệ.`);
  }
  for (const edge of map.edges || []) {
    const from = nodeById.get(String(edge.from)), to = nodeById.get(String(edge.to));
    if (!from) errors.push(`Edge ${edge.id} tham chiếu from không tồn tại: ${edge.from}.`);
    if (!to) errors.push(`Edge ${edge.id} tham chiếu to không tồn tại: ${edge.to}.`);
    if (!['one_way', 'bidirectional'].includes(edge.direction)) errors.push(`Edge ${edge.id} có direction không hợp lệ.`);
    if (!(Number(edge.width_m) > 0)) errors.push(`Edge ${edge.id} phải có width_m lớn hơn 0.`);
    if (!(Number(edge.speed_limit_mps) > 0)) errors.push(`Edge ${edge.id} phải có speed_limit_mps lớn hơn 0.`);
    if (from && to) edge.length_m = round(distance(from, to));
  }
  for (const station of map.stations || []) if (!nodeById.has(String(station.node_id))) errors.push(`Station ${station.id} tham chiếu node không tồn tại.`);
  for (const dock of map.docks || []) {
    if (!nodeById.has(String(dock.node_id))) errors.push(`Dock ${dock.id} tham chiếu node không tồn tại.`);
    if (dock.handoff_node && !nodeById.has(String(dock.handoff_node))) errors.push(`Dock ${dock.id} có handoff_node không tồn tại.`);
    for (const id of dock.handoff_points || []) if (!nodeById.has(String(id))) errors.push(`Dock ${dock.id} có điểm bàn giao ${id} không tồn tại.`);
  }
  for (const point of map.service_points || []) {
    if (!nodeById.has(String(point.approach_node))) errors.push(`Service point ${point.id} tham chiếu approach_node không tồn tại.`);
    if (point.rack_id && !rackIds.has(point.rack_id)) errors.push(`Service point ${point.id} tham chiếu rack không tồn tại.`);
  }
  const enabledEdges = (map.edges || []).filter(edge => edge.enabled !== false && nodeById.has(String(edge.from)) && nodeById.has(String(edge.to)));
  if (nodeById.size && enabledEdges.length) {
    const adjacency = new Map([...nodeById.keys()].map(id => [id, []]));
    for (const edge of enabledEdges) { adjacency.get(edge.from).push(edge.to); adjacency.get(edge.to).push(edge.from); }
    const start = nodeById.keys().next().value, visited = new Set([start]), queue = [start];
    while (queue.length) for (const next of adjacency.get(queue.shift()) || []) if (!visited.has(next)) { visited.add(next); queue.push(next); }
    const disconnected = [...nodeById.keys()].filter(id => !visited.has(id));
    if (disconnected.length) errors.push(`Graph có node không kết nối: ${disconnected.join(', ')}.`);
  }
  if (!(map.edges || []).some(edge => edge.direction === 'one_way')) warnings.push('Map chưa có đường một chiều.');
  map.version = Number(map.version) > 0 ? Number(map.version) : 1;
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    map,
    stats: {
      nodes: (map.nodes || []).length,
      edges: (map.edges || []).length,
      one_way_edges: (map.edges || []).filter(edge => edge.direction === 'one_way').length,
      racks: (map.racks || []).length,
      stations: (map.stations || []).length,
      docks: (map.docks || []).length,
      grid_cells: Number(map.grid?.rows || 0) * Number(map.grid?.columns || 0)
    }
  };
}
function saveMap(input, { setCurrent = true } = {}) {
  const checked = validateMap(input);
  if (!checked.valid) return checked;
  const map = checked.map, existing = loadMap(map.map_id);
  fs.mkdirSync(MAPS_DIR, { recursive: true }); fs.mkdirSync(HISTORY_DIR, { recursive: true });
  if (existing) {
    const historyName = `${existing.map_id.toLowerCase()}-v${existing.version}-${Date.now()}.json`;
    fs.writeFileSync(path.join(HISTORY_DIR, historyName), JSON.stringify(existing, null, 2), 'utf8');
    map.version = Math.max(Number(existing.version || 0) + 1, Number(map.version || 1));
  }
  map.updated_at = new Date().toISOString();
  fs.writeFileSync(mapFilename(map.map_id), JSON.stringify(map, null, 2), 'utf8');
  if (setCurrent) fs.writeFileSync(CURRENT_MAP_FILE, JSON.stringify({ map_id: map.map_id }, null, 2), 'utf8');
  return { ...checked, map };
}
function locationNode(map, location) {
  const nodes = map.nodes || [], byId = new Map(nodes.map(node => [node.id, node]));
  if (typeof location === 'string') {
    const service = (map.service_points || []).find(item => item.id === location);
    const station = (map.stations || []).find(item => item.id === location);
    const dock = (map.docks || []).find(item => item.id === location);
    const nodeId = service?.approach_node || station?.node_id || dock?.handoff_node || dock?.node_id;
    if (nodeId && byId.has(nodeId)) return { node: byId.get(nodeId), requested: location, snap_distance_m: 0 };
    return byId.has(location) ? { node: byId.get(location), requested: location, snap_distance_m: 0 } : null;
  }
  if (location?.node_id && byId.has(location.node_id)) return { node: byId.get(location.node_id), requested: location.node_id, snap_distance_m: 0 };
  if (Number.isFinite(Number(location?.x_m)) && Number.isFinite(Number(location?.y_m)) && nodes.length) {
    const point = { x_m: Number(location.x_m), y_m: Number(location.y_m) };
    const node = nodes.reduce((best, candidate) => distance(point, candidate) < distance(point, best) ? candidate : best, nodes[0]);
    return { node, requested: point, snap_distance_m: round(distance(point, node)) };
  }
  return null;
}
function estimateRoute(map, request, agv) {
  const checked = validateMap(map);
  if (!checked.valid) return { ok: false, error: 'Map hiện tại không hợp lệ.', details: checked.errors };
  const start = locationNode(checked.map, request.from), end = locationNode(checked.map, request.to);
  if (!start || !end) return { ok: false, error: 'Không xác định được điểm đầu hoặc điểm cuối trên map.' };
  const nodeById = new Map(checked.map.nodes.map(node => [node.id, node]));
  const graph = new Map(checked.map.nodes.map(node => [node.id, []]));
  const payload = Number(request.payload_kg || 0);
  if (!Number.isFinite(payload) || payload < 0) return { ok: false, error: 'Khối lượng hàng phải là số không âm.' };
  if (agv && payload > Number(agv.max_payload_kg || 0)) return { ok: false, error: `Khối lượng hàng vượt tải tối đa ${agv.max_payload_kg} kg của ${agv.agv_id}.` };
  const requiredWidth = agv ? Number(agv.width_m || 0) + 2 * Number(agv.safe_distance_m || 0) : 0;
  const blockedEdges = new Set(Array.isArray(request.blocked_edges) ? request.blocked_edges : []);
  for (const edge of checked.map.edges.filter(edge => edge.enabled !== false && !blockedEdges.has(edge.id))) {
    if (requiredWidth && Number(edge.width_m) < requiredWidth) continue;
    const from = nodeById.get(edge.from), to = nodeById.get(edge.to), length = Number(edge.length_m || distance(from, to));
    graph.get(edge.from).push({ node: edge.to, edge, length });
    if (edge.direction === 'bidirectional') graph.get(edge.to).push({ node: edge.from, edge, length });
  }
  const distances = new Map(checked.map.nodes.map(node => [node.id, Infinity])), previous = new Map(), unvisited = new Set(distances.keys());
  distances.set(start.node.id, 0);
  while (unvisited.size) {
    let current = null;
    for (const id of unvisited) if (current === null || distances.get(id) < distances.get(current)) current = id;
    if (current === null || distances.get(current) === Infinity || current === end.node.id) break;
    unvisited.delete(current);
    for (const step of graph.get(current) || []) {
      const candidate = distances.get(current) + step.length;
      if (candidate < distances.get(step.node)) { distances.set(step.node, candidate); previous.set(step.node, { node: current, edge: step.edge }); }
    }
  }
  if (distances.get(end.node.id) === Infinity) return { ok: false, error: 'Không tìm được lộ trình hợp lệ theo chiều đường và kích thước AGV.' };
  const pathNodes = [end.node.id], pathEdges = []; let cursor = end.node.id;
  while (cursor !== start.node.id) { const step = previous.get(cursor); pathEdges.unshift(step.edge); cursor = step.node; pathNodes.unshift(cursor); }
  const travelDistance = round(distances.get(end.node.id) + start.snap_distance_m + end.snap_distance_m);
  const requestedSpeed = Number(request.speed_mps || agv?.nominal_speed_mps || 1);
  const nominalSpeed = agv ? Math.min(requestedSpeed, Number(agv.max_speed_mps || requestedSpeed)) : requestedSpeed;
  if (!(nominalSpeed > 0)) return { ok: false, error: 'Tốc độ dùng để ước lượng phải lớn hơn 0.' };
  const travelSeconds = pathEdges.reduce((sum, edge) => sum + Number(edge.length_m) / Math.min(nominalSpeed, Number(edge.speed_limit_mps)), 0);
  const loadRatio = agv ? Math.max(0, Math.min(1, payload / Number(agv.max_payload_kg || 1))) : 0;
  const whPerM = agv ? Number(agv.energy_consumption_empty_wh_per_m || 0) + loadRatio * (Number(agv.energy_consumption_loaded_wh_per_m || 0) - Number(agv.energy_consumption_empty_wh_per_m || 0)) : null;
  return {
    ok: true,
    map_id: checked.map.map_id,
    map_version: checked.map.version,
    from: { requested: start.requested, snapped_node: start.node.id, snap_distance_m: start.snap_distance_m },
    to: { requested: end.requested, snapped_node: end.node.id, snap_distance_m: end.snap_distance_m },
    node_path: pathNodes,
    edge_path: pathEdges.map(edge => edge.id),
    distance_m: travelDistance,
    estimated_time_s: round(travelSeconds + (start.snap_distance_m + end.snap_distance_m) / nominalSpeed, 1),
    estimated_energy_wh: whPerM === null ? null : round(travelDistance * whPerM, 2),
    agv_id: agv?.agv_id || null,
    payload_kg: payload,
    required_lane_width_m: round(requiredWidth)
  };
}
function estimateRouteFromPosition(map, request, agv) {
  if (request.current_node_id) return estimateRoute(map, { from: request.current_node_id, to: request.to, payload_kg: request.payload_kg }, agv);
  const edge = (map.edges || []).find(item => item.id === request.current_edge_id && item.enabled !== false);
  const progress = Number(request.edge_progress);
  if (!edge || !Number.isFinite(progress) || progress < 0 || progress > 1) {
    return { ok: false, error: 'Vị trí hiện tại thiếu node hoặc edge_progress hợp lệ.' };
  }
  const requiredWidth = Number(agv?.width_m || 0) + 2 * Number(agv?.safe_distance_m || 0);
  if (Number(edge.width_m) < requiredWidth) return { ok: false, error: 'AGV không đủ khoảng trống trên cạnh hiện tại.' };
  const edgeLength = Number(edge.length_m);
  const options = [{ node: edge.to, distance: edgeLength * (1 - progress), direction: 'forward' }];
  if (edge.direction === 'bidirectional') options.push({ node: edge.from, distance: edgeLength * progress, direction: 'reverse' });
  const nominalSpeed = Math.min(Number(agv?.nominal_speed_mps || 1), Number(agv?.max_speed_mps || Infinity));
  const speed = Math.min(nominalSpeed, Number(edge.speed_limit_mps));
  if (!(speed > 0)) return { ok: false, error: 'Không có tốc độ di chuyển hợp lệ.' };
  const payload = Number(request.payload_kg || 0);
  const loadRatio = agv ? Math.max(0, Math.min(1, payload / Number(agv.max_payload_kg || 1))) : 0;
  const whPerM = agv ? Number(agv.energy_consumption_empty_wh_per_m || 0) + loadRatio *
    (Number(agv.energy_consumption_loaded_wh_per_m || 0) - Number(agv.energy_consumption_empty_wh_per_m || 0)) : null;
  const candidates = options.map(option => {
    const onward = estimateRoute(map, { from: option.node, to: request.to, payload_kg: payload }, agv);
    if (!onward.ok) return null;
    return { ...onward,
      from: { current_edge_id: edge.id, edge_progress: progress, onward_node_id: option.node },
      distance_m: round(option.distance + onward.distance_m),
      estimated_time_s: round(option.distance / speed + onward.estimated_time_s, 1),
      estimated_energy_wh: whPerM === null ? null : round(option.distance * whPerM + onward.estimated_energy_wh, 2),
      edge_path: [edge.id, ...onward.edge_path],
      partial_edge: { edge_id: edge.id, direction: option.direction, distance_m: round(option.distance) }
    };
  }).filter(Boolean);
  if (!candidates.length) return { ok: false, error: 'Không tìm được đường từ cạnh hiện tại tới điểm lấy hàng.' };
  return candidates.reduce((best, item) => item.distance_m < best.distance_m ? item : best);
}
function validateAgvReferences(map, agvs) {
  const nodeById = new Map((map.nodes || []).map(node => [node.id, node])), stationIds = new Set((map.stations || []).map(station => station.id));
  const issues = [];
  for (const agv of agvs || []) {
    if (agv.initial_map_id !== map.map_id) issues.push(`${agv.agv_id}: initial_map_id không khớp map hiện tại.`);
    const initialNode = nodeById.get(agv.initial_node_id);
    if (!initialNode) issues.push(`${agv.agv_id}: initial_node_id không tồn tại trong D3.`);
    else if (distance(initialNode, { x_m: agv.initial_x_m, y_m: agv.initial_y_m }) > 0.01) issues.push(`${agv.agv_id}: tọa độ khởi tạo không trùng initial_node_id.`);
    if (!stationIds.has(agv.charging_station_id)) issues.push(`${agv.agv_id}: charging_station_id không tồn tại trong D3.`);
    if (!insideMap(map, agv.initial_x_m, agv.initial_y_m)) issues.push(`${agv.agv_id}: tọa độ khởi tạo nằm ngoài map.`);
    if (!(Number(agv.initial_heading_deg) >= 0 && Number(agv.initial_heading_deg) < 360)) issues.push(`${agv.agv_id}: hướng khởi tạo phải trong khoảng 0–359 độ.`);
  }
  return issues;
}

module.exports = { loadCurrentMap, loadMap, listMaps, validateMap, saveMap, estimateRoute, estimateRouteFromPosition, validateAgvReferences };
