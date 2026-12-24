const fs = require('./persistent-fs');
const path = require('node:path');
const warehouse = require('./warehouse-store');
const { LOAD_SECONDS, UNLOAD_SECONDS } = require('./task-timing');

const FILE = process.env.AGV_DISPATCH_FILE || path.join(process.env.AGV_SIM_DIR
  ? path.resolve(process.env.AGV_SIM_DIR) : path.resolve(__dirname, '../../data/agv/simulation'), 'dispatches.json');
const round = (value, digits = 3) => Number(value.toFixed(digits));

function load() {
  const { revision, records } = readFile();
  return { revision, records };
}
// records: lệnh của lần chạy hiện tại. archive: lệnh của các lần chạy trước khi đặt lại, chỉ để tra cứu các đợt ghép.
function readFile() {
  if (!fs.existsSync(FILE)) return { revision: 0, records: [], archive: [] };
  const value = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  return { revision: Number(value.revision || 0), records: value.records || [], archive: value.archive || [] };
}
function loadArchive() { return readFile().archive; }
// Người gọi chỉ sửa lệnh hiện tại thì phần lưu trữ được giữ nguyên.
function save(input) {
  const archive = input.archive ?? readFile().archive;
  const value = { revision: input.revision, records: input.records, ...(archive.length ? { archive } : {}) };
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const temporary = `${FILE}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(temporary, FILE);
}
function leg(map, agv, route, id, phase, startedAt, startEdgeProgress = null) {
  if (!route.ok) throw new Error(route.error || 'Không tìm được tuyến mô phỏng.');
  const byEdge = new Map(map.edges.map(edge => [edge.id, edge]));
  const steps = route.edge_path.map((edgeId, index) => {
    const edge = byEdge.get(edgeId);
    let from, to, startFraction = 0;
    if (index === 0 && route.partial_edge) {
      const reverse = route.partial_edge.direction === 'reverse';
      from = reverse ? edge.to : edge.from;
      to = reverse ? edge.from : edge.to;
      startFraction = reverse ? 1 - startEdgeProgress : startEdgeProgress;
    } else {
      const offset = route.partial_edge ? index - 1 : index;
      from = route.node_path[offset]; to = route.node_path[offset + 1];
    }
    const length = Number(edge.length_m);
    const speed = Math.min(Number(agv.nominal_speed_mps), Number(agv.max_speed_mps), Number(edge.speed_limit_mps)) * 0.9;
    if (!(speed > 0)) throw new Error(`${agv.agv_id}: tốc độ trên ${edgeId} không hợp lệ.`);
    return { edge_id: edgeId, from_node_id: from, to_node_id: to, length_m: length,
      start_fraction: startFraction, duration_s: length * (1 - startFraction) / speed,
      speed_mps: speed, reverse: edge.from !== from };
  });
  return { route_id: id, phase, started_elapsed_s: startedAt,
    duration_s: steps.reduce((sum, step) => sum + step.duration_s, 0), steps };
}
function buildRecord({ pair, task, agv, sample, map, elapsedS, runId }) {
  const emptyRoute = warehouse.estimateRouteFromPosition(map, { current_node_id: sample.current_edge_id ? null : sample.current_node_id,
    current_edge_id: sample.current_edge_id, edge_progress: sample.edge_progress,
    to: task.start_node_id, payload_kg: 0 }, agv);
  const loadedRoute = warehouse.estimateRoute(map,
    { from: task.start_node_id, to: task.destination_node_id, payload_kg: task.weight_kg }, agv);
  const station = (map.stations || []).find(item => item.id === agv.charging_station_id);
  if (!station) throw new Error(`${agv.agv_id}: không có trạm đậu hợp lệ.`);
  const returnRoute = warehouse.estimateRoute(map,
    { from: task.destination_node_id, to: station.node_id, payload_kg: 0 }, agv);
  const stem = `DISPATCH-${task.task_id}-${agv.agv_id}`;
  const empty = leg(map, agv, emptyRoute, `${stem}-PICKUP`, 'to_pickup', elapsedS, Number(sample.edge_progress));
  const loaded = leg(map, agv, loadedRoute, `${stem}-DELIVERY`, 'to_dropoff',
    elapsedS + empty.duration_s + LOAD_SECONDS);
  const unloadingAt = loaded.started_elapsed_s + loaded.duration_s;
  const completedAt = unloadingAt + UNLOAD_SECONDS;
  const home = leg(map, agv, returnRoute, `${stem}-HOME`, 'to_charger', completedAt);
  return {
    dispatch_id: stem, run_id: runId, map_id: map.map_id, map_version: map.version,
    task_id: task.task_id, agv_id: agv.agv_id, started_elapsed_s: elapsedS,
    loading_at_s: elapsedS + empty.duration_s, delivery_at_s: unloadingAt,
    completed_elapsed_s: completedAt, finish_elapsed_s: completedAt + home.duration_s,
    start_battery_wh: Number(sample.battery_energy_wh || agv.battery_capacity_wh * sample.battery_soc_pct / 100),
    start_x_m: Number(sample.x_m), start_y_m: Number(sample.y_m),
    weight_kg: Number(task.weight_kg), empty_distance_m: pair.empty_distance_m,
    delivery_distance_m: pair.delivery_distance_m, return_distance_m: returnRoute.distance_m,
    pickup_node_id: task.start_node_id, destination_node_id: task.destination_node_id,
    parking_node_id: station.node_id,
    agv: {
      battery_capacity_wh: Number(agv.battery_capacity_wh), idle_power_w: Number(agv.idle_power_w),
      max_payload_kg: Number(agv.max_payload_kg),
      energy_consumption_empty_wh_per_m: Number(agv.energy_consumption_empty_wh_per_m),
      energy_consumption_loaded_wh_per_m: Number(agv.energy_consumption_loaded_wh_per_m)
    }, legs: [empty, loaded, home]
  };
}
// Cùng nhiệm vụ có thể được giao lại cho cùng xe (sau sự cố, sau khi đặt lại): mỗi lệnh phải có mã riêng.
function uniqueRecord(record, existing) {
  const used = new Set(existing.map(item => item.dispatch_id));
  if (!used.has(record.dispatch_id)) return record;
  let number = 2;
  while (used.has(`${record.dispatch_id}-${number}`)) number++;
  const id = `${record.dispatch_id}-${number}`;
  return { ...record, dispatch_id: id,
    legs: record.legs.map(item => ({ ...item, route_id: item.route_id.replace(record.dispatch_id, id) })) };
}
// Dời mốc thời gian của một lệnh về trước `seconds` giây, giữ nguyên trạng thái của xe tại thời điểm đó.
function shiftRecord(record, seconds) {
  const next = { ...record, legs: record.legs.map(item => ({ ...item, started_elapsed_s: item.started_elapsed_s - seconds })) };
  for (const field of ['started_elapsed_s', 'loading_at_s', 'delivery_at_s', 'completed_elapsed_s', 'finish_elapsed_s',
    'cancelled_elapsed_s', 'fault_cleared_elapsed_s']) if (next[field] != null) next[field] -= seconds;
  return next;
}
function pose(record, elapsedS, map) {
  if (elapsedS < record.started_elapsed_s) return null;
  const observedS = elapsedS;
  const cancelled = record.cancelled_elapsed_s != null && elapsedS >= record.cancelled_elapsed_s;
  if (cancelled) elapsedS = record.cancelled_elapsed_s;
  const byNode = new Map(map.nodes.map(node => [node.id, node]));
  const agv = record.agv;
  let x = record.start_x_m, y = record.start_y_m, heading = 0, edgeId = null, edgeProgress = null;
  let nodeId = null, routeId = null, speed = 0, traveledEmpty = 0, traveledLoaded = 0;
  let phase = 'to_pickup', taskId = record.task_id, payload = 0, operating = 'working';
  for (let legIndex = 0; legIndex < record.legs.length; legIndex++) {
    const leg = record.legs[legIndex];
    if (elapsedS < leg.started_elapsed_s) {
      phase = legIndex === 1 ? 'loading' : 'unloading';
      nodeId = legIndex === 1 ? record.pickup_node_id : record.destination_node_id;
      break;
    }
    let remaining = Math.min(leg.duration_s, Math.max(0, elapsedS - leg.started_elapsed_s));
    for (const step of leg.steps) {
      const traversed = Math.min(step.duration_s, remaining);
      const fraction = step.start_fraction + (1 - step.start_fraction) * (step.duration_s ? traversed / step.duration_s : 1);
      const from = byNode.get(step.from_node_id), to = byNode.get(step.to_node_id);
      x = from.x_m + (to.x_m - from.x_m) * fraction;
      y = from.y_m + (to.y_m - from.y_m) * fraction;
      heading = (360 - Math.atan2(to.y_m - from.y_m, to.x_m - from.x_m) * 180 / Math.PI) % 360;
      const distance = step.length_m * (fraction - step.start_fraction);
      if (legIndex === 1) traveledLoaded += distance;
      else traveledEmpty += distance;
      remaining -= traversed;
      if (traversed + 1e-8 < step.duration_s) {
        edgeId = step.edge_id; edgeProgress = step.reverse ? 1 - fraction : fraction;
        routeId = leg.route_id; speed = step.speed_mps; nodeId = null; break;
      }
      nodeId = step.to_node_id;
    }
    if (elapsedS < leg.started_elapsed_s + leg.duration_s) {
      phase = leg.phase; payload = legIndex === 1 ? record.weight_kg : 0;
      break;
    }
    edgeId = null; edgeProgress = null; routeId = null; speed = 0;
    nodeId = legIndex === 0 ? record.pickup_node_id : legIndex === 1 ? record.destination_node_id
      : record.parking_node_id;
    if (legIndex === 0) { phase = 'loading'; payload = 0; }
    if (legIndex === 1) { phase = 'unloading'; payload = record.weight_kg; }
  }
  if (elapsedS >= record.completed_elapsed_s) {
    taskId = null; payload = 0;
    if (elapsedS >= record.finish_elapsed_s) {
      phase = null; operating = 'idle'; speed = 0;
      nodeId = record.parking_node_id || record.destination_node_id;
      edgeId = null; edgeProgress = null; routeId = null;
    }
  }
  if (cancelled) {
    taskId = null; phase = null; speed = 0; routeId = null;
    const unresolvedFault = record.faulted && (record.fault_cleared_elapsed_s == null || observedS < record.fault_cleared_elapsed_s);
    operating = unresolvedFault ? 'fault' : 'idle';
    payload = unresolvedFault && record.fault_picked_up ? record.weight_kg : 0;
  }
  const idleSeconds = Math.max(0, Math.min(elapsedS, record.finish_elapsed_s) - record.started_elapsed_s);
  const loadedRate = agv.energy_consumption_empty_wh_per_m + record.weight_kg / agv.max_payload_kg *
    (agv.energy_consumption_loaded_wh_per_m - agv.energy_consumption_empty_wh_per_m);
  const energy = Math.max(0, record.start_battery_wh - traveledEmpty * agv.energy_consumption_empty_wh_per_m
    - traveledLoaded * loadedRate - idleSeconds * agv.idle_power_w / 3600);
  return {
    x_m: round(x), y_m: round(y), heading_deg: round(heading, 1),
    current_node_id: nodeId, current_edge_id: edgeId, edge_progress: edgeProgress === null ? null : round(edgeProgress, 5),
    speed_mps: round(speed), battery_energy_wh: round(energy),
    battery_soc_pct: round(energy / agv.battery_capacity_wh * 100), operating_state: operating,
    task_id: taskId, task_phase: phase, route_id: routeId, payload_kg: payload,
    load_state: payload ? 'loaded' : 'empty', fault_code: operating === 'fault' ? 'TASK_FAULT' : null, source: 'simulation_dispatch'
  };
}
function carriedBattery(records, map) {
  const latest = new Map(), result = new Map();
  for (const record of records) {
    const other = latest.get(record.agv_id);
    if (!other || record.started_elapsed_s >= other.started_elapsed_s) latest.set(record.agv_id, record);
  }
  for (const [agvId, record] of latest) {
    // Điểm trên tuyến cũ có thể không còn trong bản đồ mới; khi đó giữ mức pin nền.
    const known = new Set(map.nodes.map(node => node.id));
    if (!record.legs.every(leg => leg.steps.every(step => known.has(step.from_node_id) && known.has(step.to_node_id)))) continue;
    const { battery_energy_wh, battery_soc_pct } = pose(record, record.finish_elapsed_s, map);
    result.set(agvId, { battery_energy_wh, battery_soc_pct });
  }
  return result;
}
function apply(base, map, dispatches) {
  const records = dispatches.records.filter(record => record.map_id === map.map_id && record.map_version === map.version);
  // Lệnh của bản đồ cũ đã xong hết khi bản đồ được đổi: xe đậu ở trạm, chỉ còn mức pin là đi tiếp sang bản đồ mới.
  const carried = carriedBattery(dispatches.records.filter(record => !records.includes(record)), map);
  if (carried.size) base = { ...base, telemetry: base.telemetry.map(row => carried.has(row.agv_id)
    ? { ...row, ...carried.get(row.agv_id) } : row) };
  if (!records.length) return { ...base, manifest: { ...base.manifest, dispatch_revision: dispatches.revision } };
  const interval = base.manifest.sample_interval_s;
  const duration = Math.max(base.manifest.duration_s, ...records.map(record => Math.ceil(record.finish_elapsed_s / interval) * interval));
  const baseRows = new Map(base.telemetry.map(row => [`${row.agv_id}:${row.elapsed_s}`, row]));
  const last = new Map(base.telemetry.filter(row => row.elapsed_s === base.manifest.duration_s).map(row => [row.agv_id, row]));
  const recordsByAgv = new Map();
  for (const record of records) {
    const list = recordsByAgv.get(record.agv_id) || []; list.push(record); recordsByAgv.set(record.agv_id, list);
  }
  for (const list of recordsByAgv.values()) list.sort((a, b) => a.started_elapsed_s - b.started_elapsed_s);
  const telemetry = [];
  for (let t = 0; t <= duration; t += interval) {
    for (const agvId of base.manifest.agv_ids || [...new Set(base.telemetry.map(row => row.agv_id))]) {
      const original = baseRows.get(`${agvId}:${t}`) || last.get(agvId);
      const row = { ...original, elapsed_s: t, seq: t / interval + 1,
        timestamp: new Date(Date.parse(base.manifest.start_at) + t * 1000).toISOString() };
      if (t > base.manifest.duration_s) { row.speed_mps = 0; row.route_id = null;
        if (row.operating_state === 'working') row.operating_state = 'paused'; }
      const active = (recordsByAgv.get(agvId) || []).filter(record => record.started_elapsed_s <= t).at(-1);
      if (active) Object.assign(row, pose(active, t, map));
      telemetry.push(row);
    }
  }
  const route_steps = [...base.route_steps];
  const events = [...base.events];
  let eventNumber = 1;
  const event = (record, elapsed, type, routeId = null) => ({
    event_id: `DISPATCH-EVT-${eventNumber++}`, run_id: base.manifest.run_id,
    timestamp: new Date(Date.parse(base.manifest.start_at) + elapsed * 1000).toISOString(),
    elapsed_s: round(elapsed), agv_id: record.agv_id, task_id: record.task_id,
    route_id: routeId, event_type: type, reason_code: null
  });
  for (const record of records) {
    for (const leg of record.legs) leg.steps.forEach((step, index) => route_steps.push({
      run_id: base.manifest.run_id, route_id: leg.route_id,
      planned_at: new Date(Date.parse(base.manifest.start_at) + leg.started_elapsed_s * 1000).toISOString(),
      agv_id: record.agv_id, task_id: record.task_id, leg: leg.phase,
      step_order: index + 1, edge_id: step.edge_id, from_node_id: step.from_node_id,
      to_node_id: step.to_node_id, length_m: step.length_m, reverse: step.reverse,
      map_id: map.map_id, map_version: map.version
    }));
    events.push(event(record, record.started_elapsed_s, 'task_assigned'));
    if (record.cancelled_elapsed_s != null) { events.push(event(record, record.cancelled_elapsed_s, 'task_cancelled')); continue; }
    events.push(event(record, record.loading_at_s, 'loading_started'));
    events.push(event(record, record.loading_at_s + LOAD_SECONDS, 'loading_completed'));
    events.push(event(record, record.delivery_at_s, 'arrived_dropoff'));
    events.push(event(record, record.delivery_at_s, 'unloading_started'));
    events.push(event(record, record.completed_elapsed_s, 'unloading_completed'));
    events.push(event(record, record.completed_elapsed_s, 'task_completed'));
    const home = record.legs.find(leg => leg.phase === 'to_charger');
    if (home) {
      events.push(event(record, home.started_elapsed_s, 'route_started', home.route_id));
      events.push(event(record, record.finish_elapsed_s, 'arrived_charger', home.route_id));
    }
  }
  events.sort((a, b) => a.elapsed_s - b.elapsed_s);
  return { manifest: { ...base.manifest, duration_s: duration, end_at: new Date(Date.parse(base.manifest.start_at) + duration * 1000).toISOString(),
    telemetry_rows: telemetry.length, route_step_rows: route_steps.length, event_rows: events.length,
    dispatch_revision: dispatches.revision }, telemetry, route_steps, events };
}
function projectTasks(tasks, elapsedS, dispatches) {
  const byTask = new Map(dispatches.records.map(record => [record.task_id, record]));
  return tasks.map(task => {
    if (task.incident_id) return task;
    const record = byTask.get(task.task_id);
    if (!record || !task.assigned_agv) return task;
    if (task.status === 'Hoàn thành') return { ...task, progress_percent: 100 };
    if (task.status === 'Đã hủy') return task;
    const untilDone = record.completed_elapsed_s - record.started_elapsed_s;
    const progress = Math.max(0, Math.min(100, Math.round((elapsedS - record.started_elapsed_s) / untilDone * 100)));
    return { ...task, status: elapsedS >= record.completed_elapsed_s ? 'Hoàn thành'
      : elapsedS >= record.started_elapsed_s ? 'Đang thực hiện' : 'Đã phân công',
    progress_percent: progress };
  });
}

module.exports = { FILE, load, loadArchive, save, uniqueRecord, shiftRecord, buildRecord, pose, apply, projectTasks, leg };
