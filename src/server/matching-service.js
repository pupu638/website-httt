const { munkres } = require('munkres');
const warehouse = require('./warehouse-store');
const batteryModel = require('./battery-model');
const { LOAD_SECONDS, UNLOAD_SECONDS } = require('./task-timing');

const PRIORITIES = ['Khẩn cấp', 'Cao', 'Bình thường'];
const RESERVE_PERCENT = batteryModel.RESERVE_PERCENT;
const BATTERY_WEIGHT = 0.3; // mét phạt cho mỗi 100% thiếu pin trên mỗi mét chuyến đi

function eligibleTask(task) {
  if (task.hold_active || task.assigned_agv) return false;
  const status = String(task.status || '').trim().toLowerCase();
  return !status || ['pending', 'queued', 'cho_phan_cong', 'chờ phân công', 'chờ ghép', 'da_nhap', 'đã nhập'].includes(status);
}

// flaggedAgvs: xe đang bị gắn cờ pin nghi lỗi, không được ghép việc cho đến khi quản trị viên kiểm tra đạt.
function preview({ tasks, agvs, map, states, source = 'manual', now = Date.now(), flaggedAgvs = [] }) {
  if (!Array.isArray(states) || states.length > 100) return { ok: false, errors: ['Danh sách trạng thái AGV không hợp lệ.'] };
  const checked = warehouse.validateMap(map);
  if (!checked.valid) return { ok: false, errors: ['Bản đồ D3 chưa hợp lệ.', ...checked.errors] };
  const mapNodes = new Set(map.nodes.map(node => node.id));
  const mapEdges = new Set(map.edges.filter(edge => edge.enabled !== false).map(edge => edge.id));
  const byAgv = new Map(agvs.map(agv => [agv.agv_id, agv]));
  const runtime = new Map(), errors = [];
  for (const state of states) {
    const id = String(state?.agv_id || '').trim();
    if (!byAgv.has(id)) { errors.push(`AGV ${id || '(trống)'} không có trong D2.`); continue; }
    if (runtime.has(id)) { errors.push(`AGV ${id} bị lặp trong dữ liệu trạng thái.`); continue; }
    const status = String(state.status || 'unknown').trim().toLowerCase();
    const node = String(state.current_node_id || '').trim();
    const edge = String(state.current_edge_id || '').trim();
    const progress = state.edge_progress == null || state.edge_progress === '' ? null : Number(state.edge_progress);
    const rawSoc = state.battery_pct;
    const soc = rawSoc === '' || rawSoc == null ? null : Number(rawSoc);
    if (!['idle', 'busy', 'charging', 'fault', 'maintenance', 'paused', 'unknown'].includes(status)) errors.push(`${id}: trạng thái không hợp lệ.`);
    if (status === 'idle' && state.task_id) errors.push(`${id}: AGV còn giữ nhiệm vụ ${state.task_id}.`);
    if (status === 'idle' && !mapNodes.has(node) && !(mapEdges.has(edge) && progress !== null && Number.isFinite(progress) && progress >= 0 && progress <= 1)) errors.push(`${id}: cần node hoặc vị trí trên edge hợp lệ của D3.`);
    if (status === 'idle' && (soc === null || !Number.isFinite(soc) || soc < 0 || soc > 100)) errors.push(`${id}: pin phải từ 0 đến 100%.`);
    runtime.set(id, { status, task_id: state.task_id || null, current_node_id: edge ? '' : node,
      current_edge_id: edge, edge_progress: progress, battery_pct: soc });
  }
  if (errors.length) return { ok: false, errors };

  const lockedAgvs = new Set(tasks.filter(task => task.assigned_agv && !/hoàn thành|hoan thanh|completed|cancelled|đã hủy|da huy/i.test(String(task.status || '')))
    .map(task => task.assigned_agv));
  const flagged = new Set(flaggedAgvs);
  const available = agvs.filter(agv => agv.enabled && runtime.get(agv.agv_id)?.status === 'idle' && !lockedAgvs.has(agv.agv_id) &&
    !flagged.has(agv.agv_id));
  const waiting = [], pairs = [], cache = new Map();
  const eligible = tasks.filter(eligibleTask);
  const heldCount = tasks.filter(task => task.hold_active && !task.assigned_agv).length;
  function unavailableReason() {
    if (available.length) return 'AGV rảnh đã được dành cho nhiệm vụ ưu tiên hơn; sẽ thử lại ở đợt sau.';
    const counts = { busy: 0, charging: 0, fault: 0, maintenance: 0, paused: 0, unknown: 0, disabled: 0, flagged: 0 };
    for (const agv of agvs) {
      if (!agv.enabled) counts.disabled++;
      else if (flagged.has(agv.agv_id)) counts.flagged++;
      else counts[lockedAgvs.has(agv.agv_id) ? 'busy' : runtime.get(agv.agv_id)?.status || 'unknown'] =
        (counts[lockedAgvs.has(agv.agv_id) ? 'busy' : runtime.get(agv.agv_id)?.status || 'unknown'] || 0) + 1;
    }
    const labels = [['busy', 'đang làm việc'], ['charging', 'đang sạc'], ['fault', 'gặp sự cố'],
      ['maintenance', 'đang bảo trì'], ['paused', 'tạm dừng'], ['unknown', 'mất liên lạc/chưa có dữ liệu'], ['disabled', 'đã tắt'],
      ['flagged', 'bị gắn cờ pin nghi lỗi']];
    const details = labels.filter(([key]) => counts[key]).map(([key, label]) => `${counts[key]} xe ${label}`);
    return details.length ? `Chưa có AGV rảnh (${details.join(', ')}). Sẽ thử lại khi trạng thái xe thay đổi.` : 'Chưa có AGV trong hệ thống.';
  }

  function pairFor(task, agv) {
    const key = `${task.task_id}\u0000${agv.agv_id}`;
    if (cache.has(key)) return cache.get(key);
    const fail = reason => { const result = { ok: false, reason }; cache.set(key, result); return result; };
    if (task.map_id !== map.map_id || task.map_version !== map.version) return fail('Bản đồ của nhiệm vụ khác D3 hiện tại.');
    const weight = Number(task.weight_kg);
    if (task.weight_kg == null || !Number.isFinite(weight) || weight <= 0) return fail('Nhiệm vụ chưa có khối lượng hàng.');
    if (weight > Number(agv.max_payload_kg)) return fail('Vượt tải trọng AGV.');
    const state = runtime.get(agv.agv_id);
    const charger = (map.stations || []).find(station => station.id === agv.charging_station_id);
    if (!charger) return fail('AGV chưa có trạm sạc hợp lệ trên D3.');
    const empty = warehouse.estimateRouteFromPosition(map, { current_node_id: state.current_node_id,
      current_edge_id: state.current_edge_id, edge_progress: state.edge_progress,
      to: task.start_node_id, payload_kg: 0 }, agv);
    if (!empty.ok) return fail('Không có đường từ AGV tới điểm lấy hàng.');
    const loaded = warehouse.estimateRoute(map, { from: task.start_node_id, to: task.destination_node_id, payload_kg: weight }, agv);
    if (!loaded.ok) return fail('Không có đường giao hàng hợp lệ.');
    const returnRoute = warehouse.estimateRoute(map, { from: task.destination_node_id, to: charger.node_id, payload_kg: 0 }, agv);
    if (!returnRoute.ok) return fail('Không có đường từ điểm giao tới trạm sạc.');
    const trip = batteryModel.estimateTrip({ agv, empty, loaded, returnRoute, socPct: state.battery_pct,
      loadingS: LOAD_SECONDS, unloadingS: UNLOAD_SECONDS, reservePct: RESERVE_PERCENT });
    if (!trip.ok) return fail(trip.reason);
    if (!trip.feasible) return fail(`Pin không đủ chuyến đi, đường về trạm và ${RESERVE_PERCENT}% dự phòng.`);
    // Luật 1: quãng đường xe chạy rỗng ngắn nhất. Luật 2: pin nhiều thì đi chuyến dài, pin ít đi chuyến ngắn —
    // phạt (thiếu pin × độ dài chuyến); theo bất đẳng thức hoán vị, tổng phạt nhỏ nhất khi xe pin cao nhận chuyến dài.
    const tripM = empty.distance_m + loaded.distance_m;
    const batteryPenaltyM = BATTERY_WEIGHT * (1 - Math.min(100, state.battery_pct) / 100) * tripM;
    const result = {
      ok: true, agv_id: agv.agv_id, task_id: task.task_id,
      priority: task.priority?.level, deadline_at: task.deadline_at,
      from_node_id: state.current_node_id || null, from_edge_id: state.current_edge_id || null,
      from_edge_progress: state.edge_progress, pickup_node_id: task.start_node_id, destination_node_id: task.destination_node_id,
      empty_distance_m: empty.distance_m, delivery_distance_m: loaded.distance_m, return_distance_m: returnRoute.distance_m,
      battery_pct: Number(state.battery_pct),
      estimated_energy_wh: trip.energy_total_wh, energy_to_dropoff_wh: trip.energy_to_dropoff_wh,
      soc_after_dropoff_pct: trip.soc_after_dropoff_pct,
      remaining_battery_pct: trip.soc_after_return_pct,
      battery_penalty_m: Math.round(batteryPenaltyM * 10) / 10,
      cost_m: empty.distance_m + batteryPenaltyM
    };
    cache.set(key, result);
    return result;
  }

  let free = available;
  for (const level of PRIORITIES) {
    const group = eligible.filter(task => task.priority?.level === level)
      .sort((a, b) => Date.parse(a.deadline_at) - Date.parse(b.deadline_at)
        || Date.parse(a.requested_at) - Date.parse(b.requested_at)
        || a.task_id.localeCompare(b.task_id));
    const selected = [];
    for (const task of group) {
      if (!free.length) { waiting.push({ task_id: task.task_id, priority: level, reason: unavailableReason() }); continue; }
      const feasible = free.map(agv => pairFor(task, agv)).filter(result => result.ok);
      if (!feasible.length) {
        const reasons = [...new Set(free.map(agv => pairFor(task, agv).reason))];
        waiting.push({ task_id: task.task_id, priority: level, reason: reasons.join(' ') });
        continue;
      }
      if (selected.length >= free.length) { waiting.push({ task_id: task.task_id, priority: level, reason: 'AGV rảnh đã dành cho nhiệm vụ đến hạn sớm hơn.' }); continue; }
      const candidates = [...selected, task];
      const matrix = candidates.map(item => free.map(agv => pairFor(item, agv).ok ? pairFor(item, agv).cost_m : Infinity));
      const match = munkres(matrix);
      if (match.length === candidates.length && match.every(([row, col]) => Number.isFinite(matrix[row][col]))) selected.push(task);
      else waiting.push({ task_id: task.task_id, priority: level, reason: 'AGV phù hợp đã dành cho nhiệm vụ đến hạn sớm hơn.' });
    }
    if (!selected.length) continue;
    const matrix = selected.map(task => free.map(agv => pairFor(task, agv).ok ? pairFor(task, agv).cost_m : Infinity));
    const match = munkres(matrix);
    const used = new Set();
    for (const [row, col] of match) {
      if (!Number.isFinite(matrix[row][col])) continue;
      const result = { ...pairFor(selected[row], free[col]) };
      result.candidates = free.map(agv => {
        const option = pairFor(selected[row], agv);
        return option.ok ? { agv_id: agv.agv_id, ok: true, empty_distance_m: option.empty_distance_m,
          battery_pct: option.battery_pct, battery_penalty_m: option.battery_penalty_m,
          cost_m: Math.round(option.cost_m * 10) / 10, chosen: agv.agv_id === free[col].agv_id }
          : { agv_id: agv.agv_id, ok: false, reason: option.reason };
      }).sort((a, b) => (b.ok - a.ok) || (a.cost_m - b.cost_m));
      result.reason = `Xe chạy rỗng ${result.empty_distance_m} m, pin ${result.battery_pct}% → ${result.soc_after_dropoff_pct}% khi giao; `
        + `chọn trong ${result.candidates.filter(item => item.ok).length} xe khả thi.`;
      pairs.push(result); used.add(free[col].agv_id);
    }
    free = free.filter(agv => !used.has(agv.agv_id));
  }
  return {
    ok: true, source, calculated_at: new Date(now).toISOString(), map_id: map.map_id, map_version: map.version,
    battery_reserve_pct: RESERVE_PERCENT, battery_weight: BATTERY_WEIGHT, available_agvs: available.map(agv => agv.agv_id),
    locked_agvs: [...lockedAgvs], flagged_agvs: [...flagged], held_count: heldCount, pairs, waiting,
    unassigned_agvs: free.map(agv => agv.agv_id)
  };
}

module.exports = { preview, eligibleTask };
