// Kịch bản va kệ: sau khi sự cố được ghi nhận, nhân viên đưa AGV lỗi về trạm; nhiệm vụ bị gián đoạn
// được đưa vào hàng đợi và ghép lại bằng thuật toán ghép cặp có sẵn (matching-service). AGV được chọn
// chạy nhiệm vụ đó theo tuyến do thuật toán tìm đường của hệ thống tính (tránh đoạn đang phong tỏa).
const matchingService = require('./matching-service');
const { findRoute } = require('./sandbox-detour');
const { LOAD_SECONDS, UNLOAD_SECONDS } = require('./task-timing');

const SPEED_FACTOR = 0.9;          // giống bộ tạo dataset: xe chạy 90% tốc độ cho phép
const LOADING_S = LOAD_SECONDS, UNLOADING_S = UNLOAD_SECONDS;
const round = (value, digits = 3) => Number(Number(value).toFixed(digits));
const headingOf = (a, b) => round((360 - Math.atan2(b.y_m - a.y_m, b.x_m - a.x_m) * 180 / Math.PI) % 360, 1);
const STATUS = { idle: 'idle', working: 'busy', charging: 'charging', fault: 'fault', maintenance: 'maintenance', paused: 'paused' };

// Bản đồ cho bước ghép: đoạn phong tỏa bị tắt. Nếu không còn đường đúng chiều thì cho đi ngược chiều
// các đoạn một chiều (giống cách tính đường vòng).
function blockedMap(map, blockedEdges) {
  return { ...map, edges: map.edges.map(edge => blockedEdges.includes(edge.id) ? { ...edge, enabled: false } : edge) };
}
function relaxedMap(map, blockedEdges) {
  return { ...map, edges: map.edges.map(edge => blockedEdges.includes(edge.id) ? { ...edge, enabled: false }
    : { ...edge, direction: 'bidirectional' }) };
}

// Ghép lại nhiệm vụ bằng matching-service.preview với trạng thái AGV tại giây `second`.
function rematch({ map, agvs, rows, task, blockedEdges, now }) {
  const states = rows.map(row => ({ agv_id: row.agv_id,
    status: row.task_id && row.operating_state === 'idle' ? 'busy' : STATUS[row.operating_state] || 'unknown',
    task_id: row.task_id || null, current_node_id: row.current_node_id || '', current_edge_id: row.current_node_id ? '' : row.current_edge_id || '',
    edge_progress: row.current_node_id ? null : row.edge_progress, battery_pct: row.battery_soc_pct }));
  const fleet = agvs.map(agv => ({ ...agv, enabled: agv.enabled !== false && String(agv.enabled).toLowerCase() !== 'false' }));
  const queued = { task_id: task.task_id, status: 'queued', map_id: map.map_id, map_version: map.version,
    start_node_id: task.from, destination_node_id: task.to, weight_kg: task.payload_kg,
    priority: { level: 'Cao' }, requested_at: new Date(now).toISOString(), deadline_at: new Date(now + 3600e3).toISOString() };
  let result = matchingService.preview({ tasks: [queued], agvs: fleet, map: blockedMap(map, blockedEdges), states,
    source: 'simulation_requeue', now });
  let reversed = false;
  if (result.ok && !result.pairs.length && /đường/i.test(result.waiting[0]?.reason || '')) {
    const relaxed = matchingService.preview({ tasks: [queued], agvs: fleet, map: relaxedMap(map, blockedEdges), states,
      source: 'simulation_requeue', now });
    if (relaxed.ok && relaxed.pairs.length) { result = relaxed; reversed = true; }
  }
  return { ...result, task: queued, reverse_allowed: reversed };
}

// Năng lượng theo quãng đường (Wh/m rỗng hoặc có tải) như mô hình pin của bộ tạo dataset.
function applyEnergy(segments, agv, startRow) {
  const capacity = Number(agv.battery_capacity_wh) || 1;
  let energy = Number(startRow.battery_energy_wh ?? capacity * Number(startRow.battery_soc_pct) / 100);
  for (const segment of segments) {
    segment.energyStart = energy;
    const perM = segment.payload > 0 ? Number(agv.energy_consumption_loaded_wh_per_m) : Number(agv.energy_consumption_empty_wh_per_m);
    const used = segment.kind === 'move' ? (Number.isFinite(perM) ? perM : 0.5) * segment.length
      : (Number(agv.idle_power_w) || 0) * segment.duration / 3600;
    energy -= used; segment.energyEnd = energy;
  }
  return capacity;
}

// Lập chuyến cho AGV được ghép: về điểm lấy hàng → bốc hàng → giao → dỡ hàng → về trạm sạc.
function planMission({ map, agv, startRow, startS, task, blockedEdges, interval, runTag, reopenS }) {
  const nodes = new Map(map.nodes.map(node => [node.id, node]));
  const edges = new Map(map.edges.map(edge => [edge.id, edge]));
  const charger = (map.stations || []).find(station => station.id === agv.charging_station_id)?.node_id || startRow.current_node_id;
  const nominal = Number(agv.nominal_speed_mps) || 1;
  const segments = [], events = [], routes = [];
  let clock = 0, reversedEdges = [];
  const legs = [
    { phase: 'to_pickup', from: startRow.current_node_id, to: task.from, payload: 0, arrive: 'arrived_pickup', dwell: LOADING_S,
      dwellPhase: 'loading', dwellEvents: ['loading_started', 'loading_completed'] },
    { phase: 'to_dropoff', from: task.from, to: task.to, payload: task.payload_kg, arrive: 'arrived_dropoff', dwell: UNLOADING_S,
      dwellPhase: 'unloading', dwellEvents: ['unloading_started', 'unloading_completed', 'task_completed'] },
    { phase: 'to_charger', from: task.to, to: charger, payload: 0, arrive: 'arrived_charger', dwell: 0 },
  ];
  events.push({ type: 'task_assigned', at: 0, reason: 'reassigned_after_incident' });
  for (const [index, leg] of legs.entries()) {
    if (!leg.from || leg.from === leg.to) continue;
    // Đường mở lại (reopenS, tính từ lúc nhận việc): chặng bắt đầu sau đó đi bình thường, chặng đang chạy
    // tính lại từ nút đầu tiên xe tới sau thời điểm mở.
    const open = reopenS !== undefined && clock >= reopenS;
    const found = findRoute(map, { from: leg.from, to: leg.to, payload_kg: leg.payload,
      blocked_edges: open ? [] : blockedEdges }, agv);
    let plan = found.plan, reversed = found.reversedEdges;
    if (!plan.ok) return { ok: false, reason: plan.error || 'Không tìm được đường.' };
    if (!open && reopenS !== undefined) {
      let reach = clock;
      for (let k = 1; k < plan.node_path.length - 1; k++) {
        const edge = edges.get(plan.edge_path[k - 1]);
        reach += Number(edge.length_m) / (Math.min(nominal, Number(edge.speed_limit_mps) || nominal) * SPEED_FACTOR);
        if (reach < reopenS) continue;
        const rest = findRoute(map, { from: plan.node_path[k], to: leg.to, payload_kg: leg.payload, blocked_edges: [] }, agv);
        if (rest.plan.ok) {
          reversed = [...reversed.filter(id => plan.edge_path.slice(0, k).includes(id)), ...rest.reversedEdges];
          plan = { ...plan, edge_path: [...plan.edge_path.slice(0, k), ...rest.plan.edge_path],
            node_path: [...plan.node_path.slice(0, k), ...rest.plan.node_path] };
        }
        break;
      }
    }
    reversedEdges = [...reversedEdges, ...reversed];
    const routeId = `REASSIGN-${startRow.agv_id}-${index + 1}-${runTag}`;
    routes.push({ route_id: routeId, steps: plan.edge_path.map((edgeId, i) => ({ route_id: routeId, agv_id: startRow.agv_id,
      step_order: i + 1, edge_id: edgeId, from_node_id: plan.node_path[i], to_node_id: plan.node_path[i + 1],
      length_m: Number(edges.get(edgeId).length_m), reverse: edges.get(edgeId).from !== plan.node_path[i] })) });
    events.push({ type: 'route_started', at: clock, route_id: routeId });
    plan.edge_path.forEach((edgeId, i) => {
      const edge = edges.get(edgeId), from = nodes.get(plan.node_path[i]), to = nodes.get(plan.node_path[i + 1]);
      const length = Number(edge.length_m) || Math.hypot(to.x_m - from.x_m, to.y_m - from.y_m);
      const speed = Math.min(nominal, Number(edge.speed_limit_mps) || nominal) * SPEED_FACTOR;
      segments.push({ kind: 'move', edge, ends: [nodes.get(edge.from), nodes.get(edge.to)], from, to, fromId: from.id, toId: to.id, length, speed, start: clock,
        duration: length / speed, phase: leg.phase, payload: leg.payload, route_id: routeId, destination: leg.to });
      clock += length / speed;
    });
    events.push({ type: leg.arrive, at: clock });
    if (leg.dwell) {
      const node = nodes.get(leg.to);
      segments.push({ kind: 'dwell', node, nodeId: leg.to, start: clock, duration: leg.dwell, phase: leg.dwellPhase,
        payload: leg.dwellPhase === 'loading' ? 0 : leg.payload });
      events.push({ type: leg.dwellEvents[0], at: clock });
      clock += leg.dwell;
      for (const type of leg.dwellEvents.slice(1)) events.push({ type, at: clock });
    }
  }
  const capacity = applyEnergy(segments, agv, startRow);
  const duration = Math.max(interval, Math.ceil(clock / interval) * interval);
  return { ok: true, agv_id: startRow.agv_id, task_id: task.task_id, start_s: startS, duration_s: duration, travel_s: round(clock, 1),
    end_s: startS + duration, charger, reversed_edges: [...new Set(reversedEdges)], segments, events, routes,
    capacity, base: startRow, length_m: round(segments.reduce((sum, item) => sum + (item.length || 0), 0)) };
}

// Rớt hàng: nhân viên kho xếp hàng lên lại đúng AGV đã làm rơi. AGV ghi nhận đủ tải rồi chạy tiếp phần
// tuyến còn dở (từ chính điểm rớt) → giao hàng → dỡ hàng → về trạm sạc. Dùng lại các bước tuyến gốc.
const RELOAD_CHECK_S = 2;
function planResume({ map, agv, faultRow, beforeRow, steps, task, startS, interval, runTag }) {
  const nodes = new Map(map.nodes.map(node => [node.id, node]));
  const edges = new Map(map.edges.map(edge => [edge.id, edge]));
  const index = (steps || []).findIndex(step => step.edge_id === faultRow.current_edge_id);
  if (index < 0) return { ok: false, reason: 'Không xác định được tuyến đang chạy dở.' };
  const nominal = Number(agv.nominal_speed_mps) || 1;
  const payload = Number(beforeRow.payload_kg) || 0;
  const agvId = faultRow.agv_id;
  const endsOf = edge => [nodes.get(edge.from), nodes.get(edge.to)];
  const speedOn = edge => Math.min(nominal, Number(edge.speed_limit_mps) || nominal) * SPEED_FACTOR;
  const segments = [], events = [], routes = [];
  const routeId = `RESUME-${agvId}-1-${runTag}`;
  const remaining = steps.slice(index).map((step, i) => ({ ...step, route_id: routeId, agv_id: agvId, step_order: i + 1 }));
  routes.push({ route_id: routeId, steps: remaining });
  const first = edges.get(remaining[0].edge_id);
  segments.push({ kind: 'hold', edge: first, ends: endsOf(first), point: { x_m: faultRow.x_m, y_m: faultRow.y_m },
    progress: faultRow.edge_progress, toId: faultRow.next_node_id || remaining[0].to_node_id, start: 0,
    duration: RELOAD_CHECK_S, length: 0, phase: 'to_dropoff', payload, route_id: routeId, destination: task.to });
  events.push({ type: 'cargo_reloaded', at: 0, reason: 'reloaded_by_staff' });
  let clock = RELOAD_CHECK_S;
  events.push({ type: 'task_resumed', at: clock, reason: 'full_load_detected' }, { type: 'route_started', at: clock, route_id: routeId });
  remaining.forEach((step, i) => {
    const edge = edges.get(step.edge_id), from = i === 0 ? { x_m: faultRow.x_m, y_m: faultRow.y_m } : nodes.get(step.from_node_id);
    const to = nodes.get(step.to_node_id);
    const length = i === 0 ? Math.hypot(to.x_m - from.x_m, to.y_m - from.y_m) : Number(edge.length_m) || Math.hypot(to.x_m - from.x_m, to.y_m - from.y_m);
    const speed = speedOn(edge);
    segments.push({ kind: 'move', edge, ends: endsOf(edge), from, to, fromId: step.from_node_id, toId: step.to_node_id, length, speed,
      start: clock, duration: length / speed, phase: 'to_dropoff', payload, route_id: routeId, destination: task.to });
    clock += length / speed;
  });
  events.push({ type: 'arrived_dropoff', at: clock }, { type: 'unloading_started', at: clock });
  segments.push({ kind: 'dwell', node: nodes.get(task.to), nodeId: task.to, start: clock, duration: UNLOADING_S, phase: 'unloading', payload });
  clock += UNLOADING_S;
  events.push({ type: 'unloading_completed', at: clock }, { type: 'task_completed', at: clock });
  const charger = (map.stations || []).find(station => station.id === agv.charging_station_id)?.node_id || task.to;
  let reversedEdges = [];
  if (charger !== task.to) {
    const { plan, reversedEdges: reversed } = findRoute(map, { from: task.to, to: charger, payload_kg: 0, blocked_edges: [] }, agv);
    if (plan.ok) {
      reversedEdges = reversed;
      const homeId = `RESUME-${agvId}-2-${runTag}`;
      routes.push({ route_id: homeId, steps: plan.edge_path.map((edgeId, i) => ({ route_id: homeId, agv_id: agvId,
        step_order: i + 1, edge_id: edgeId, from_node_id: plan.node_path[i], to_node_id: plan.node_path[i + 1],
        length_m: Number(edges.get(edgeId).length_m), reverse: edges.get(edgeId).from !== plan.node_path[i] })) });
      events.push({ type: 'route_started', at: clock, route_id: homeId });
      plan.edge_path.forEach((edgeId, i) => {
        const edge = edges.get(edgeId), from = nodes.get(plan.node_path[i]), to = nodes.get(plan.node_path[i + 1]);
        const length = Number(edge.length_m) || Math.hypot(to.x_m - from.x_m, to.y_m - from.y_m), speed = speedOn(edge);
        segments.push({ kind: 'move', edge, ends: endsOf(edge), from, to, fromId: from.id, toId: to.id, length, speed, start: clock,
          duration: length / speed, phase: 'to_charger', payload: 0, route_id: homeId, destination: charger });
        clock += length / speed;
      });
      events.push({ type: 'arrived_charger', at: clock });
    }
  }
  const capacity = applyEnergy(segments, agv, faultRow);
  const duration = Math.max(interval, Math.ceil(clock / interval) * interval);
  return { ok: true, tag: 'resumed', agv_id: agvId, task_id: task.task_id, start_s: startS, duration_s: duration, travel_s: round(clock, 1),
    end_s: startS + duration, charger: segments.at(-1).kind === 'move' ? charger : task.to, resume_at_s: startS + RELOAD_CHECK_S,
    reversed_edges: [...new Set(reversedEdges)], segments, events, routes, capacity, base: faultRow,
    length_m: round(segments.reduce((sum, item) => sum + (item.length || 0), 0)), weight_kg: payload };
}

// Dòng telemetry của xe sau t giây kể từ lúc nhận lại nhiệm vụ.
function missionRow(mission, t) {
  const { segments, base, capacity } = mission;
  const total = segments.at(-1).start + segments.at(-1).duration;
  const done = t >= total;
  let segment = segments.at(-1), traveled = 0;
  for (const item of segments) { if (t < item.start + item.duration) { segment = item; break; } traveled += item.length || 0; }
  const into = Math.max(0, Math.min(segment.duration, t - segment.start));
  const share = segment.duration ? into / segment.duration : 1;
  const energy = round(segment.energyStart + (segment.energyEnd - segment.energyStart) * (done ? 1 : share));
  const common = { ...base, battery_energy_wh: energy, battery_soc_pct: round(energy / capacity * 100),
    traffic_hold: null, estimated_free_in_s: null, fault_code: null, [mission.tag || 'reassigned']: { task_id: mission.task_id } };
  if (done) {
    const node = segment.to || segment.node;
    return { ...common, x_m: round(node.x_m), y_m: round(node.y_m), current_node_id: mission.charger, current_edge_id: null,
      edge_progress: null, next_node_id: null, speed_mps: 0, operating_state: 'idle', task_id: null, task_phase: null,
      route_id: null, destination_node_id: null, route_remaining_m: null, route_eta_s: null, load_state: 'empty', payload_kg: 0,
      distance_traveled_m: round(Number(base.distance_traveled_m || 0) + mission.length_m) };
  }
  const afterDelivery = segment.phase === 'to_charger';
  const load = { task_id: afterDelivery ? null : mission.task_id, task_phase: segment.phase,
    payload_kg: segment.payload, load_state: segment.payload > 0 ? 'loaded' : 'empty', operating_state: 'working' };
  if (segment.kind === 'hold') {
    // AGV vừa nhận lại hàng: đứng yên tại điểm rớt, ghi nhận đủ tải rồi mới chạy tiếp.
    const left = segments.filter(item => item.kind === 'move' && item.route_id === segment.route_id).reduce((sum, item) => sum + item.length, 0);
    return { ...common, ...load, x_m: round(segment.point.x_m), y_m: round(segment.point.y_m),
      current_node_id: null, current_edge_id: segment.edge.id, edge_progress: segment.progress, next_node_id: segment.toId,
      speed_mps: 0, route_id: segment.route_id, destination_node_id: segment.destination,
      route_remaining_m: round(left), route_eta_s: null, distance_traveled_m: round(Number(base.distance_traveled_m || 0)) };
  }
  if (segment.kind === 'dwell') return { ...common, ...load, x_m: round(segment.node.x_m), y_m: round(segment.node.y_m),
    current_node_id: segment.nodeId, current_edge_id: null, edge_progress: null, next_node_id: null, speed_mps: 0,
    route_id: null, destination_node_id: segment.nodeId, route_remaining_m: 0, route_eta_s: 0,
    distance_traveled_m: round(Number(base.distance_traveled_m || 0) + traveled) };
  const local = into * segment.speed, ratio = segment.length ? local / segment.length : 1;
  const x = segment.from.x_m + (segment.to.x_m - segment.from.x_m) * ratio;
  const y = segment.from.y_m + (segment.to.y_m - segment.from.y_m) * ratio;
  const [a, b] = segment.ends || [segment.edge.from === segment.fromId ? segment.from : segment.to, segment.edge.from === segment.fromId ? segment.to : segment.from];
  const dx = b.x_m - a.x_m, dy = b.y_m - a.y_m, squared = dx * dx + dy * dy;
  const remaining = segments.filter(item => item.route_id === segment.route_id && item.start >= segment.start)
    .reduce((sum, item) => sum + item.length, 0) - local;
  return { ...common, ...load, x_m: round(x), y_m: round(y), heading_deg: headingOf(segment.from, segment.to),
    current_node_id: null, current_edge_id: segment.edge.id,
    edge_progress: squared ? round(Math.max(0, Math.min(1, ((x - a.x_m) * dx + (y - a.y_m) * dy) / squared)), 5) : 0,
    next_node_id: segment.toId, speed_mps: round(segment.speed), route_id: segment.route_id,
    destination_node_id: segment.destination, route_remaining_m: round(remaining), route_eta_s: round(remaining / segment.speed, 1),
    distance_traveled_m: round(Number(base.distance_traveled_m || 0) + traveled + local) };
}

module.exports = { rematch, planMission, planResume, missionRow, RELOAD_CHECK_S };
