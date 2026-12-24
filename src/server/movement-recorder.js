// Ghi lịch sử di chuyển AGV từ kênh D5. Không ghi từng bản tin (2 giây/bản/xe) vì quá dày;
// chỉ ghi khi trạng thái hoạt động, giai đoạn nhiệm vụ, nhiệm vụ hoặc mã lỗi đổi, và khi kết nối đổi.
// Mỗi bản ghi kèm ảnh chụp thuộc tính của xe tại thời điểm đó (vị trí, pin, tải, tuyến...).
const STATE_LABELS = { idle: 'Rảnh', working: 'Đang làm việc', charging: 'Đang sạc', fault: 'Sự cố',
  maintenance: 'Bảo trì', paused: 'Tạm dừng' };
const PHASE_LABELS = { to_pickup: 'đến điểm lấy hàng', loading: 'bốc hàng', to_dropoff: 'đến điểm giao hàng',
  unloading: 'dỡ hàng', to_charger: 'về trạm sạc' };
const LINK_LABELS = { online: 'Trực tuyến', stale: 'Dữ liệu chậm', offline: 'Mất kết nối' };

const round = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);

function describeState(message) {
  if (!message) return null;
  const state = STATE_LABELS[message.operating_state] || message.operating_state;
  const phase = PHASE_LABELS[message.task_phase];
  return phase ? `${state} (${phase})` : state;
}

function createMovementRecorder({ hub, log }) {
  const lastState = new Map();   // agv_id -> { key, message }
  const lastLink = new Map();    // agv_id -> 'online' | 'stale' | 'offline'
  let epoch = null;

  function stateKey(message) {
    return [message.operating_state, message.task_phase ?? '', message.task_id ?? '', message.fault_code ?? ''].join('|');
  }
  function attributes(message) {
    return { operating_state: message.operating_state, task_phase: message.task_phase ?? null,
      fault_code: message.fault_code ?? null, x_m: round(message.x_m), y_m: round(message.y_m),
      heading_deg: round(message.heading_deg, 1), current_node_id: message.current_node_id ?? null,
      current_edge_id: message.current_edge_id ?? null, next_node_id: message.next_node_id ?? null,
      destination_node_id: message.destination_node_id ?? null, speed_mps: round(message.speed_mps),
      battery_soc_pct: round(message.battery_soc_pct, 1), battery_voltage_v: round(message.battery_voltage_v),
      battery_temp_c: round(message.battery_temp_c, 1), load_state: message.load_state ?? null,
      payload_kg: round(message.payload_kg, 1), route_id: message.route_id ?? null,
      route_remaining_m: round(message.route_remaining_m), distance_traveled_m: round(message.distance_traveled_m),
      run_id: message.run_id ?? null, sim_elapsed_s: round(message.elapsed_s, 1), sample_at: message.timestamp ?? null };
  }
  function resetFor(nextEpoch) {
    if (epoch === nextEpoch) return;
    epoch = nextEpoch; lastState.clear(); lastLink.clear();
  }

  function onMessage(message) {
    resetFor(Number(message.epoch ?? 0));
    const key = stateKey(message), previous = lastState.get(message.agv_id);
    if (previous?.key === key) { previous.message = message; return; }
    lastState.set(message.agv_id, { key, message });
    const to = describeState(message), from = describeState(previous?.message);
    const summary = from ? `${message.agv_id}: ${from} → ${to}${message.task_id ? ` · ${message.task_id}` : ''}`
      : `${message.agv_id} bắt đầu phiên theo dõi ở trạng thái ${to}`;
    log.record({ category: 'movement', action: 'state', actor: message.agv_id, actor_role: 'agv',
      status: message.operating_state === 'fault' ? 'failure' : 'success',
      agv_id: message.agv_id, task_id: message.task_id ?? previous?.message?.task_id ?? null, summary,
      details: { ...attributes(message), previous_state: previous?.message?.operating_state ?? null,
        previous_phase: previous?.message?.task_phase ?? null } });
  }

  // Gọi định kỳ: kết nối được suy ra từ tuổi bản tin nên không có sự kiện riêng để lắng nghe.
  function checkConnections(snapshot = hub.snapshot({ eventCount: 0 })) {
    resetFor(snapshot.epoch);
    const present = new Set();
    for (const agv of snapshot.agvs) {
      present.add(agv.agv_id);
      const status = agv.connection.status, previous = lastLink.get(agv.agv_id);
      lastLink.set(agv.agv_id, status);
      if (!previous || previous === status) continue;
      log.record({ category: 'movement', action: 'connection', actor: agv.agv_id, actor_role: 'agv',
        status: status === 'online' ? 'success' : 'failure', agv_id: agv.agv_id, task_id: agv.task_id ?? null,
        summary: `${agv.agv_id}: ${LINK_LABELS[previous]} → ${LINK_LABELS[status]}`,
        details: { ...attributes(agv), connection: status, previous_connection: previous,
          last_seen_at: agv.connection.last_seen_at, data_age_s: agv.connection.age_s } });
    }
    for (const id of [...lastLink.keys()]) if (!present.has(id)) lastLink.delete(id);
  }

  const unsubscribe = hub.subscribe(onMessage);
  return { checkConnections, stop: unsubscribe };
}

module.exports = { createMovementRecorder, STATE_LABELS, PHASE_LABELS };
