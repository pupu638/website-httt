// D5 — kho dữ liệu AGV thời gian thực (process 4.1/4.2).
// Mọi nguồn (bộ giả lập hoặc bộ điều khiển AGV thật) đẩy bản tin vào hub bằng ingest();
// giao diện giám sát (4.0) và thuật toán ghép cặp (3.0) chỉ đọc từ hub, không đọc trực tiếp nguồn.
const agvState = require('./agv-state');
const { OPERATING_STATES } = require('./telemetry-fields');

const DEFAULTS = { intervalS: 2, staleAfterS: 6, offlineAfterS: 10, historyLimit: 900, eventLimit: 200 };

function createHub(options = {}) {
  const config = { ...DEFAULTS, ...options };
  let epoch = 0;
  let frozen = true;
  let feed = null;
  const entries = new Map();   // agv_id -> { latest, history, receivedAt, firstSeenAt, order }
  const routes = new Map();    // route_id -> route
  const events = new Map();    // event_id -> event
  const stats = { accepted: 0, duplicates: 0, out_of_order: 0, invalid: 0, corrections: 0 };
  const listeners = new Set();

  function reset(nextEpoch) {
    epoch = nextEpoch ?? epoch + 1;
    entries.clear(); routes.clear(); events.clear();
  }
  function validate(message) {
    const errors = [];
    if (!message || typeof message !== 'object') return ['Bản tin phải là một đối tượng JSON.'];
    if (!/^[A-Za-z0-9_-]+$/.test(String(message.agv_id || ''))) errors.push('agv_id không hợp lệ.');
    if (!Number.isInteger(message.seq) || message.seq < 0) errors.push('seq phải là số nguyên không âm.');
    if (!Number.isFinite(Date.parse(message.timestamp))) errors.push('timestamp không hợp lệ.');
    if (!Number.isFinite(message.x_m) || !Number.isFinite(message.y_m)) errors.push('x_m và y_m phải là số.');
    if (!Number.isFinite(message.battery_soc_pct) || message.battery_soc_pct < 0 || message.battery_soc_pct > 100) errors.push('battery_soc_pct phải từ 0 đến 100.');
    if (!OPERATING_STATES.includes(message.operating_state)) errors.push('operating_state không hợp lệ.');
    return errors;
  }

  // Trả về { accepted, reason }. Thứ tự: (epoch, seq, revision). Bản tin cũ hơn bản mới nhất
  // không được ghi đè trạng thái (FR21); cùng seq nhưng revision lớn hơn là bản hiệu chỉnh
  // (ví dụ vừa giao nhiệm vụ nên quỹ đạo từ thời điểm đó đổi).
  function ingest(message, { now = Date.now() } = {}) {
    const errors = validate(message);
    if (errors.length) { stats.invalid++; return { accepted: false, reason: 'invalid', errors }; }
    const messageEpoch = Number(message.epoch ?? 0), revision = Number(message.data_revision ?? 0);
    if (messageEpoch < epoch) { stats.out_of_order++; return { accepted: false, reason: 'out_of_order' }; }
    if (messageEpoch > epoch) reset(messageEpoch);
    let entry = entries.get(message.agv_id);
    if (entry) {
      const last = entry.order;
      if (message.seq < last.seq) { stats.out_of_order++; return { accepted: false, reason: 'out_of_order' }; }
      if (message.seq === last.seq) {
        if (revision <= last.revision) { stats.duplicates++; return { accepted: false, reason: 'duplicate' }; }
        stats.corrections++;
        entry.history.pop();
      }
    } else {
      entry = { history: [], firstSeenAt: now };
      entries.set(message.agv_id, entry);
    }
    entry.latest = { ...message }; entry.order = { seq: message.seq, revision }; entry.receivedAt = now;
    // Một bản tin mới xác nhận kết nối đã phục hồi, kể cả khi phiên đang tạm dừng.
    entry.frozenConnection = 'online';
    entry.history.push({ seq: message.seq, timestamp: message.timestamp, elapsed_s: message.elapsed_s ?? null,
      x_m: message.x_m, y_m: message.y_m, heading_deg: message.heading_deg ?? null, speed_mps: message.speed_mps ?? null,
      battery_soc_pct: message.battery_soc_pct, operating_state: message.operating_state, task_id: message.task_id ?? null,
      current_node_id: message.current_node_id ?? null, current_edge_id: message.current_edge_id ?? null,
      distance_traveled_m: message.distance_traveled_m ?? null, route_id: message.route_id ?? null });
    if (entry.history.length > config.historyLimit) { entry.history.shift(); entry.historyTruncated = true; }
    stats.accepted++;
    for (const listener of listeners) { try { listener(entry.latest); } catch { /* người nghe lỗi không được chặn nguồn */ } }
    return { accepted: true };
  }

  // Xe bị rút khỏi đội (tạm ngưng) thì bỏ khỏi kênh; giữ lại sẽ bị hiểu nhầm là mất liên lạc.
  function forget(agvId) { return entries.delete(agvId); }

  // FR22: lộ trình có phiên bản mới thì lưu, gửi lại cùng route_id thì bỏ qua.
  function ingestRoute(route) {
    if (!route?.route_id || !route.agv_id || !Array.isArray(route.steps) || !route.steps.length) return { accepted: false, reason: 'invalid' };
    if (routes.has(route.route_id)) return { accepted: false, reason: 'duplicate' };
    routes.set(route.route_id, { ...route, steps: route.steps.map(step => ({ edge_id: step.edge_id,
      from_node_id: step.from_node_id, to_node_id: step.to_node_id, length_m: step.length_m })),
    length_m: route.steps.reduce((sum, step) => sum + Number(step.length_m), 0) });
    return { accepted: true };
  }
  function ingestEvent(event) {
    if (!event?.event_id || events.has(event.event_id)) return { accepted: false, reason: 'duplicate' };
    events.set(event.event_id, { ...event });
    if (events.size > config.eventLimit) events.delete(events.keys().next().value);
    return { accepted: true };
  }
  function setFeed(meta, { missingAgvs = [], now = Date.now() } = {}) {
    const nextFrozen = meta.mode !== 'running';
    const missing = new Set(missingAgvs);
    if (!frozen && nextFrozen) {
      // Giữ trạng thái tại lúc tạm dừng; xe đã stale/offline không được tự phục hồi.
      for (const entry of entries.values()) entry.frozenConnection = connection(entry, now).status;
    }
    if (frozen && !nextFrozen) {
      // Chỉ xe trực tuyến có chủ đích tạm dừng mới được làm mới đồng hồ khi chạy tiếp.
      for (const [id, entry] of entries) {
        if (entry.frozenConnection === 'online' && !entry.missingDuringFreeze && !missing.has(id)) entry.receivedAt = now;
        entry.frozenConnection = null;
        entry.missingDuringFreeze = false;
      }
    }
    if (nextFrozen) for (const [id, entry] of entries) entry.missingDuringFreeze = missing.has(id);
    frozen = nextFrozen;
    feed = { ...meta, epoch, interval_s: meta.interval_s ?? config.intervalS };
  }

  function connection(entry, now) {
    const ageS = Math.max(0, (now - entry.receivedAt) / 1000);
    const measured = ageS <= config.staleAfterS ? 'online' : ageS <= config.offlineAfterS ? 'stale' : 'offline';
    const status = frozen && !entry.missingDuringFreeze ? entry.frozenConnection || 'online' : measured;
    return { status, age_s: Number(ageS.toFixed(1)), last_seen_at: new Date(entry.receivedAt).toISOString(), feed_frozen: frozen };
  }
  function activeRoutes() {
    const result = [];
    for (const entry of entries.values()) {
      const route = entry.latest.route_id && routes.get(entry.latest.route_id);
      if (route) result.push({ agv_id: route.agv_id, route_id: route.route_id, leg: route.leg ?? null,
        task_id: route.task_id ?? null, steps: route.steps, length_m: route.length_m });
    }
    return result;
  }
  function snapshot({ now = Date.now(), eventCount = 12 } = {}) {
    const agvs = [...entries.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, entry]) =>
      ({ ...entry.latest, connection: connection(entry, now) }));
    return { generated_at: new Date(now).toISOString(), epoch, feed, agvs, routes: activeRoutes(),
      events: [...events.values()].slice(-eventCount).reverse(), stats: { ...stats } };
  }
  // Đầu vào chuẩn cho 3.0: trạng thái đã chuẩn hóa theo agv-state, kèm tuổi dữ liệu.
  // AGV mất kết nối hoặc dữ liệu quá hạn được coi là 'unknown' nên không bao giờ được giao việc.
  function matchingStates({ now = Date.now() } = {}) {
    return [...entries.values()].map(entry => {
      const link = connection(entry, now);
      const state = agvState.fromTelemetry(entry.latest);
      return { ...state, status: link.status === 'online' ? state.status : 'unknown',
        x_m: entry.latest.x_m, y_m: entry.latest.y_m, heading_deg: entry.latest.heading_deg,
        next_node_id: entry.latest.next_node_id ?? null, destination_node_id: entry.latest.destination_node_id ?? null,
        route_remaining_m: entry.latest.route_remaining_m ?? null, estimated_free_in_s: entry.latest.estimated_free_in_s ?? null,
        payload_kg: entry.latest.payload_kg ?? 0, task_phase: entry.latest.task_phase ?? null,
        connection: link.status, data_age_s: link.age_s, observed_at: entry.latest.timestamp };
    }).sort((a, b) => a.agv_id.localeCompare(b.agv_id));
  }
  function history(agvId, { limit = 120, sinceSeq = -1 } = {}) {
    const entry = entries.get(agvId);
    if (!entry) return null;
    const available = entry.history.filter(item => item.seq > sinceSeq);
    const rows = available.slice(-Math.max(1, limit));
    const odometer = entry.latest.distance_traveled_m ?? null;
    // So sánh cả mẫu đầu với cursor: chỉ kiểm tra các cặp trong rows sẽ bỏ sót
    // bản tin ngay sau since_seq. Limit hoặc bộ đệm cắt bớt dữ liệu cũng không đầy đủ.
    const firstGap = sinceSeq >= 0 && rows.length && rows[0].seq > sinceSeq + 1 ? 1 : 0;
    const gaps = firstGap + rows.slice(1).filter((row, index) => row.seq - rows[index].seq > 1).length;
    const truncated = available.length > rows.length || Boolean(entry.historyTruncated &&
      (sinceSeq < 0 || sinceSeq < entry.history[0].seq - 1));
    return { agv_id: agvId, epoch, samples: rows.length, distance_traveled_m: odometer,
      gaps, truncated, complete: gaps === 0 && !truncated, rows };
  }
  function routeHistory({ agvId, limit = 50 } = {}) {
    return [...routes.values()].filter(route => !agvId || route.agv_id === agvId).slice(-limit).reverse();
  }

  return { config, forget, ingest, ingestRoute, ingestEvent, setFeed, reset, snapshot, matchingStates, history, routeHistory,
    hasRoute: id => routes.has(id), hasEvent: id => events.has(id),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    get epoch() { return epoch; } };
}

module.exports = { createHub, DEFAULTS, hub: createHub() };
