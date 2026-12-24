// Đường vòng cho AGV trong phiên mô phỏng khi tuyến gốc đi qua đoạn đường bị phong tỏa do sự cố.
// Xe dừng ở điểm trước đoạn phong tỏa (mẫu "hold"), đi tới nút đầu đoạn đó rồi theo tuyến mới tới đích
// của tuyến gốc. Nếu không còn tuyến nào theo đúng chiều đường, cho phép đi ngược chiều các đoạn một chiều.
const warehouseStore = require('./warehouse-store');

const SPEED_FACTOR = 0.9; // giống bộ tạo dataset: xe chạy 90% tốc độ cho phép
const round = (value, digits = 3) => Number(Number(value).toFixed(digits));
const headingOf = (a, b) => round((360 - Math.atan2(b.y_m - a.y_m, b.x_m - a.x_m) * 180 / Math.PI) % 360, 1);

function findRoute(map, request, agv) {
  const plan = warehouseStore.estimateRoute(map, request, agv);
  if (plan.ok) return { plan, reversedEdges: [] };
  // Hết lựa chọn đúng chiều: mở hai chiều mọi đoạn (trừ đoạn phong tỏa) và ghi lại đoạn phải đi ngược.
  const open = { ...map, edges: map.edges.map(edge => request.blocked_edges.includes(edge.id)
    ? edge : { ...edge, direction: 'bidirectional' }) };
  const relaxed = warehouseStore.estimateRoute(open, request, agv);
  if (!relaxed.ok) return { plan: relaxed, reversedEdges: [] };
  const byId = new Map(map.edges.map(edge => [edge.id, edge]));
  const reversedEdges = relaxed.edge_path.filter((edgeId, index) => {
    const edge = byId.get(edgeId);
    return edge.direction !== 'bidirectional' && edge.from !== relaxed.node_path[index];
  });
  return { plan: relaxed, reversedEdges };
}

// Thời điểm tính lại đường: ngay khi đoạn bị phong tỏa (nếu xe đang chạy tuyến đó), hoặc ngay khi xe
// bắt đầu tuyến đó nếu tuyến được lập sau sự cố. Hệ thống điều phối biết đoạn phong tỏa nên không chờ xe tới sát.
function replanSecond({ agvId, firstBlockedS, fromS, interval, samplesAt }) {
  const rowAt = second => samplesAt(second)?.find(row => row.agv_id === agvId);
  const routeId = rowAt(firstBlockedS)?.route_id;
  let holdS = firstBlockedS - interval;
  while (holdS - interval >= fromS && routeId && rowAt(holdS - interval)?.route_id === routeId) holdS -= interval;
  return Math.max(fromS, holdS);
}

// samplesAt(second) trả các dòng telemetry tại giây đó; routeSteps(routeId) trả các bước của tuyến gốc.
// Đường mới do thuật toán tìm đường của hệ thống (warehouseStore.estimateRoute) tính, với đoạn phong tỏa bị loại.
function planDetour({ map, agv, agvId, firstBlockedS, fromS = firstBlockedS - interval, interval, blockedEdges, samplesAt, routeSteps, durationS, runTag }) {
  const holdS = replanSecond({ agvId, firstBlockedS, fromS, interval, samplesAt });
  const hold = samplesAt(holdS)?.find(row => row.agv_id === agvId);
  const entry = samplesAt(firstBlockedS)?.find(row => row.agv_id === agvId);
  if (!hold || !entry) return null;
  const steps = routeSteps(entry.route_id) || [];
  const index = steps.findIndex(step => blockedEdges.includes(step.edge_id));
  if (index < 0) return null;
  // Điểm tính lại: nút xe đang đứng, hoặc nút kế tiếp trên tuyến nếu xe đang giữa một đoạn.
  const gate = hold.current_node_id || steps.find(step => step.edge_id === hold.current_edge_id)?.to_node_id || steps[index].from_node_id;
  const destination = steps.at(-1).to_node_id;
  const { plan, reversedEdges } = findRoute(map, { from: gate, to: destination,
    payload_kg: hold.payload_kg || 0, blocked_edges: blockedEdges }, agv);
  if (!plan.ok) return { ok: false, agv_id: agvId, hold_s: holdS, reason: plan.error };

  const nodes = new Map(map.nodes.map(node => [node.id, node]));
  const edges = new Map(map.edges.map(edge => [edge.id, edge]));
  const nominal = Number(agv.nominal_speed_mps) || 1;
  const segments = [];
  const gateNode = nodes.get(gate);
  const approach = Math.hypot(gateNode.x_m - hold.x_m, gateNode.y_m - hold.y_m);
  if (approach > 1e-6) {
    const edge = edges.get(hold.current_edge_id) || edges.get(steps[Math.max(0, index - 1)]?.edge_id);
    segments.push({ edge, from: { x_m: hold.x_m, y_m: hold.y_m }, to: gateNode, fromId: null, toId: gate,
      length: approach, speed: Math.min(nominal, Number(edge?.speed_limit_mps) || nominal) * SPEED_FACTOR });
  }
  plan.edge_path.forEach((edgeId, i) => {
    const edge = edges.get(edgeId), fromId = plan.node_path[i], toId = plan.node_path[i + 1];
    const from = nodes.get(fromId), to = nodes.get(toId);
    segments.push({ edge, from, to, fromId, toId, length: Number(edge.length_m) || Math.hypot(to.x_m - from.x_m, to.y_m - from.y_m),
      speed: Math.min(nominal, Number(edge.speed_limit_mps) || nominal) * SPEED_FACTOR });
  });
  let start = 0;
  for (const segment of segments) { segment.start = start; segment.duration = segment.length / segment.speed; start += segment.duration; }
  const travelS = start, lengthM = segments.reduce((sum, item) => sum + item.length, 0);
  const durS = Math.max(interval, Math.ceil(travelS / interval) * interval);
  // Nối lại dữ liệu gốc từ lúc xe tới đích của tuyến gốc.
  let rejoinS = null;
  for (let t = firstBlockedS; t <= durationS; t += interval) {
    const row = samplesAt(t)?.find(item => item.agv_id === agvId);
    if (row?.current_node_id === destination) { rejoinS = t; break; }
  }
  const rejoin = rejoinS === null ? null : samplesAt(rejoinS).find(row => row.agv_id === agvId);
  // Mẫu cuối cùng xe còn bận (dỡ hàng, chạy tiếp...) sau khi tới đích, để phiên kéo dài đủ cho xe làm xong việc.
  let busyUntilS = rejoinS;
  if (rejoinS !== null) for (let t = rejoinS; t <= durationS; t += interval) {
    const row = samplesAt(t)?.find(item => item.agv_id === agvId);
    if (row && (row.operating_state === 'working' || row.task_id)) busyUntilS = t;
  }
  const overrunS = rejoinS === null ? 0
    : Math.max(0, holdS + Math.max(interval, Math.ceil(travelS / interval) * interval) + (busyUntilS - rejoinS) + interval - durationS);
  const routeId = `DETOUR-${agvId}-${runTag}`;
  return {
    ok: true, agv_id: agvId, route_id: routeId, hold_s: holdS, first_blocked_s: firstBlockedS,
    gate, destination, duration_s: durS, travel_s: round(travelS, 1), length_m: round(lengthM),
    rejoin_s: rejoinS, overrun_s: overrunS, reversed_edges: reversedEdges, edge_path: plan.edge_path,
    distance_offset_m: rejoin ? round(Number(hold.distance_traveled_m || 0) + lengthM - Number(rejoin.distance_traveled_m || 0)) : 0,
    steps: segments.filter(item => item.fromId).map((item, i) => ({ route_id: routeId, agv_id: agvId, step_order: i + 1,
      edge_id: item.edge.id, from_node_id: item.fromId, to_node_id: item.toId, length_m: item.length,
      reverse: item.edge.from !== item.fromId })),
    hold, rejoin, segments, nodes,
  };
}

// Dòng telemetry của xe sau t giây kể từ lúc bắt đầu đi vòng.
function detourRow(detour, t) {
  const { hold, rejoin, segments } = detour;
  const total = segments.reduce((sum, item) => sum + item.duration, 0);
  const at = Math.max(0, Math.min(t, total));
  let segment = segments.at(-1), traveled = 0;
  for (const item of segments) { if (at <= item.start + item.duration) { segment = item; break; } traveled += item.length; }
  const local = Math.max(0, Math.min(segment.length, (at - segment.start) * segment.speed));
  traveled += local;
  const ratio = segment.length ? local / segment.length : 1;
  const x = segment.from.x_m + (segment.to.x_m - segment.from.x_m) * ratio;
  const y = segment.from.y_m + (segment.to.y_m - segment.from.y_m) * ratio;
  const arrived = t >= total;
  const remaining = segments.reduce((sum, item) => sum + item.length, 0) - traveled;
  const share = total ? at / total : 1;
  const lerp = (a, b) => (Number.isFinite(Number(a)) && Number.isFinite(Number(b)) ? round(Number(a) + (Number(b) - Number(a)) * share) : a);
  // Tiến độ luôn tính theo chiều from → to của cạnh trên D3, kể cả khi xe đi ngược chiều.
  let edgeProgress = null;
  const ends = segment.edge && detour.nodes ? [detour.nodes.get(segment.edge.from), detour.nodes.get(segment.edge.to)] : [];
  if (!arrived && ends[0] && ends[1]) {
    const [a, b] = ends, dx = b.x_m - a.x_m, dy = b.y_m - a.y_m, squared = dx * dx + dy * dy;
    edgeProgress = squared ? round(Math.max(0, Math.min(1, ((x - a.x_m) * dx + (y - a.y_m) * dy) / squared)), 5) : 0;
  }
  return { ...hold, x_m: round(x), y_m: round(y), heading_deg: headingOf(segment.from, segment.to),
    current_node_id: arrived ? detour.destination : null, current_edge_id: arrived ? null : segment.edge?.id ?? null,
    edge_progress: arrived ? null : edgeProgress, next_node_id: arrived ? null : segment.toId,
    speed_mps: arrived ? 0 : round(segment.speed), operating_state: 'working',
    route_id: arrived ? null : detour.route_id, destination_node_id: detour.destination,
    route_remaining_m: arrived ? 0 : round(remaining), route_eta_s: arrived ? 0 : round(remaining / segment.speed, 1),
    estimated_free_in_s: null, distance_traveled_m: round(Number(hold.distance_traveled_m || 0) + traveled),
    battery_soc_pct: rejoin ? lerp(hold.battery_soc_pct, rejoin.battery_soc_pct) : hold.battery_soc_pct,
    battery_energy_wh: rejoin ? lerp(hold.battery_energy_wh, rejoin.battery_energy_wh) : hold.battery_energy_wh,
    traffic_hold: null, detour: { route_id: detour.route_id, reversed_edges: detour.reversed_edges } };
}

module.exports = { planDetour, detourRow, replanSecond, findRoute };
