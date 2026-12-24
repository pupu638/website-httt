// Kịch bản va kệ chạy theo luồng điều phối của hệ thống chính: cả 10 nhiệm vụ được ghép ngay từ đầu
// (việc giao ngay + việc giữ chỗ), xe dỡ hàng xong chạy thẳng sang việc kế tiếp, hết việc mới về trạm.
// AGV-02 đi đúng tuyến của dataset tới lúc va kệ; sau đó việc đã giữ chỗ cho nó được chia lại, nhiệm vụ
// dở dang lên đầu hàng đợi, xe vướng đoạn phong tỏa đi vòng, việc chưa giao được thì chờ mở đường.
// Hàm build() tất định: cùng đầu vào cho cùng kết quả, và một thao tác ghi nhận ở giây s không làm
// đổi mẫu nào trước giây s. Vì vậy mỗi bước xử lý sự cố chỉ cần dựng lại, khôi phục phiên cũng vậy.
// Kịch bản hết pin dùng cùng bộ điều phối (tham số swap): AGV-02 đang chở hàng của việc đầu thì pin tụt và
// xe đứng tại chỗ, đoạn đường đó bị phong tỏa tạm thời; nhân viên mang pin ra thay, chạy thử đạt thì xe đi
// tiếp đúng chuyến đang dở. Việc đã giữ chỗ cho AGV-02 vẫn là của nó, không chuyển cho xe khác.
const matchingService = require('./matching-service');
const queuePlan = require('./dispatch-queue');
const dynamic = require('./dynamic-simulation');
const warehouseStore = require('./warehouse-store');
const telemetryFields = require('./telemetry-fields');
const { findRoute } = require('./sandbox-detour');
const { LOAD_SECONDS, UNLOAD_SECONDS } = require('./task-timing');
const traffic = require('./traffic-boundary');

const FAULTED = 'AGV-02';
const INTERRUPTED = 'SIM-TASK-102';
const MAX_END_S = 7200;
const STOP_SHARE = 0.35;        // hết pin: xe dừng khi đã đi chừng này chặng giao (và đang xa ngã rẽ)
const STOP_BEFORE_S = 24;       // phát hiện tụt pin thì xe dừng an toàn, chừng này giây sau pin về 0%
const DROP_S = 30;              // pin tụt đột ngột về 0% trong chừng này giây
const REPAIR_WAIT_S = 900;      // chưa sửa xong thì phiên còn chạy chừng này giây sau lúc dừng
const PICKUP_TIMES = ['started_elapsed_s', 'loading_at_s', 'delivery_at_s', 'completed_elapsed_s', 'finish_elapsed_s'];
const SHELF_TASKS = [
  ['SIM-TASK-101', 'A-01', 'D1-01', 100],
  [INTERRUPTED, 'D-03', 'D2-01', 120],
  ['SIM-TASK-103', 'B-02', 'D1-02', 80],
  ['SIM-TASK-104', 'E-05', 'D1-03', 60],
  ['SIM-TASK-105', 'D-03', 'E-08', 95],
  ['SIM-TASK-106', 'C-02', 'D2-02', 80],
  ['SIM-TASK-107', 'A-05', 'D1-01', 60],
  ['SIM-TASK-108', 'E-01', 'D2-03', 50],
  ['SIM-TASK-109', 'C-06', 'D1-02', 110],
  ['SIM-TASK-110', 'D-06', 'D1-03', 130],
];
const distance = (a, b) => Math.hypot(a.x_m - b.x_m, a.y_m - b.y_m);
const clock = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const tenth = value => Math.round(value * 10) / 10;

// inputs: { recordedS, recoverS, cargo, replacementS, reopenS, releaseS } — null nghĩa là chưa xảy ra.
// swap (chỉ hết pin): { dispatched_s, arrives_s, services: [{ s, soc }] }; mốc hết pin do bộ điều phối tự xác định.
function build({ map, agvs, base, faultS, faultEdgeId, inputs = {}, towPose, towGeometry, importedTasks = null, initialPairs = null,
  swap = null }) {
  // The same queue/movement engine also runs user-imported basic tasks, without injected faults.
  const custom = importedTasks !== null;
  const TASKS = custom ? importedTasks.map(task => [task.task_id, task.start_node_id, task.destination_node_id, task.weight_kg]) : SHELF_TASKS;
  const battery = swap !== null, shelfRun = !custom && !battery;
  if (!shelfRun) { faultS = null; faultEdgeId = null; }
  let stopS = null, stalled = null, victim = null;
  const { recordedS = null, recoverS: nominalRecoverS = null, cargo = 'intact', replacementS = null, reopenS = null, releaseS = null } = inputs;
  let recoverS = null, towStartedS = null;
  const interval = base.manifest.sample_interval_s, startMs = Date.parse(base.manifest.start_at);
  const runId = base.manifest.run_id;
  const fleet = agvs.map(agv => ({ ...agv, enabled: agv.enabled !== false && String(agv.enabled).toLowerCase() !== 'false' }));
  const agvById = new Map(fleet.map(agv => [agv.agv_id, agv]));
  const nodes = new Map(map.nodes.map(node => [node.id, node]));
  const baseRows = new Map(base.telemetry.map(row => [`${row.agv_id}:${row.elapsed_s}`, row]));
  const ids = base.telemetry.filter(row => row.elapsed_s === 0).map(row => row.agv_id);
  const still = row => ({ ...row, operating_state: row.operating_state === 'charging' ? 'charging' : 'idle', task_id: null,
    task_phase: null, route_id: null, speed_mps: 0, load_state: 'empty', payload_kg: 0, fault_code: null });
  // Xe đang sạc theo dataset thì nhận việc từ lúc sạc xong.
  const chargedS = new Map(ids.map(id => {
    let s = 0;
    while (baseRows.get(`${id}:${s}`)?.operating_state === 'charging') s += interval;
    return [id, s];
  }));

  const tasks = new Map(TASKS.map(([id, from, to, weight]) => [id, { task_id: id, status: 'queued', map_id: map.map_id,
    map_version: map.version, start_node_id: from, destination_node_id: to, weight_kg: weight,
    priority: { level: 'Bình thường' }, requested_at: base.manifest.start_at,
    deadline_at: new Date(startMs + 3600e3).toISOString() }]));
  if (custom) for (const task of importedTasks) tasks.set(task.task_id, { ...task });
  const work = new Map(TASKS.map(([id]) => [id, { state: 'waiting', agv_id: null, record: null, initial: null }]));
  let records = [];
  const vehicles = ids.map(id => ({ id, row: still(baseRows.get(`${id}:0`)), waited: 0, yielding: null }));
  const vehicleById = new Map(vehicles.map(item => [item.id, item]));
  const telemetry = [], events = [], frames = new Map(), log = [], routeSteps = [];
  const emitted = new Set(), loggedRoutes = new Set();
  let blocked = [], planKey = '', rematch = null, available = false, sampleRows = vehicles.map(item => item.row);
  const without = edgeId => ({ ...map, edges: map.edges.map(edge => edge.id === edgeId ? { ...edge, enabled: false } : edge) });
  let baseBlockedMap = without(faultEdgeId);

  const addLog = (s, category, action, key, entry) => {
    log.push({ id: `SHELF-LOG-${category}-${action}-${key}`, s, category, action, ...entry });
  };
  const addEvent = (agvId, type, s, extra = {}) => {
    const key = extra.key || `${agvId}-${type}-${s}`;
    delete extra.key;
    events.push({ event_id: `SIM-SHELF-${key}`, run_id: runId, timestamp: new Date(startMs + s * 1000).toISOString(),
      elapsed_s: s, agv_id: agvId, task_id: null, route_id: null, event_type: type, reason_code: null, ...extra });
  };

  // ---- Đường phong tỏa ----
  // Nhiệm vụ dở dang được phép đi ngược chiều đúng những đoạn cần thiết để vẫn giao được; việc khác chờ mở đường.
  const reverseCache = new Map();
  function mapFor(task) {
    if (!blocked.length) return map;
    if (!shelfRun || task.task_id !== INTERRUPTED) return baseBlockedMap;
    if (!reverseCache.has(task.task_id)) {
      const route = findRoute(map, { from: task.start_node_id, to: task.destination_node_id, payload_kg: task.weight_kg,
        blocked_edges: blocked }, fleet[0]);
      reverseCache.set(task.task_id, new Set(route.reversedEdges));
    }
    const open = reverseCache.get(task.task_id);
    return { ...baseBlockedMap, edges: baseBlockedMap.edges.map(edge => open.has(edge.id)
      ? { ...edge, direction: 'bidirectional' } : edge) };
  }
  const roadBlocks = task => blocked.length > 0 &&
    !warehouseStore.estimateRoute(baseBlockedMap, { from: task.start_node_id, to: task.destination_node_id,
      payload_kg: task.weight_kg }, fleet[0]).ok;

  const legEnds = (item, index) => [index === 1 ? item.pickup_node_id : index === 2 ? item.destination_node_id : null,
    index === 0 ? item.pickup_node_id : index === 1 ? item.destination_node_id : item.parking_node_id];
  function registerSteps(item, leg, s) {
    leg.steps.forEach((step, index) => routeSteps.push({ run_id: runId, route_id: leg.route_id,
      planned_at: new Date(startMs + s * 1000).toISOString(), agv_id: item.agv_id, task_id: item.task_id,
      step_order: index + 1, edge_id: step.edge_id, from_node_id: step.from_node_id, to_node_id: step.to_node_id,
      length_m: step.length_m, reverse: step.reverse }));
  }
  function detourInfo(item, steps, from, to, routeId, s) {
    const byEdge = new Map(map.edges.map(edge => [edge.id, edge]));
    return { agv_id: item.agv_id, route_id: routeId, ok: true, from, to, edge_path: steps.map(step => step.edge_id),
      reversed_edges: steps.filter(step => step.reverse && byEdge.get(step.edge_id).direction !== 'bidirectional').map(step => step.edge_id),
      length_m: tenth(steps.reduce((sum, step) => sum + step.length_m * (1 - step.start_fraction), 0)), planned_s: s };
  }
  // Ghi đúng lúc xe bắt đầu chạy đường vòng: đoạn về trạm có thể bị bỏ nếu xe được nối việc.
  function logDetour(info, taskId, s) {
    addLog(s, 'route', 'rerouted', `${info.route_id}`, { agv_id: info.agv_id, task_id: taskId, status: 'success',
      summary: `${info.agv_id} đi vòng tránh ${faultEdgeId}: ${info.from || 'vị trí hiện tại'} → ${info.to}, ${info.length_m} m${info.reversed_edges.length ? ` (đi ngược chiều ${info.reversed_edges.join(', ')})` : ''}`,
      details: { sample_elapsed_s: s, blocked_edges: [faultEdgeId], route_id: info.route_id, edge_path: info.edge_path,
        reversed_edges: info.reversed_edges, length_m: info.length_m } });
  }
  function retime(item) {
    const [empty, loaded, home] = item.legs;
    item.loading_at_s = empty.started_elapsed_s + empty.duration_s;
    loaded.started_elapsed_s = item.loading_at_s + LOAD_SECONDS;
    item.delivery_at_s = loaded.started_elapsed_s + loaded.duration_s;
    item.completed_elapsed_s = item.delivery_at_s + UNLOAD_SECONDS;
    if (home) home.started_elapsed_s = item.completed_elapsed_s;
    item.finish_elapsed_s = item.completed_elapsed_s + (home?.duration_s || 0);
  }
  const released = s => releaseS !== null && s >= releaseS;
  const isHalted = s => stopS !== null && !released(s);
  // Phong tỏa hoặc mở đường: tính lại phần tuyến chưa đi của các chuyến đang chạy, từ nút kế tiếp xe tới.
  function reroute(s) {
    for (const item of records) {
      if (item.finish_elapsed_s <= s) continue;
      // Xe đang đứng vì hết pin giữ nguyên tuyến: thay pin xong nó đi tiếp đúng đường đó.
      if (isHalted(s) && item.dispatch_id === stalled.dispatch_id) continue;
      const agv = agvById.get(item.agv_id);
      let changed = false;
      item.legs.forEach((leg, index) => {
        if (leg.started_elapsed_s + leg.duration_s <= s || !leg.steps.length) return;
        let keep = 0, reach = leg.started_elapsed_s;
        if (leg.started_elapsed_s < s) for (const step of leg.steps) { reach += step.duration_s; keep++; if (reach >= s) break; }
        const rest = leg.steps.slice(keep);
        if (blocked.length ? !rest.some(step => blocked.includes(step.edge_id)) : !leg.detour) return;
        const gate = keep ? leg.steps[keep - 1].to_node_id : legEnds(item, index)[0] || leg.steps[0].from_node_id;
        const to = legEnds(item, index)[1];
        const found = findRoute(map, { from: gate, to, payload_kg: index === 1 ? item.weight_kg : 0, blocked_edges: blocked }, agv);
        if (!found.plan.ok) return;
        const routeId = `${item.dispatch_id}-${index + 1}-R${s}`;
        const tail = gate === to ? [] : dynamic.leg(map, agv, found.plan, routeId, leg.phase, s).steps;
        const steps = [...leg.steps.slice(0, keep), ...tail];
        item.legs[index] = { ...leg, route_id: routeId, steps, duration_s: steps.reduce((sum, step) => sum + step.duration_s, 0),
          detour: blocked.length ? detourInfo(item, tail, gate, to, routeId, s) : null };
        registerSteps(item, item.legs[index], s);
        changed = true;
      });
      if (changed) retime(item);
    }
  }

  // ---- Giao việc ----
  function launch(pair, record, task, vehicle, s, prev = null) {
    const item = { ...record, chained_from: prev?.dispatch_id ?? null };
    if (prev) records = records.map(other => other === prev ? { ...prev, legs: prev.legs.filter(leg => leg.phase !== 'to_charger'),
      finish_elapsed_s: prev.completed_elapsed_s, parking_node_id: prev.destination_node_id, chained_to: item.dispatch_id } : other);
    item.legs.forEach((leg, index) => {
      // Tuyến vốn đi qua đoạn phong tỏa thì đánh dấu là đường vòng để hiển thị và ghi lịch sử.
      const to = legEnds(item, index)[1];
      const from = legEnds(item, index)[0] || leg.steps[0]?.from_node_id;
      if (blocked.length && leg.steps.length) {
        const usual = warehouseStore.estimateRoute(map, { from, to, payload_kg: index === 1 ? item.weight_kg : 0 }, agvById.get(item.agv_id));
        if (usual.ok && usual.edge_path.some(id => blocked.includes(id)))
          leg.detour = detourInfo(item, leg.steps, from, to, leg.route_id, s);
      }
      registerSteps(item, leg, s);
    });
    records.push(item);
    const state = work.get(task.task_id);
    Object.assign(state, { state: 'assigned', agv_id: vehicle.id, record: item.dispatch_id, order: null, reason: pair.reason });
    delete task.queued_agv; delete task.queued_order;
    const again = shelfRun && task.task_id === INTERRUPTED && s >= faultS;
    addEvent(vehicle.id, 'task_assigned', s, { task_id: task.task_id,
      reason_code: again ? 'reassigned_after_incident' : prev ? 'chained_from_dock' : 'matching_algorithm' });
    addLog(s, 'matching', 'matched', `${task.task_id}-${vehicle.id}-${s}`, {
      agv_id: vehicle.id, task_id: task.task_id,
      summary: `${vehicle.id} ↔ ${task.task_id}${again ? ' (ghép lại)' : prev ? ' (nối việc từ dock)' : ''}: ${task.start_node_id} → ${task.destination_node_id}, ${task.weight_kg} kg`,
      details: { sample_elapsed_s: s, source: 'Thuật toán ghép cặp và hàng đợi của hệ thống', pickup: task.start_node_id,
        destination: task.destination_node_id, payload_kg: task.weight_kg, reason: pair.reason,
        empty_distance_m: pair.empty_distance_m, battery_pct: pair.battery_pct, soc_after_dropoff_pct: pair.soc_after_dropoff_pct } });
    if (again && rematch) Object.assign(rematch, { matched_agv_id: vehicle.id, order: null, launched: true,
      reason: `${prev ? `Nối việc từ dock sau ${prev.task_id}. ` : ''}${pair.reason}`, record: item.dispatch_id });
    return item;
  }

  const waitingTasks = () => [...tasks.values()].filter(task => work.get(task.task_id).state === 'waiting');
  function replan(s, context) {
    // Xe đang chờ thay pin vẫn giữ việc đã hẹn: không đưa các việc đó vào ghép lại.
    const list = waitingTasks().filter(task => !(isHalted(s) && task.queued_agv === FAULTED));
    if (!list.length) return;
    const plan = queuePlan.buildPlan({ ...context, tasks: list, mapFor, now: startMs + s * 1000,
      lockAssignments: custom || battery });
    const entries = new Map(plan.queue.map(entry => [entry.task_id, entry]));
    for (const task of list) {
      const state = work.get(task.task_id), entry = entries.get(task.task_id), previous = task.queued_agv || null;
      if (entry) {
        task.queued_agv = entry.agv_id; task.queued_order = entry.order;
        Object.assign(state, { agv_id: entry.agv_id, order: entry.order, reason: entry.reason,
          eta_s: entry.eta_in_s == null ? null : s + entry.eta_in_s, waiting: null });
        if (previous !== entry.agv_id) addLog(s, 'matching', previous ? 'queue_moved' : 'reserved', `${task.task_id}-${entry.agv_id}-${s}`, {
          agv_id: entry.agv_id, task_id: task.task_id,
          summary: previous ? `${task.task_id}: chuyển chỗ giữ từ ${previous} sang ${entry.agv_id}`
            : `Giữ chỗ ${task.task_id} cho ${entry.agv_id} (việc kế thứ ${entry.order})`,
          details: { sample_elapsed_s: s, order: entry.order, after_task_id: entry.after_task_id, reason: entry.reason } });
      } else {
        const reason = plan.unplaced.find(item => item.task_id === task.task_id)?.reason || 'Chưa có AGV nhận thêm được việc.';
        const waiting = roadBlocks(task) ? 'road' : 'vehicle';
        delete task.queued_agv; delete task.queued_order;
        if (state.waiting !== waiting || previous) addLog(s, 'matching', waiting === 'road' ? 'waiting_road' : 'match_failed',
          `${task.task_id}-${s}`, { agv_id: previous, task_id: task.task_id, status: 'failure',
            summary: waiting === 'road' ? `${task.task_id} chờ mở đường ${faultEdgeId}${previous ? `, bỏ chỗ giữ cho ${previous}` : ''}`
              : `${task.task_id} chưa ghép được AGV: ${reason}`,
            details: { sample_elapsed_s: s, reason } });
        Object.assign(state, { agv_id: null, order: null, reason, eta_s: null, waiting });
      }
    }
    // Ghép lại nhiệm vụ dở dang: ghi nhận xe được chọn từ hàng đợi.
    const again = tasks.get(INTERRUPTED), state = work.get(INTERRUPTED);
    // Lý do chọn giữ theo lúc ghép (các mốc "sau khoảng …" tính từ lúc đó), chỉ đổi khi đổi xe.
    if (rematch && again.queued_agv) Object.assign(rematch, { matched_agv_id: again.queued_agv, order: again.queued_order,
      reason: rematch.matched_agv_id === again.queued_agv ? rematch.reason : state.reason });
    else if (rematch && state.state === 'waiting') Object.assign(rematch, { matched_agv_id: null, order: null, reason: state.reason });
  }

  function rematchView(s, context) {
    const task = tasks.get(INTERRUPTED);
    const options = queuePlan.vehiclesOf(context).filter(vehicle => vehicle.level === 'ok').map(vehicle => {
      const result = queuePlan.simulate(vehicle, task, { map: mapFor(task), snapshot: context.snapshot, now: startMs + s * 1000 });
      if (!result.record) return { agv_id: vehicle.agv_id, ok: false, reason: result.reason };
      const option = result.pair.candidates[0];
      return { agv_id: vehicle.agv_id, ok: true, empty_distance_m: option.empty_distance_m, battery_pct: option.battery_pct,
        battery_penalty_m: option.battery_penalty_m, cost_m: option.cost_m, done_s: tenth(result.record.completed_elapsed_s),
        length_m: tenth(result.record.legs.reduce((sum, leg) => sum + leg.steps.reduce((total, step) =>
          total + step.length_m * (1 - step.start_fraction), 0), 0)) };
    }).sort((a, b) => (b.ok - a.ok) || (a.done_s - b.done_s));
    const route = blocked.length ? findRoute(map, { from: task.start_node_id, to: task.destination_node_id,
      payload_kg: task.weight_kg, blocked_edges: blocked }, fleet[0]) : null;
    return { at_s: s, candidates: options, matched_agv_id: null, order: null, reason: null, launched: false,
      reverse_allowed: Boolean(route?.reversedEdges.length), reversed_edges: route?.reversedEdges || [] };
  }

  const station = (map.stations || []).find(item => item.id === agvById.get(FAULTED).charging_station_id);
  const stationNode = nodes.get(station.node_id);
  const faultRow = baseRows.get(`${FAULTED}:${faultS}`);
  const parkedAtStation = () => ({ ...still(faultRow), operating_state: 'idle', x_m: stationNode.x_m, y_m: stationNode.y_m,
    heading_deg: 90, current_node_id: stationNode.id, current_edge_id: null, edge_progress: null, next_node_id: null,
    destination_node_id: null });
  // AGV-02 trước khi được mở khóa: theo dataset tới lúc va kệ, đứng chờ, được kéo về trạm rồi bảo trì.
  function faultedRow(s) {
    if (s < faultS) return { ...baseRows.get(`${FAULTED}:${s}`) };
    const impact = { ...faultRow };
    if (recoverS !== null && s >= recoverS) return { ...parkedAtStation(), operating_state: 'maintenance',
      fault_code: faultRow.fault_code, returned_to_station: true };
    if (towStartedS !== null && s > towStartedS) {
      const share = Math.max(0, Math.min(1, (s - towStartedS) / (nominalRecoverS - recordedS)));
      return { ...impact, ...towPose(faultRow, stationNode, share), operating_state: 'maintenance', being_towed: true,
        current_node_id: null, current_edge_id: null, edge_progress: null, next_node_id: null, route_id: null, destination_node_id: null };
    }
    return recordedS !== null && s > recordedS ? { ...impact, operating_state: 'maintenance',
      traffic_hold: 'tow_wait', speed_mps: 0 } : impact;
  }

  const activeRecord = (agvId, s) => records.filter(item => item.agv_id === agvId && item.started_elapsed_s <= s).at(-1) || null;
  const poseRow = (row, record, s) => {
    const pose = dynamic.pose(record, s, map);
    return pose && { ...row, ...pose, source: 'simulation', traffic_hold: null, fault_code: null,
      being_towed: false, returned_to_station: false };
  };
  // Đường mở khi AGV-02 đã được đưa về trạm (hoặc sớm hơn, khi quản trị viên mở đường/đóng hồ sơ);
  // còn AGV-02 chỉ nhận việc lại sau khi vừa đóng hồ sơ vừa đã về trạm.
  const unlocked = s => released(s) && recoverS !== null && s >= recoverS;

  const tow = recordedS === null ? null : towGeometry(faultRow, stationNode);
  // Reserve the recovery corridor only after existing occupants have left. No oncoming AGV may
  // enter while the tow is in progress. This avoids a head-on deadlock halfway along the corridor.
  const reservations = new Map();
  const junctions = new Map();
  const junctionRadius = Math.max(...fleet.map(agv => traffic.radius(agv) * 2 +
    Number(agv.safe_distance_m || 0) + Number(agv.position_accuracy_m || 0) * 2)) + 0.5;
  function recordPath(record, before, t) {
    const from = Math.max(0, t - interval), times = new Set([from, t]);
    for (const leg of record.legs) {
      let end = leg.started_elapsed_s;
      if (end > from && end < t) times.add(end);
      for (const step of leg.steps) { end += step.duration_s; if (end > from && end < t) times.add(end); }
    }
    return [...times].sort((a, b) => a - b).map(s => ({ u: (s - from) / (t - from || 1),
      row: s === from ? before : poseRow(before, record, s) || before }));
  }
  function towMotion(before, t) {
    if (towStartedS === null || t <= towStartedS) return traffic.stationary(before);
    const duration = nominalRecoverS - recordedS, from = t - interval, times = [from, t];
    let travelled = 0;
    for (let i = 1; i < tow.points.length; i++) {
      travelled += distance(tow.points[i - 1], tow.points[i]);
      const s = towStartedS + travelled / tow.length * duration;
      if (s > from && s < t) times.push(s);
    }
    return times.sort((a, b) => a - b).map(s => ({ u: (s - from) / interval,
      row: s === from ? before : faultedRow(s) }));
  }
  function shift(record, seconds) {
    for (const key of PICKUP_TIMES) record[key] += seconds;
    for (const leg of record.legs) leg.started_elapsed_s += seconds;
  }

  // Lịch dự kiến của AGV-02 cho SIM-TASK-102, chỉ để xếp việc kế tiếp cho nó trước khi va kệ.
  const predicted = (() => {
    if (!shelfRun) return null;
    const task = tasks.get(INTERRUPTED), agv = agvById.get(FAULTED), row = baseRows.get(`${FAULTED}:0`);
    const pair = { empty_distance_m: 0, delivery_distance_m: 0 };
    return dynamic.buildRecord({ pair, task, agv, map, elapsedS: 0, runId,
      sample: { current_node_id: row.current_node_id, battery_energy_wh: row.battery_energy_wh, battery_soc_pct: row.battery_soc_pct,
        x_m: row.x_m, y_m: row.y_m } });
  })();
  if (predicted) {
    records.push(predicted);
    Object.assign(work.get(INTERRUPTED), { state: 'assigned', agv_id: FAULTED, record: predicted.dispatch_id,
      initial: { agv_id: FAULTED, order: null, s: 0, reason: 'Lần ghép đầu cố định theo kịch bản: AGV-02 là xe gặp nạn.' } });
    addEvent(FAULTED, 'task_assigned', 0, { task_id: INTERRUPTED, reason_code: 'matching_algorithm' });
    addLog(0, 'matching', 'matched', `${INTERRUPTED}-${FAULTED}`, { agv_id: FAULTED, task_id: INTERRUPTED,
      summary: `${FAULTED} ↔ ${INTERRUPTED}: D-03 → D2-01, 120 kg`,
      details: { sample_elapsed_s: 0, source: 'Kịch bản', pickup: 'D-03', destination: 'D2-01', payload_kg: 120 } });
  }

  let end = base.manifest.duration_s;
  for (let t = 0; t <= end; t += interval) {
    const again = tasks.get(INTERRUPTED), againState = work.get(INTERRUPTED);
    // 1. Các mốc của sự cố.
    if (shelfRun && t === faultS) {
      records = records.filter(item => item !== predicted);
      Object.assign(againState, { state: 'interrupted', record: null });
      for (const event of base.events) if (event.agv_id === FAULTED && event.elapsed_s === faultS) events.push({ ...event });
    }
    const nextBlocked = (shelfRun ? t >= faultS && recoverS === null && !(reopenS !== null && t >= reopenS) && !released(t)
      : isHalted(t)) ? [faultEdgeId] : [];
    if (nextBlocked.length !== blocked.length) { blocked = nextBlocked; reverseCache.clear(); reroute(t); planKey = ''; }
    // 2. Propose every movement from the same previous frame, then commit together.
    const motions = vehicles.map(vehicle => {
      const before = vehicle.row, agv = agvById.get(vehicle.id);
      let record = null, next = before, path;
      const halted = vehicle.id === FAULTED && isHalted(t);
      if (halted) {
        next = stalledRow(before, t);
        path = [{ u: 0, row: before }, { u: 1, row: next }];
      } else if (shelfRun && vehicle.id === FAULTED && !unlocked(t)) {
        next = faultedRow(t);
        path = towStartedS !== null && t > towStartedS && recoverS === null ? towMotion(before, t)
          : [{ u: 0, row: before }, { u: 1, row: next }];
      } else {
        record = activeRecord(vehicle.id, t);
        if (record) {
          // Stop exactly at the dock before starting the next task; never jump backwards from
          // the first metres of the home leg when chaining work at the next sample.
          if (record.completed_elapsed_s > t - interval && record.completed_elapsed_s < t) {
            const delay = t - record.completed_elapsed_s;
            record.completed_elapsed_s += delay; record.finish_elapsed_s += delay;
            const home = record.legs.find(leg => leg.phase === 'to_charger');
            if (home) home.started_elapsed_s += delay;
          }
          next = poseRow(before, record, t) || before;
          path = recordPath(record, before, t);
        } else {
          if (shelfRun && vehicle.id === FAULTED) next = parkedAtStation();
          else if (t <= chargedS.get(vehicle.id)) next = still(baseRows.get(`${vehicle.id}:${t}`));
          path = [{ u: 0, row: before }, { u: 1, row: next }];
        }
      }
      return { id: vehicle.id, before, next, path, record, agv, halted, waited: vehicle.waited,
        priority: halted || (shelfRun && vehicle.id === FAULTED && t <= faultS) ? 2 : before.current_edge_id ? 1 : 0 };
    });
    // An exceptional reverse leg reserves its whole corridor before entering, just like towing.
    for (const [key, reservation] of reservations) if (reservation.record &&
      t - interval >= reservation.leg.started_elapsed_s + reservation.leg.duration_s) reservations.delete(key);
    const held = new Map();
    // Reserve a junction before entering its turning envelope. Losing approaches stop outside
    // that envelope, leaving room for the winner to turn and clear the merge.
    for (const [nodeId, claim] of junctions) {
      const row = vehicleById.get(claim.owner).row, node = nodes.get(nodeId);
      if (distance(row, node) < junctionRadius) claim.entered = true;
      if (claim.entered && distance(row, node) > junctionRadius) junctions.delete(nodeId);
    }
    const requests = new Map();
    for (const motion of motions) if (motion.record) for (const leg of motion.record.legs) {
      let reach = leg.started_elapsed_s;
      for (const step of leg.steps) {
        reach += step.duration_s;
        const node = nodes.get(step.to_node_id);
        if (reach < t - interval || node.type !== 'intersection' ||
          Math.min(...motion.path.map(point => distance(point.row, node))) > junctionRadius) continue;
        const list = requests.get(node.id) || [];
        list.push(motion); requests.set(node.id, list);
      }
    }
    for (const [nodeId, contenders] of requests) {
      const node = nodes.get(nodeId);
      if (!junctions.has(nodeId)) {
        contenders.sort((a, b) => distance(a.before, node) - distance(b.before, node) || a.id.localeCompare(b.id));
        junctions.set(nodeId, { owner: contenders[0].id, entered: false });
      }
      const claim = junctions.get(nodeId);
      for (const motion of contenders) if (motion.id !== claim.owner) held.set(motion.id, claim.owner);
    }
    for (const [nodeId, claim] of junctions) if (!claim.entered &&
      !(requests.get(nodeId) || []).some(motion => motion.id === claim.owner) &&
      distance(vehicleById.get(claim.owner).row, nodes.get(nodeId)) >= junctionRadius) junctions.delete(nodeId);
    const reserve = (key, owner, points, extra = {}) => {
      if (reservations.has(key)) return true;
      const occupant = motions.find(motion => motion.id !== owner && traffic.corridorConflict(points, agvById.get(owner),
        { ...motion, path: traffic.stationary(motion.before) }));
      if (occupant) { held.set(owner, occupant.id); return false; }
      reservations.set(key, { owner, points, ...extra }); return true;
    };
    if (tow && towStartedS === null && t > recordedS && reserve('tow', FAULTED, tow.points)) {
      // Start on this frame, so no previously emitted position is rewritten.
      towStartedS = t;
      addEvent(FAULTED, 'tow_started', t);
    }
    for (const motion of motions) if (motion.record) for (const leg of motion.record.legs) {
      if (t < leg.started_elapsed_s || t - interval >= leg.started_elapsed_s + leg.duration_s) continue;
      if (!leg.steps.some(step => step.reverse && map.edges.find(edge => edge.id === step.edge_id)?.direction !== 'bidirectional')) continue;
      const points = [nodes.get(leg.steps[0].from_node_id), ...leg.steps.map(step => nodes.get(step.to_node_id))];
      reserve(leg.route_id, motion.id, points, { record: motion.record, leg });
    }
    for (const reservation of reservations.values()) for (const motion of motions) {
      if (motion.id !== reservation.owner && traffic.corridorConflict(reservation.points,
        agvById.get(reservation.owner), motion)) held.set(motion.id, reservation.owner);
    }
    for (const motion of motions) if (held.has(motion.id)) motion.path = traffic.stationary(motion.before);
    for (const [id, blocker] of traffic.resolve(motions)) held.set(id, blocker);
    for (const motion of motions) {
      const vehicle = vehicleById.get(motion.id), blocker = held.get(motion.id);
      if (motion.halted) {
        // Lùi lịch cả chuyến đúng bằng thời gian đứng, để thay pin xong xe đi tiếp từ đúng chỗ.
        shift(stalled, interval);
        vehicle.row = motion.next; vehicle.waited = 0; vehicle.yielding = null;
      } else if (blocker) {
        vehicle.waited += interval;
        if (!vehicle.yielding) addEvent(vehicle.id, 'yield_started', t, { task_id: motion.record?.task_id,
          reason_code: `yield_to_${blocker}` });
        if (vehicle.waited === 60) addEvent(vehicle.id, 'traffic_blocked', t, { reason_code: 'waiting_for_clear_corridor' });
        vehicle.yielding = blocker;
        if (motion.record) shift(motion.record, interval);
        if (vehicle.id === FAULTED && towStartedS !== null && recoverS === null) towStartedS += interval;
        vehicle.row = { ...motion.before, operating_state: shelfRun && vehicle.id === FAULTED && t >= faultS ? 'maintenance' : 'paused',
          speed_mps: 0, traffic_hold: shelfRun && vehicle.id === FAULTED ? 'tow_wait' : 'yield' };
        motion.path = traffic.stationary(motion.before);
      } else {
        if (vehicle.yielding) { addEvent(vehicle.id, 'yield_ended', t); vehicle.yielding = null; vehicle.waited = 0; }
        vehicle.row = motion.next;
      }
    }
    if (towStartedS !== null && recoverS === null && t >= towStartedS + nominalRecoverS - recordedS &&
      distance(vehicleById.get(FAULTED).row, stationNode) < 0.01) {
      recoverS = t; reservations.delete('tow');
      vehicleById.get(FAULTED).row = { ...parkedAtStation(), operating_state: released(t) ? 'idle' : 'maintenance',
        fault_code: released(t) ? null : faultRow.fault_code, returned_to_station: true };
    }
    const recovered = recoverS !== null && t >= recoverS;
    const dispatchS = recoverS === null ? null : cargo !== 'damaged' ? recoverS
      : replacementS === null ? null : Math.max(recoverS, replacementS);
    if (recoverS !== null && t === recoverS) {
      addEvent(FAULTED, 'returned_to_station', t, { reason_code: 'carried_by_staff' });
      addLog(t, 'incident', 'agv_returned', 'faulted', { agv_id: FAULTED, task_id: INTERRUPTED,
        summary: `${FAULTED} được nhân viên đưa về trạm ${stationNode.id}`,
        details: { sample_elapsed_s: t, recorded_s: recordedS, node_id: stationNode.id, x_m: stationNode.x_m, y_m: stationNode.y_m } });
      // Xe lỗi đã rời đường thì mở đoạn phong tỏa ngay (trước khi ghép lại việc), không chờ quản trị viên.
      if (blocked.length) {
        blocked = []; reverseCache.clear(); reroute(t); planKey = '';
        addLog(t, 'route', 'unblocked', 'faulted', { agv_id: FAULTED, task_id: INTERRUPTED,
          summary: `Mở lại ${faultEdgeId} sau khi ${FAULTED} được đưa về trạm`,
          details: { sample_elapsed_s: t, edge_id: faultEdgeId } });
      }
      const damaged = cargo === 'damaged';
      addLog(t, 'incident', 'cargo_returned', 'faulted', { agv_id: FAULTED, task_id: INTERRUPTED,
        summary: damaged ? '120 kg hàng hư hỏng được chuyển vào khu tạm giữ' : 'Nhân viên chở 120 kg hàng nguyên vẹn về D-03',
        details: { sample_elapsed_s: t, condition: cargo, payload_kg: 120, location: damaged ? 'Khu tạm giữ hàng hư' : 'D-03' } });
      if (damaged && dispatchS !== t) {
        addEvent(FAULTED, 'task_held', t, { task_id: INTERRUPTED, reason_code: 'cargo_damaged' });
        addLog(t, 'matching', 'task_held', INTERRUPTED, { agv_id: FAULTED, task_id: INTERRUPTED, status: 'failure',
          summary: `${INTERRUPTED} tạm giữ, chờ hàng thay tại D-03`,
          details: { sample_elapsed_s: t, reason: 'Hàng hư hỏng sau va chạm' } });
      }
    }
    if (dispatchS !== null && t === dispatchS) {
      Object.assign(againState, { state: 'waiting', agv_id: null, waiting: null });
      // Nhiệm vụ bị gián đoạn được xếp lên đầu hàng đợi.
      again.priority = { level: 'Khẩn cấp' };
      addEvent(FAULTED, 'task_requeued', t, { task_id: INTERRUPTED });
      addLog(t, 'matching', 'requeued', INTERRUPTED, { agv_id: FAULTED, task_id: INTERRUPTED,
        summary: `${INTERRUPTED} bị gián đoạn, đưa lên đầu hàng đợi ghép lại: D-03 → D2-01, 120 kg`,
        details: { sample_elapsed_s: t, pickup: 'D-03', destination: 'D2-01', payload_kg: 120, reason: 'AGV thực hiện gặp sự cố va kệ' } });
      planKey = '';
    }

    // 3. Hàng đợi và giao việc, cùng quy tắc với hệ thống chính.
    const snapshot = () => ({ run_id: runId, sample_elapsed_s: t, interval_s: interval, speed: 1,
      agvs: vehicles.map(vehicle => vehicle.row.traffic_hold === 'yield' ? { ...vehicle.row, operating_state: 'working' } : vehicle.row) });
    const context = () => ({ agvs: fleet, map, records, snapshot: snapshot() });
    if (t === 0) {
      const states = vehicles.map(vehicle => ({ agv_id: vehicle.id, current_node_id: vehicle.row.current_node_id,
        battery_pct: vehicle.row.battery_soc_pct,
        status: shelfRun && vehicle.id === FAULTED ? 'busy' : vehicle.row.operating_state === 'charging' ? 'charging' : 'idle' }));
      const result = initialPairs ? { pairs: initialPairs } : matchingService.preview({ tasks: waitingTasks(), agvs: fleet, map, states, source: 'simulation_shelf', now: startMs });
      for (const pair of result.pairs) {
        const vehicle = vehicleById.get(pair.agv_id), task = tasks.get(pair.task_id), row = vehicle.row;
        const record = dynamic.buildRecord({ pair, task, agv: agvById.get(pair.agv_id), map, elapsedS: 0, runId,
          sample: { current_node_id: row.current_node_id, battery_energy_wh: row.battery_energy_wh,
            battery_soc_pct: row.battery_soc_pct, x_m: row.x_m, y_m: row.y_m } });
        launch(pair, record, task, vehicle, 0);
        work.get(task.task_id).initial = { agv_id: pair.agv_id, order: null, s: 0, reason: pair.reason };
        vehicle.row = poseRow(row, record, 0);
      }
      if (battery) {
        victim = records.find(item => item.agv_id === FAULTED) || null;
        if (!victim) throw Object.assign(new Error(`Danh sách này không ghép được việc đầu cho ${FAULTED}, không dựng được tình huống hết pin.`), { status: 409 });
      }
    }
    if (battery) batteryMarks(t, held);
    if (dispatchS !== null && t === dispatchS) rematch = rematchView(t, context());
    const current = queuePlan.vehiclesOf(context());
    const key = JSON.stringify([current.map(item => [item.agv_id, item.level, item.ready, Boolean(item.chain_from)]),
      waitingTasks().map(task => [task.task_id, task.priority.level])]);
    if (key !== planKey) { replan(t, context()); planKey = key; }
    for (const vehicle of queuePlan.vehiclesOf(context())) {
      if (!vehicle.ready) continue;
      const task = waitingTasks().filter(item => item.queued_agv === vehicle.agv_id).sort((a, b) => a.queued_order - b.queued_order)[0];
      if (!task) continue;
      const trial = queuePlan.simulate(vehicle, task, { map: mapFor(task), snapshot: snapshot(), now: startMs + t * 1000 });
      if (!trial.record) continue;
      shift(trial.record, Math.max(0, t - trial.record.started_elapsed_s));
      const mover = vehicleById.get(vehicle.agv_id);
      const record = launch(trial.pair, trial.record, task, mover, t, vehicle.chain_from);
      mover.row = poseRow(mover.row, record, t) || mover.row;
      waitingTasks().filter(item => item.queued_agv === vehicle.agv_id).sort((a, b) => a.queued_order - b.queued_order)
        .forEach((item, index) => { item.queued_order = index + 1; work.get(item.task_id).order = index + 1; });
    }
    if (t === 0) for (const [id, state] of work) state.initial ||= state.agv_id
      ? { agv_id: state.agv_id, order: state.order, s: 0, reason: state.reason } : null;

    // 4. Sự kiện theo mốc giờ của từng chuyến.
    for (const record of records) {
      if (record === predicted) continue;
      const home = record.legs.find(leg => leg.phase === 'to_charger');
      const marks = [['route_started', record.legs[0].started_elapsed_s, record.legs[0].route_id],
        ['arrived_pickup', record.loading_at_s], ['loading_started', record.loading_at_s],
        ['loading_completed', record.loading_at_s + LOAD_SECONDS],
        ['route_started', record.legs[1].started_elapsed_s, record.legs[1].route_id],
        ['arrived_dropoff', record.delivery_at_s], ['unloading_started', record.delivery_at_s],
        ['unloading_completed', record.completed_elapsed_s], ['task_completed', record.completed_elapsed_s],
        ...(home ? [['route_started', home.started_elapsed_s, home.route_id], ['arrived_charger', record.finish_elapsed_s, home.route_id]] : [])];
      marks.forEach(([type, at, routeId], index) => {
        const id = `${record.dispatch_id}-${type}-${routeId ? index : 0}`;
        if (at > t || emitted.has(id)) return;
        emitted.add(id);
        const homeward = type === 'arrived_charger' || (type === 'route_started' && routeId === home?.route_id);
        addEvent(record.agv_id, type, tenth(at), { key: id, task_id: homeward ? null : record.task_id, route_id: routeId || null });
        if (type === 'task_completed') Object.assign(work.get(record.task_id), { state: 'done', agv_id: record.agv_id });
      });
      record.legs.forEach(leg => {
        if (!leg.detour || t < leg.started_elapsed_s) return;
        if (!loggedRoutes.has(leg.route_id)) {
          loggedRoutes.add(leg.route_id);
          logDetour(leg.detour, leg.phase === 'to_charger' ? null : record.task_id, t);
          addEvent(record.agv_id, 'reroute_started', t, { key: `${leg.route_id}-start`, task_id: record.task_id,
            route_id: leg.route_id, reason_code: leg.detour.reversed_edges.length ? 'reverse_direction' : 'blocked_edge' });
        }
        const done = `${leg.route_id}-done`;
        if (t >= leg.started_elapsed_s + leg.duration_s && !loggedRoutes.has(done)) {
          loggedRoutes.add(done);
          addEvent(record.agv_id, 'reroute_completed', t, { key: done, task_id: record.task_id, route_id: leg.route_id });
        }
      });
    }

    // 5. Ghi mẫu telemetry và trạng thái nhiệm vụ của nhịp này.
    const detours = [];
    for (const vehicle of vehicles) {
      const record = activeRecord(vehicle.id, t);
      const leg = record?.legs.find(item => item.detour && item.route_id === vehicle.row.route_id);
      if (leg) detours.push({ ...leg.detour, started_s: tenth(Math.max(leg.started_elapsed_s, leg.detour.planned_s)),
        arrives_s: tenth(leg.started_elapsed_s + leg.duration_s) });
      const row = { ...vehicle.row, run_id: runId, agv_id: vehicle.id, elapsed_s: t, seq: t / interval + 1,
        timestamp: new Date(startMs + t * 1000).toISOString(), source: 'simulation', latency_ms: undefined,
        detour: leg ? { route_id: leg.route_id, reversed_edges: leg.detour.reversed_edges } : null,
        link_status: base.manifest.link_loss?.[vehicle.id] && t >= base.manifest.link_loss[vehicle.id][0] &&
          t <= base.manifest.link_loss[vehicle.id][1] ? 'lost' : 'ok' };
      telemetry.push(row);
    }
    sampleRows = vehicles.map(vehicle => vehicle.row);
    const matched = rematch && records.find(item => item.dispatch_id === rematch.record);
    const chosen = rematch?.candidates.find(item => item.agv_id === rematch.matched_agv_id);
    frames.set(t, {
      motion: motions.map(motion => ({ id: motion.id, path: motion.path })),
      tasks: TASKS.map(([id, from, to, weight]) => {
        const state = work.get(id), task = tasks.get(id), row = sampleRows.find(item => item.task_id === id);
        const replaced = shelfRun && id === INTERRUPTED && state.agv_id !== FAULTED && Boolean(state.agv_id);
        let status = 'queued';
        if (state.state === 'done') status = 'completed';
        else if (state.state === 'interrupted') status = recovered && cargo === 'damaged' ? 'held' : 'interrupted';
        else if (stalled?.task_id === id && isHalted(t) && t >= faultS) status = 'interrupted';
        else if (state.state === 'assigned') status = replaced ? 'reassigned' : row ? 'in_progress' : 'assigned';
        else if (task.queued_agv) status = 'reserved';
        else if (state.waiting === 'road') status = 'waiting_road';
        return { task_id: id, from, to, payload_kg: weight, agv_id: state.agv_id,
          original_agv_id: state.initial?.agv_id || null, status, phase: row?.task_phase || null,
          order: state.state === 'waiting' ? task.queued_order || null : null,
          match_reason: state.initial?.reason || null, match_s: state.initial?.s ?? 0,
          initial_order: state.initial?.order ?? null, reassigned: replaced };
      }),
      detours,
      rematch: rematch ? { ...rematch, candidates: rematch.candidates.map(item => ({ ...item, chosen: item.agv_id === rematch.matched_agv_id })),
        ends_s: matched ? tenth(matched.completed_elapsed_s) : work.get(INTERRUPTED).eta_s ?? null,
        length_m: chosen?.length_m ?? null } : null,
    });

    // 6. Còn xe đang chạy, còn mốc đã hẹn hoặc còn việc sắp giao được thì kéo dài phiên.
    if (t + interval > end && t < MAX_END_S) {
      // Chuyến của xe đang chờ thay pin (và xe kẹt lâu phía sau nó) luôn bị lùi lịch: không tính là còn chạy.
      const busy = records.some(item => item !== predicted && item.finish_elapsed_s > t &&
        !(battery && releaseS === null && stopS !== null &&
          (item.dispatch_id === stalled.dispatch_id || vehicleById.get(item.agv_id).waited > 180)));
      const pending = t < faultS || (recordedS !== null && recoverS === null) || (replacementS !== null && t < replacementS) ||
        (reopenS !== null && t < reopenS) || (releaseS !== null && t < releaseS) || [...chargedS.values()].some(s => t <= s) ||
        (battery && ((isHalted(t) && releaseS === null && t < stopS + REPAIR_WAIT_S) ||
          (swap.arrives_s !== null && t < swap.arrives_s) || (releaseS !== null && t < releaseS + 120)));
      const queued = waitingTasks().some(task => task.queued_agv && !(releaseS === null && isHalted(t) && task.queued_agv === FAULTED));
      if (busy || pending || queued) end += interval;
    }
  }

  if (battery) {
    if (stopS === null) throw Object.assign(new Error(`Chặng giao của ${FAULTED} quá ngắn, không dựng được thời điểm hết pin.`), { status: 409 });
    drainBattery();
  }
  const route_steps = [...(shelfRun ? base.route_steps.filter(step => step.agv_id === FAULTED) : []), ...routeSteps];
  const baseEvents = !shelfRun ? [] : base.events.filter(event => event.agv_id === FAULTED && event.elapsed_s < faultS && event.event_type !== 'task_assigned');
  const baseEventsKept = baseEvents.map(event => ({ ...event }));
  for (const [agvId, [from, to]] of Object.entries(base.manifest.link_loss || {})) {
    addEvent(agvId, 'link_lost', from, { reason_code: 'no_message_received' });
    addEvent(agvId, 'link_restored', to + interval);
  }
  const data = { ...base, telemetry, route_steps,
    events: [...baseEventsKept, ...events].sort((a, b) => a.elapsed_s - b.elapsed_s),
    manifest: { ...base.manifest, ...(battery ? { fault_at_s: faultS } : {}), duration_s: end, end_at: new Date(startMs + end * 1000).toISOString(),
      scenario_tasks: TASKS.map(([id, from, to, weight]) => ({ task_id: id, from, to, payload_kg: weight,
        agv_id: work.get(id).initial?.agv_id || null, order: work.get(id).initial?.order ?? null,
        reason: work.get(id).initial?.reason || null })) } };
  return { data: telemetryFields.enrich(data, agvs), frames, recoveredS: recoverS, log: log.sort((a, b) => a.s - b.s),
    faultS, stopS, faultEdgeId, victimTaskId: stalled?.task_id ?? null };

  // ---- Hết pin tại chỗ ----
  function stalledRow(before, t) {
    const serviced = swap.services.some(item => item.s <= t);
    return { ...before, operating_state: t < faultS ? 'paused' : serviced ? 'maintenance' : 'fault', speed_mps: 0,
      traffic_hold: null, fault_code: t >= faultS ? 'BATTERY_DEPLETED' : null, estimated_free_in_s: null };
  }
  // Các mốc của sự cố hết pin ở nhịp t; mốc đầu tiên (xe dừng) lấy từ chuyển động thực tế của chuyến.
  function batteryMarks(t, held) {
    const vehicle = vehicleById.get(FAULTED), row = vehicle.row;
    if (stopS === null) {
      const record = activeRecord(FAULTED, t);
      if (record?.dispatch_id !== victim.dispatch_id || held.has(FAULTED) || row.task_phase !== 'to_dropoff' || !row.current_edge_id) return;
      const loaded = record.legs[1], share = (t - loaded.started_elapsed_s) / loaded.duration_s;
      // Không dừng trong vùng ngã rẽ: xe đứng đó sẽ khóa luôn cả đường ngang.
      const clear = map.nodes.every(node => node.type !== 'intersection' || distance(row, node) >= junctionRadius);
      if (share < STOP_SHARE || (!clear && share < 0.8)) return;
      stopS = t; faultS = t + STOP_BEFORE_S; faultEdgeId = row.current_edge_id; stalled = record;
      baseBlockedMap = without(faultEdgeId); reverseCache.clear();
      vehicle.row = { ...row, operating_state: 'paused', speed_mps: 0 };
      blocked = [faultEdgeId]; reroute(t); planKey = '';
      addEvent(FAULTED, 'safe_stop', t, { task_id: record.task_id, route_id: row.route_id, reason_code: 'battery_drop' });
      addLog(t, 'route', 'blocked', 'faulted', { agv_id: FAULTED, task_id: record.task_id,
        summary: `Phong tỏa tạm thời ${faultEdgeId}: ${FAULTED} tụt pin và dừng tại chỗ`,
        details: { sample_elapsed_s: t, edge_id: faultEdgeId, x_m: row.x_m, y_m: row.y_m } });
      return;
    }
    const task_id = stalled.task_id;
    if (t === faultS && isHalted(t)) {
      addEvent(FAULTED, 'fault_detected', t, { task_id, reason_code: 'BATTERY_DEPLETED' });
      addEvent(FAULTED, 'task_interrupted', t, { task_id, reason_code: 'BATTERY_DEPLETED' });
    }
    if (t === swap.dispatched_s) addLog(t, 'incident', 'battery_dispatched', 'faulted', { agv_id: FAULTED, task_id,
      summary: `Nhân viên mang pin ra chỗ ${FAULTED} trên ${faultEdgeId}`, details: { sample_elapsed_s: t, edge_id: faultEdgeId } });
    if (t === swap.arrives_s) addLog(t, 'incident', 'staff_arrived', 'faulted', { agv_id: FAULTED, task_id,
      summary: `Nhân viên đã mang pin tới ${FAULTED}`, details: { sample_elapsed_s: t, edge_id: faultEdgeId } });
    swap.services.forEach((service, index) => {
      if (t !== service.s) return;
      addEvent(FAULTED, 'battery_replaced', t, { task_id, key: `${FAULTED}-battery-${index}` });
      addLog(t, 'incident', 'battery_installed', `${index}`, { agv_id: FAULTED, task_id,
        summary: `Đã lắp pin mới cho ${FAULTED} tại chỗ (${service.soc}%)`, details: { sample_elapsed_s: t, battery_soc_pct: service.soc } });
    });
    if (t === releaseS) {
      addEvent(FAULTED, 'task_resumed', t, { task_id, reason_code: 'battery_replaced' });
      addLog(t, 'route', 'unblocked', 'faulted', { agv_id: FAULTED, task_id,
        summary: `Mở lại ${faultEdgeId}: ${FAULTED} chạy tiếp ${task_id} sau khi thay pin`,
        details: { sample_elapsed_s: t, edge_id: faultEdgeId } });
    }
  }
  // Mức pin của AGV-02: tụt đột ngột về 0% trước mốc sự cố; lắp pin mới thì lấy mức nhân viên ghi, rồi hao tiếp.
  function drainBattery() {
    const rows = telemetry.filter(row => row.agv_id === FAULTED), agv = agvById.get(FAULTED);
    const socAt = second => rows.find(row => row.elapsed_s === second).battery_soc_pct;
    const from = Math.max(0, faultS - DROP_S), before = socAt(from), atStop = socAt(stopS);
    for (const row of rows) {
      if (row.elapsed_s <= from) continue;
      const service = swap.services.filter(item => item.s <= row.elapsed_s).at(-1);
      const soc = service ? Math.max(0, Math.min(100, service.soc - (atStop - row.battery_soc_pct)))
        : Math.max(0, before * (faultS - row.elapsed_s) / (faultS - from));
      row.battery_soc_pct = Number(soc.toFixed(3));
      row.battery_energy_wh = Number((Number(agv.battery_capacity_wh) * soc / 100).toFixed(3));
      row.battery_voltage_v = Number((Number(agv.battery_nominal_voltage_v) * (0.88 + 0.12 * soc / 100)).toFixed(2));
      if (row.speed_mps === 0) row.battery_current_a = soc ? Number((Number(agv.idle_power_w) / row.battery_voltage_v).toFixed(2)) : 0;
    }
  }
}

module.exports = { build, TASKS: SHELF_TASKS, INTERRUPTED, clock };
