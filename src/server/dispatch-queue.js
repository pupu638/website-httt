// Nối việc: ngoài nhiệm vụ đang chạy, mỗi AGV được "giữ chỗ" các nhiệm vụ kế tiếp. Giữ chỗ chưa phải phân công:
// nhiệm vụ vẫn chờ ghép, chỉ mang thêm queued_agv. Xe dỡ hàng xong thì đi thẳng từ dock sang nhiệm vụ đầu hàng đợi.
// Không dùng học máy: giờ xe rảnh tính trực tiếp từ tuyến đường, thời gian bốc/dỡ và mô hình pin.
const matchingService = require('./matching-service');
const dynamic = require('./dynamic-simulation');
const agvState = require('./agv-state');

const MAX_PER_AGV = 10;
const REASSIGN_GAIN_S = 60; // chỉ đổi xe đã giữ chỗ khi xe khác giao xong sớm hơn ít nhất chừng này
const PRIORITY_RANK = { 'Khẩn cấp': 0, 'Cao': 1, 'Bình thường': 2 };
const QUEUE_FIELDS = ['queued_agv', 'queued_order', 'queued_at', 'queued_round', 'queued_trigger', 'queued_eta_at', 'queued_late'];

const isQueued = task => Boolean(task.queued_agv) && matchingService.eligibleTask(task);
const byUrgency = (a, b) => (PRIORITY_RANK[a.priority?.level] ?? 9) - (PRIORITY_RANK[b.priority?.level] ?? 9)
  || Date.parse(a.deadline_at) - Date.parse(b.deadline_at)
  || Date.parse(a.requested_at) - Date.parse(b.requested_at)
  || a.task_id.localeCompare(b.task_id);
function withoutQueue(task) {
  const copy = { ...task };
  for (const field of QUEUE_FIELDS) delete copy[field];
  return copy;
}

// Sau khi dỡ xong bao lâu thì xe vẫn coi là còn ở dock (đủ cho vài nhịp điều phối khi tua nhanh).
function dockWindow(snapshot) {
  const interval = Number(snapshot.interval_s) || 2;
  return Math.max(interval * 2, (Number(snapshot.speed) || 1) * 2 + interval);
}
const hasHomeLeg = record => Boolean(record.legs?.some(leg => leg.phase === 'to_charger'));

// Xe này nhận việc kế tiếp từ đâu, lúc nào, còn bao nhiêu pin.
// level: ok = giữ chỗ được · hold = tạm thời không điều được (giữ nguyên chỗ đã có) · out = trả chỗ đã giữ.
function vehicleOf({ agv, map, records, snapshot, states, flagged }) {
  const sample = snapshot.sample_elapsed_s;
  const row = (snapshot.agvs || []).find(item => item.agv_id === agv.agv_id);
  const vehicle = { agv_id: agv.agv_id, agv, level: 'ok', ready: false, chain_from: null, count: 0,
    node: null, edge: null, progress: null, x_m: 0, y_m: 0, energy_wh: 0, free_at_s: sample, after_task_id: null };
  const out = level => Object.assign(vehicle, { level });
  if (agv.enabled === false || String(agv.enabled).toLowerCase() === 'false' || agv.disable_after_task ||
    flagged.has(agv.agv_id)) return out('out');
  if (!row) return out('hold');
  const status = agvState.fromTelemetry(row).status;
  if (status === 'fault' || status === 'maintenance') return out('out');
  const offline = row.link_status === 'lost' || states.find(state => state.agv_id === agv.agv_id)?.status === 'unknown';
  if (offline || status === 'paused' || status === 'charging') vehicle.level = 'hold';

  const last = records.filter(record => record.agv_id === agv.agv_id)
    .reduce((latest, record) => !latest || record.started_elapsed_s >= latest.started_elapsed_s ? record : latest, null);
  const capacity = Number(agv.battery_capacity_wh);
  if (last && last.cancelled_elapsed_s == null && sample < last.finish_elapsed_s) {
    const atDock = hasHomeLeg(last) && sample <= last.completed_elapsed_s + dockWindow(snapshot);
    const freeAt = atDock ? last.completed_elapsed_s : last.finish_elapsed_s;
    const node = atDock ? last.destination_node_id : last.parking_node_id || last.destination_node_id; // lệnh cũ chưa có chặng về trạm
    const point = map.nodes.find(item => item.id === node);
    Object.assign(vehicle, { node, x_m: point?.x_m, y_m: point?.y_m, free_at_s: freeAt, after_task_id: last.task_id,
      energy_wh: dynamic.pose(last, freeAt, map).battery_energy_wh,
      chain_from: atDock ? last : null, ready: atDock && sample >= last.completed_elapsed_s });
  } else {
    if (status !== 'idle' && vehicle.level === 'ok') return out('hold');
    Object.assign(vehicle, { node: row.current_edge_id ? null : row.current_node_id, edge: row.current_edge_id || null,
      progress: row.edge_progress, x_m: Number(row.x_m), y_m: Number(row.y_m),
      energy_wh: Number(row.battery_energy_wh ?? capacity * Number(row.battery_soc_pct) / 100),
      ready: status === 'idle' });
  }
  if (vehicle.level !== 'ok') vehicle.ready = false;
  return vehicle;
}
function vehiclesOf({ agvs, map, records, snapshot, states = [], flagged = [] }) {
  const current = records.filter(record => record.run_id === snapshot.run_id && record.map_id === map.map_id &&
    record.map_version === map.version);
  const flags = new Set(flagged);
  return agvs.map(agv => vehicleOf({ agv, map, records: current, snapshot, states, flagged: flags }));
}

// Thử cho xe nhận một nhiệm vụ: cùng bộ kiểm tra tải/đường/pin của ghép cặp, rồi lập đúng tuyến mô phỏng.
function simulate(vehicle, task, { map, snapshot, now = Date.now() }) {
  const capacity = Number(vehicle.agv.battery_capacity_wh);
  const soc = Math.max(0, Math.min(100, vehicle.energy_wh / capacity * 100));
  const agv = { ...vehicle.agv, enabled: true };
  const result = matchingService.preview({ tasks: [{ ...task, assigned_agv: null }], agvs: [agv], map, now, source: 'queue',
    states: [{ agv_id: agv.agv_id, status: 'idle', current_node_id: vehicle.node || '', current_edge_id: vehicle.edge || '',
      edge_progress: vehicle.progress, battery_pct: soc }] });
  const pair = result.ok ? result.pairs[0] : null;
  if (!pair) return { reason: (result.ok ? result.waiting[0]?.reason : result.errors[0]) || 'AGV không nhận được nhiệm vụ.' };
  const record = dynamic.buildRecord({ pair, task, agv, map, elapsedS: vehicle.free_at_s, runId: snapshot.run_id,
    sample: { current_node_id: vehicle.node, current_edge_id: vehicle.edge, edge_progress: vehicle.progress,
      battery_energy_wh: vehicle.energy_wh, battery_soc_pct: soc, x_m: vehicle.x_m, y_m: vehicle.y_m } });
  return { pair, record };
}
function moveOn(vehicle, record, map) {
  const point = map.nodes.find(item => item.id === record.destination_node_id);
  Object.assign(vehicle, { node: record.destination_node_id, edge: null, progress: null, x_m: point?.x_m, y_m: point?.y_m,
    free_at_s: record.completed_elapsed_s, after_task_id: record.task_id,
    energy_wh: dynamic.pose(record, record.completed_elapsed_s, map).battery_energy_wh });
}

const clock = seconds => `${Math.floor(seconds / 60)}:${String(Math.round(seconds) % 60).padStart(2, '0')}`;

// Lập kế hoạch nối việc cho `tasks` (đã đủ điều kiện ghép), theo thứ tự ưu tiên.
// fixed: các cặp sắp giao ngay, xe của chúng bắt đầu hàng đợi sau nhiệm vụ đó.
// prefer: task_id → agv_id người dùng vừa xác nhận.
// mapFor (tuỳ chọn): bản đồ riêng cho từng nhiệm vụ, dùng khi có đoạn đường đang phong tỏa.
function buildPlan({ tasks, agvs, map, records, snapshot, states = [], flagged = [], fixed = [], allTasks = tasks,
  prefer = new Map(), now = Date.now(), mapFor = null, lockAssignments = false }) {
  const sample = snapshot.sample_elapsed_s;
  const vehicles = vehiclesOf({ agvs, map, records, snapshot, states, flagged });
  const byId = new Map(vehicles.map(vehicle => [vehicle.agv_id, vehicle]));
  const contextFor = task => ({ map: mapFor ? mapFor(task) : map, snapshot, now });
  for (const pair of fixed) {
    const vehicle = byId.get(pair.agv_id), task = allTasks.find(item => item.task_id === pair.task_id);
    const trial = vehicle && task && simulate(vehicle, task, contextFor(task));
    if (trial?.record) moveOn(vehicle, trial.record, map);
  }
  const queue = [], unplaced = [];
  for (const task of tasks.filter(matchingService.eligibleTask).sort(byUrgency)) {
    const held = byId.get(prefer.get(task.task_id) || task.queued_agv);
    let chosen = null, trial = null;
    const reasons = new Set();
    const attempt = vehicle => {
      const result = simulate(vehicle, task, contextFor(task));
      if (!result.record) reasons.add(result.reason);
      return result.record ? result : null;
    };
    if (held && held.level !== 'out' && held.count < MAX_PER_AGV) {
      trial = attempt(held);
      // Xe tạm mất liên lạc/tạm dừng: giữ nguyên chỗ, chưa có dự báo.
      if (trial || held.level === 'hold') chosen = held;
    }
    const limit = trial ? trial.record.completed_elapsed_s - REASSIGN_GAIN_S : Infinity;
    for (const vehicle of vehicles) {
      if (lockAssignments && chosen === held && trial) break;
      if (vehicle === held || vehicle.level !== 'ok' || vehicle.count >= MAX_PER_AGV || (chosen && !trial)) continue;
      // Xe còn bận quá mốc cần vượt thì không thể giao xong sớm hơn, khỏi tính tuyến.
      if (chosen && vehicle.free_at_s >= limit) continue;
      const other = attempt(vehicle);
      if (!other) continue;
      const done = other.record.completed_elapsed_s;
      if (chosen ? done < limit && done < trial.record.completed_elapsed_s : true) { chosen = vehicle; trial = other; }
    }
    if (!chosen) {
      unplaced.push({ task_id: task.task_id, priority: task.priority?.level,
        reason: [...reasons].join(' ') || 'Chưa có AGV nhận thêm được việc.' });
      continue;
    }
    const after = chosen.after_task_id;
    chosen.count++;
    const entry = { task_id: task.task_id, agv_id: chosen.agv_id, order: chosen.count, priority: task.priority?.level,
      pickup_node_id: task.start_node_id, destination_node_id: task.destination_node_id, after_task_id: after,
      reserved: task.queued_agv === chosen.agv_id };
    if (trial) {
      const { pair, record } = trial;
      const startIn = Math.max(0, record.started_elapsed_s - sample), etaIn = Math.max(0, record.completed_elapsed_s - sample);
      const etaAt = now + etaIn * 1000;
      Object.assign(entry, { empty_distance_m: pair.empty_distance_m, delivery_distance_m: pair.delivery_distance_m,
        battery_pct: Math.round(pair.battery_pct * 10) / 10, soc_after_dropoff_pct: pair.soc_after_dropoff_pct,
        remaining_battery_pct: pair.remaining_battery_pct, estimated_energy_wh: pair.estimated_energy_wh,
        start_in_s: Math.round(startIn), eta_in_s: Math.round(etaIn), eta_at: new Date(etaAt).toISOString(),
        late: Date.parse(task.deadline_at) < etaAt,
        reason: `${after ? `Nối sau ${after}: ` : ''}bắt đầu sau khoảng ${clock(startIn)}, giao xong sau khoảng ${clock(etaIn)}, chạy rỗng ${pair.empty_distance_m} m.` });
      moveOn(chosen, record, map);
    } else entry.reason = 'AGV tạm thời không điều được; giữ nguyên chỗ.';
    queue.push(entry);
  }
  return { queue, unplaced, vehicles };
}

module.exports = { buildPlan, vehiclesOf, simulate, isQueued, withoutQueue, byUrgency, dockWindow, hasHomeLeg,
  QUEUE_FIELDS, MAX_PER_AGV, REASSIGN_GAIN_S };
