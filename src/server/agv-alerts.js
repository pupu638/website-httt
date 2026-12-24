// Cảnh báo chủ động từ D5. Cảnh báo là nguy cơ cần quan sát, không phải biên bản sự cố
// và không gửi lệnh dừng an toàn tới bộ điều khiển AGV.
const fs = require('./persistent-fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { vehiclePolygon, rackPolygon, translated, velocity, polygonDistance } = require('./alert-geometry');
const { inspectPosition } = require('./alert-position');
const { estimateRemainingTrip } = require('./alert-battery');
const { RESERVE_PERCENT } = require('./battery-model');

const DEFAULT_FILE = process.env.AGV_ALERTS_FILE || path.join(
  path.dirname(process.env.AGV_ACTIVITY_FILE || path.resolve(__dirname, '../../data/history/activity.jsonl')),
  'alerts.json');
const MOVING_PHASES = new Set(['to_pickup', 'to_dropoff', 'to_charger']);
const STALL_SECONDS = 30;
const STALL_SPEED_MPS = 0.05;
const PROGRESS_METERS = 0.2;
// Xe đang chạy mà mất từ 2% pin trong 10 giây là tụt bất thường (chạy bình thường chỉ khoảng 0,2%).
const DROP_WINDOW_S = 10;
const DROP_PERCENT = 2;
const rounded = value => Math.round(value * 100) / 100;

// Va chạm đã xảy ra trong kịch bản khác với nguy cơ dự báo từ vị trí trên tuyến.
// Chỉ xác nhận khi mã lỗi và tiếp xúc hình học cùng chỉ về kệ của phiên mô phỏng.
function simulatedShelfCollision(row, agv, map, feed) {
  if (feed.source !== 'simulation' || !feed.collision_rack_id || row.fault_code !== 'SHELF_COLLISION' ||
      row.map_id !== map.map_id || row.map_version !== map.version) return null;
  const rack = map.racks?.find(item => item.id === feed.collision_rack_id);
  const body = vehiclePolygon(row, agv), obstacle = rackPolygon(rack);
  if (!body || !obstacle) return null;
  const clearance = polygonDistance(body, obstacle);
  if (clearance > 1e-9) return null;
  const label = (rack.label || rack.id).replace(/^KỆ\s+/i, '');
  return { type: 'shelf_collision', severity: 'critical', title: `${row.agv_id} đã va vào kệ ${label}`,
    agv_ids: [row.agv_id], task_id: row.task_id || null, rack_id: rack.id,
    details: { fault_code: row.fault_code, current_edge_id: row.current_edge_id, clearance_m: rounded(clearance),
      x_m: row.x_m, y_m: row.y_m, payload_kg: row.payload_kg } };
}

// onEvent(type, alert): type = 'opened' | 'acknowledged' | 'cleared' | 'linked'. Dùng để ghi lịch sử;
// lỗi trong onEvent không bao giờ được làm hỏng việc đánh giá cảnh báo.
function createAlertService({ file = DEFAULT_FILE, now = () => Date.now(), onEvent = null } = {}) {
  let alerts = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  let context = null, lastFingerprint = '';
  const progress = new Map();
  const positionHistory = new Map();
  const batteryHistory = new Map();
  let restoreOnNextEvaluation = [];

  function save() {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(alerts, null, 2));
    fs.renameSync(temporary, file);
  }
  function emit(type, item) {
    if (!onEvent) return;
    try { onEvent(type, { ...item }); } catch (error) { console.error('Không ghi được sự kiện cảnh báo:', error.message); }
  }
  function close(item, at, reason = 'Điều kiện cảnh báo đã hết.') {
    item.status = 'cleared'; item.cleared_at = at; item.clear_reason = reason;
    emit('cleared', item);
  }
  function active() {
    return alerts.filter(item => item.status === 'active').sort((a, b) =>
      (a.severity === 'critical' ? -1 : 0) - (b.severity === 'critical' ? -1 : 0)
      || b.started_at.localeCompare(a.started_at));
  }
  function list({ activeOnly = false, limit = 100, currentContextOnly = false } = {}) {
    const rows = currentContextOnly ? alerts.filter(item => item.context === context) : alerts;
    if (activeOnly) return rows.filter(item => item.status === 'active').map(item => ({ ...item }));
    return [...rows].sort((a, b) => b.started_at.localeCompare(a.started_at)).slice(0, limit).map(item => ({ ...item }));
  }
  function acknowledge(id, actor) {
    const item = alerts.find(row => row.id === id);
    if (!item) throw Object.assign(new Error('Không tìm thấy cảnh báo.'), { status: 404 });
    if (item.status !== 'active') throw Object.assign(new Error('Cảnh báo đã hết điều kiện.'), { status: 409 });
    if (!item.acknowledged_at) {
      item.acknowledged_at = new Date(now()).toISOString();
      item.acknowledged_by = actor;
      save();
      emit('acknowledged', item);
    }
    return { ...item };
  }
  // Gắn các cảnh báo của một AGV (trong phiên hiện tại) với sự cố vừa được báo cáo.
  // Trả về bản chụp các cảnh báo đã xảy ra trước đó để lưu vào biên bản sự cố.
  // Một cảnh báo trỏ tới sự cố mới nhất của AGV (biên bản cũ, kể cả bị từ chối, vẫn giữ bản chụp riêng).
  function linkIncident({ agv_id, incident_id }) {
    const related = alerts.filter(item => item.agv_ids?.includes(agv_id) &&
      (!context || item.context === context));
    let changed = false;
    for (const item of related) if (item.incident_id !== incident_id) {
      item.incident_id = incident_id; changed = true; emit('linked', item);
    }
    if (changed) save();
    return related.sort((a, b) => a.started_at.localeCompare(b.started_at)).map(item => ({ id: item.id,
      key: item.key, type: item.type, severity: item.severity, title: item.title, status: item.status,
      agv_ids: item.agv_ids, task_id: item.task_id || null, rack_id: item.rack_id || null,
      started_at: item.started_at, cleared_at: item.cleared_at || null,
      acknowledged_at: item.acknowledged_at || null, acknowledged_by: item.acknowledged_by || null,
      details: item.details }));
  }

  function evaluate({ snapshot, map, agvs, tasks = [] }) {
    if (!snapshot?.agvs || !map || !Array.isArray(agvs)) return active();
    const feed = snapshot.feed || {};
    const nextContext = `${snapshot.epoch}:${feed.run_id || ''}:${map.map_id}:${map.version}`;
    const at = new Date(now()).toISOString();
    let dirty = false;
    if (context !== nextContext) {
      progress.clear(); positionHistory.clear(); batteryHistory.clear(); lastFingerprint = '';
      for (const item of active()) if (item.context !== nextContext) {
        close(item, at, 'Phiên telemetry hoặc bản đồ đã đổi.'); dirty = true;
      }
      context = nextContext;
    }
    const fingerprint = JSON.stringify([nextContext, feed.source, feed.collision_rack_id, feed.cargo_drop, feed.mode, feed.sample_elapsed_s,
      feed.report_overdue, feed.drift, feed.service_overdue,
      tasks.map(task => [task.task_id, task.start_node_id, task.destination_node_id,
        task.weight_kg, task.map_version]), snapshot.agvs.map(row =>
      [row.agv_id, row.seq, row.data_revision, row.connection?.status,
        ['stale', 'offline'].includes(row.connection?.status) ? Math.floor(row.connection.age_s) : null,
        row.x_m, row.y_m,
        row.heading_deg, row.speed_mps, row.route_remaining_m, row.route_id, row.operating_state,
        row.fault_code, row.task_phase, row.task_id, row.battery_soc_pct, row.payload_kg,
        row.map_id, row.map_version, row.current_node_id, row.current_edge_id, row.edge_progress])]);
    if (fingerprint === lastFingerprint) { if (dirty) save(); return active(); }
    lastFingerprint = fingerprint;

    const byAgv = new Map(agvs.map(agv => [agv.agv_id, agv]));
    const byTask = new Map(tasks.map(task => [task.task_id, task]));
    const usable = row => row.connection?.status === 'online' && byAgv.has(row.agv_id) &&
      !(feed.source === 'simulation' && row.source?.startsWith('simulation') &&
        Number.isFinite(row.elapsed_s) && row.elapsed_s !== feed.sample_elapsed_s);
    const candidates = new Map(), evaluated = new Set();
    const add = (key, value) => candidates.set(key, { key, ...value });
    const fresh = snapshot.agvs.filter(usable);
    // Sự cố đã xảy ra mà chưa ai gửi biên bản: nhắc trước, quá lâu thì chuyển thành khẩn cấp và báo quản trị viên.
    const overdue = feed.source === 'simulation' ? feed.report_overdue : null;
    for (const key of ['report_missing', 'report_overdue']) evaluated.add(key);
    if (overdue) {
      const type = overdue.escalated ? 'report_overdue' : 'report_missing';
      add(type, { type, severity: overdue.escalated ? 'critical' : 'warning',
        title: overdue.escalated ? `Đã báo quản trị viên: ${overdue.agv_id} chưa có biên bản` : `Nhắc gửi biên bản cho ${overdue.agv_id}`,
        agv_ids: [overdue.agv_id], task_id: null, details: { waited_s: overdue.waited_s } });
    }
    const service = feed.source === 'simulation' ? feed.service_overdue : null;
    evaluated.add('service_missing');
    if (service) add('service_missing', { type: 'service_missing', severity: 'warning',
      title: `Pin đã tới nơi, chưa ghi đã lắp cho ${service.agv_id}`, agv_ids: [service.agv_id], task_id: null,
      details: { waited_s: service.waited_s } });
    for (const row of snapshot.agvs) {
      const key = `link:${row.agv_id}`;
      evaluated.add(key);
      if (row.task_id && ['stale', 'offline'].includes(row.connection?.status))
        add(key, { type: 'task_link_loss', severity: row.connection.status === 'offline' ? 'critical' : 'warning',
          title: `Mất liên lạc khi ${row.agv_id} đang có nhiệm vụ`, agv_ids: [row.agv_id],
          task_id: row.task_id, details: { connection: row.connection.status,
            data_age_s: row.connection.age_s, last_seen_at: row.connection.last_seen_at } });
    }
    const verified = [];
    for (const row of fresh) {
      const agv = byAgv.get(row.agv_id);
      const dropKey = `cargo_dropped:${row.agv_id}`;
      evaluated.add(dropKey);
      if (feed.source === 'simulation' && row.fault_code === 'CARGO_DROPPED') {
        const evidence = feed.cargo_drop;
        const confirmed = evidence?.agv_id === row.agv_id && evidence.task_id === row.task_id;
        add(dropKey, { type: 'cargo_dropped', severity: 'critical',
          title: confirmed ? `${row.agv_id} rớt hàng và đã dừng` : `Dữ liệu rớt hàng của ${row.agv_id} cần xác minh`,
          agv_ids: [row.agv_id], task_id: row.task_id || null,
          details: { ...evidence, confirmed, current_edge_id: row.current_edge_id, payload_kg: row.payload_kg } });
      }
      const motorKey = `motor_fault:${row.agv_id}`;
      evaluated.add(motorKey);
      if (row.fault_code === 'DRIVE_MOTOR_FAULT')
        add(motorKey, { type: 'motor_fault', severity: 'critical', title: `${row.agv_id} lỗi động cơ và đã dừng`,
          agv_ids: [row.agv_id], task_id: row.task_id || null,
          details: { current_edge_id: row.current_edge_id || null, x_m: row.x_m, y_m: row.y_m } });
      // Va kệ: xe đã được đưa đi nhưng hồ sơ chưa đóng thì cảnh báo va chạm vẫn còn hiệu lực.
      if (feed.source === 'simulation' && feed.collision_rack_id && row.fault_code === 'SHELF_COLLISION' &&
        (row.being_towed || row.returned_to_station)) {
        const rack = map.racks?.find(item => item.id === feed.collision_rack_id);
        const key = `shelf_collision:${row.agv_id}:${feed.collision_rack_id}`;
        evaluated.add(key);
        add(key, { type: 'shelf_collision', severity: 'critical',
          title: `${row.agv_id} đã va vào kệ ${(rack?.label || feed.collision_rack_id).replace(/^KỆ\s+/i, '')}`,
          agv_ids: [row.agv_id], task_id: row.task_id || null, rack_id: feed.collision_rack_id,
          details: { fault_code: row.fault_code, being_towed: Boolean(row.being_towed), x_m: row.x_m, y_m: row.y_m } });
        positionHistory.delete(row.agv_id); progress.delete(row.agv_id);
        continue;
      }
      // Va kệ: xe đang lệch dần khỏi tuyến về phía kệ, cảnh báo trước khi chạm.
      if (feed.source === 'simulation' && feed.drift?.agv_id === row.agv_id) {
        const key = `rack:${row.agv_id}:${feed.collision_rack_id}`;
        const rack = map.racks?.find(item => item.id === feed.collision_rack_id);
        const clearance = rounded(polygonDistance(vehiclePolygon(row, agv), rackPolygon(rack)));
        evaluated.add(key);
        add(key, { type: 'rack_proximity', severity: 'warning', title: `${row.agv_id} lệch tuyến, nguy cơ va kệ`,
          agv_ids: [row.agv_id], task_id: row.task_id || null, rack_id: rack.id,
          details: { clearance_m: clearance, predicted_clearance_m: 0, offset_m: feed.drift.offset_m, x_m: row.x_m, y_m: row.y_m } });
        positionHistory.delete(row.agv_id);
        continue;
      }
      const depletedKey = `battery_depleted:${row.agv_id}`;
      evaluated.add(depletedKey);
      // Xe đã được đưa đi nhưng hồ sơ chưa đóng: cảnh báo hết pin vẫn còn hiệu lực.
      if (feed.source === 'simulation' && row.fault_code === 'BATTERY_DEPLETED' && (row.being_towed || row.returned_to_station)) {
        add(depletedKey, { type: 'battery_depleted', severity: 'critical', title: `${row.agv_id} hết pin · hồ sơ chưa đóng`,
          agv_ids: [row.agv_id], task_id: row.task_id || null, details: { current_soc_pct: row.battery_soc_pct,
            x_m: row.x_m, y_m: row.y_m, payload_kg: row.payload_kg } });
        positionHistory.delete(row.agv_id); progress.delete(row.agv_id);
        continue;
      }
      // Mô phỏng: xe lỗi được nhân viên chở về trạm (không tự chạy), không còn nằm giữa đường.
      const carried = feed.source === 'simulation' && row.returned_to_station === true;
      if (!carried && row.fault_code === 'BATTERY_DEPLETED' && row.battery_soc_pct === 0) {
        const stopped = row.operating_state === 'fault' && row.speed_mps === 0;
        add(depletedKey, { type: 'battery_depleted', severity: 'critical',
          title: stopped ? `${row.agv_id} hết pin và đã dừng`
            : `Dữ liệu hết pin của ${row.agv_id} cần xác minh trạng thái xe`, agv_ids: [row.agv_id],
          task_id: row.task_id || null, details: { current_soc_pct: 0, x_m: row.x_m,
            y_m: row.y_m, current_edge_id: row.current_edge_id, payload_kg: row.payload_kg } });
      }
      const seconds = feed.source === 'simulation' && Number.isFinite(row.elapsed_s)
        ? row.elapsed_s : Date.parse(row.timestamp) / 1000;
      const suddenKey = `battery_drop:${row.agv_id}`;
      evaluated.add(suddenKey);
      const soc = row.battery_soc_pct;
      if (['working', 'paused'].includes(row.operating_state) && Number.isFinite(soc) && Number.isFinite(seconds)) {
        const recent = (batteryHistory.get(row.agv_id) || []).filter(item =>
          item.seconds <= seconds && seconds - item.seconds <= DROP_WINDOW_S);
        if (!recent.length || recent.at(-1).seconds < seconds) recent.push({ seconds, soc });
        batteryHistory.set(row.agv_id, recent);
        if (soc > 0 && recent[0].soc - soc >= DROP_PERCENT)
          add(suddenKey, { type: 'battery_drop', severity: 'warning', title: `Pin ${row.agv_id} tụt bất thường`,
            agv_ids: [row.agv_id], task_id: row.task_id || null,
            details: { from_soc_pct: rounded(recent[0].soc), current_soc_pct: rounded(soc),
              window_s: seconds - recent[0].seconds, current_edge_id: row.current_edge_id || null,
              x_m: row.x_m, y_m: row.y_m } });
      } else batteryHistory.delete(row.agv_id);
      const key = `position:${row.agv_id}`;
      evaluated.add(key);
      const inspection = inspectPosition({ row, agv, map,
        previous: carried ? undefined : positionHistory.get(row.agv_id), seconds });
      const collisionKey = `shelf_collision:${row.agv_id}:${feed.collision_rack_id}`;
      evaluated.add(collisionKey);
      const collision = simulatedShelfCollision(row, agv, map, feed);
      if (collision) {
        // Giữ chẩn đoán lệch tuyến trong cùng cảnh báo, không dùng điểm va chạm để dự báo.
        if (!inspection.valid) collision.details.reasons = inspection.reasons;
        add(collisionKey, collision);
        positionHistory.delete(row.agv_id);
        progress.delete(row.agv_id);
        continue;
      }
      if (!inspection.valid) {
        if (inspection.reasons.length === 1 && inspection.reasons[0].startsWith('Vị trí nhảy') &&
          Number.isFinite(seconds)) positionHistory.set(row.agv_id,
          { x_m: row.x_m, y_m: row.y_m, seconds });
        else positionHistory.delete(row.agv_id);
        add(key, { type: 'position_anomaly', severity: 'warning',
          title: `Vị trí hoặc tuyến ${row.agv_id} bất thường`, agv_ids: [row.agv_id],
          task_id: row.task_id || null, details: { reasons: inspection.reasons,
            x_m: row.x_m, y_m: row.y_m, current_edge_id: row.current_edge_id || null } });
        continue;
      }
      if (Number.isFinite(seconds)) positionHistory.set(row.agv_id,
        { x_m: row.x_m, y_m: row.y_m, seconds });
      verified.push(row);
    }
    const present = verified.map(row => ({ row, agv: byAgv.get(row.agv_id),
      polygon: vehiclePolygon(row, byAgv.get(row.agv_id)) }));
    const presentIds = new Set(present.map(item => item.row.agv_id));
    const predictionEnabled = feed.mode !== 'paused' && feed.mode !== 'finished';
    const racks = (map.racks || []).map(rack => ({ rack, polygon: rackPolygon(rack) })).filter(item => item.polygon);

    for (const { row, agv, polygon } of present) {
      const batteryKey = `battery:${row.agv_id}`;
      evaluated.add(batteryKey);
      if (['working', 'paused'].includes(row.operating_state) && (row.task_id || row.task_phase === 'to_charger')) {
        const trip = estimateRemainingTrip({ row, agv, task: byTask.get(row.task_id), map });
        const wasActive = active().some(item => item.key === batteryKey);
        if (trip && trip.soc_after_return_pct < RESERVE_PERCENT + (wasActive ? 2 : 0))
          add(batteryKey, { type: 'battery_reserve',
            severity: trip.soc_after_return_pct < 10 || trip.soc_after_dropoff_pct < 0 ? 'critical' : 'warning',
            title: `Pin ${row.agv_id} không đủ chuyến đi và về trạm`, agv_ids: [row.agv_id],
            task_id: row.task_id || null, details: { current_soc_pct: row.battery_soc_pct,
              after_dropoff_pct: trip.soc_after_dropoff_pct,
              after_return_pct: trip.soc_after_return_pct,
              reserve_pct: RESERVE_PERCENT, remaining_distance_m: rounded(trip.distance_m) } });
      }
      const movement = predictionEnabled ? velocity(row) : { x: 0, y: 0 };
      for (const { rack, polygon: obstacle } of racks) {
        const key = `rack:${row.agv_id}:${rack.id}`;
        evaluated.add(key);
        const clearance = polygonDistance(polygon, obstacle);
        let future = clearance, imminent = clearance;
        for (let half = 1; half <= 4; half++) {
          const distance = polygonDistance(translated(polygon, movement.x * half / 2,
            movement.y * half / 2), obstacle);
          future = Math.min(future, distance);
          if (half <= 2) imminent = Math.min(imminent, distance);
        }
        const margin = Number(agv.safe_distance_m || 0) + Number(agv.position_accuracy_m || 0);
        if (clearance <= 0.02 || (Math.hypot(movement.x, movement.y) > STALL_SPEED_MPS &&
          future <= margin && future < clearance - 0.05)) {
          add(key, { type: 'rack_proximity', severity: imminent <= 0.02 ? 'critical' : 'warning',
            title: `Nguy cơ va kệ ${rack.id}`, agv_ids: [row.agv_id], task_id: row.task_id || null,
            rack_id: rack.id, details: { clearance_m: rounded(clearance), predicted_clearance_m: rounded(future),
              safe_distance_m: rounded(margin), x_m: row.x_m, y_m: row.y_m } });
        }
      }

      const key = `stall:${row.agv_id}`;
      evaluated.add(key);
      const moving = feed.mode !== 'paused' && feed.mode !== 'finished' && row.operating_state === 'working' &&
        MOVING_PHASES.has(row.task_phase) && !row.fault_code;
      const seconds = Number.isFinite(row.elapsed_s) && feed.source === 'simulation' ? row.elapsed_s : Date.parse(row.timestamp) / 1000;
      const savedStall = !progress.has(row.agv_id) && active().find(item =>
        item.key === key && item.context === nextContext);
      if (savedStall && moving && Number.isFinite(seconds) && Number(row.speed_mps) <= STALL_SPEED_MPS &&
        savedStall.task_id === (row.task_id || null) && savedStall.details.phase === row.task_phase &&
        (savedStall.details.route_id == null || savedStall.details.route_id === row.route_id) &&
        (savedStall.details.route_remaining_m == null || row.route_remaining_m == null ||
          Number(savedStall.details.route_remaining_m) - Number(row.route_remaining_m) < PROGRESS_METERS) &&
        Math.hypot(row.x_m - savedStall.details.x_m, row.y_m - savedStall.details.y_m) < PROGRESS_METERS) {
        progress.set(row.agv_id, { task_id: row.task_id, phase: row.task_phase, route_id: row.route_id,
          x_m: row.x_m, y_m: row.y_m, route_remaining_m: row.route_remaining_m == null ? null : Number(row.route_remaining_m),
          seconds: seconds - Math.max(STALL_SECONDS, Number(savedStall.details.stopped_s) || 0) });
      }
      const previous = progress.get(row.agv_id);
      if (!moving || !Number.isFinite(seconds)) {
        if (feed.mode !== 'paused' && feed.mode !== 'finished') progress.delete(row.agv_id);
        continue;
      }
      const route = Number(row.route_remaining_m);
      const routeValid = row.route_remaining_m != null && Number.isFinite(route);
      const changed = !previous || previous.task_id !== row.task_id || previous.phase !== row.task_phase ||
        previous.route_id !== row.route_id || seconds < previous.seconds ||
        Math.hypot(row.x_m - previous.x_m, row.y_m - previous.y_m) >= PROGRESS_METERS ||
        (routeValid && previous.route_remaining_m != null && previous.route_remaining_m - route >= PROGRESS_METERS) ||
        Number(row.speed_mps) > STALL_SPEED_MPS;
      if (changed) progress.set(row.agv_id, { task_id: row.task_id, phase: row.task_phase,
        route_id: row.route_id, x_m: row.x_m, y_m: row.y_m,
        route_remaining_m: routeValid ? route : null, seconds });
      const baseline = progress.get(row.agv_id);
      if (!changed && seconds - baseline.seconds >= STALL_SECONDS) {
        add(key, { type: 'stalled', severity: 'warning', title: 'AGV dừng lâu khi đang làm nhiệm vụ',
          agv_ids: [row.agv_id], task_id: row.task_id || null,
          details: { stopped_s: rounded(seconds - baseline.seconds), phase: row.task_phase,
            speed_mps: row.speed_mps, x_m: row.x_m, y_m: row.y_m,
            route_id: row.route_id || null, route_remaining_m: routeValid ? route : null } });
      }
    }

    for (let left = 0; left < present.length; left++) for (let right = left + 1; right < present.length; right++) {
      const a = present[left], b = present[right];
      const ids = [a.row.agv_id, b.row.agv_id].sort();
      const key = `agv:${ids.join(':')}`;
      evaluated.add(key);
      const va = predictionEnabled ? velocity(a.row) : { x: 0, y: 0 };
      const vb = predictionEnabled ? velocity(b.row) : { x: 0, y: 0 };
      const current = polygonDistance(a.polygon, b.polygon);
      let minimum = current, withinTwo = current;
      for (let half = 1; half <= 10; half++) {
        const seconds = half / 2;
        const distance = polygonDistance(
          translated(a.polygon, va.x * seconds, va.y * seconds),
          translated(b.polygon, vb.x * seconds, vb.y * seconds));
        minimum = Math.min(minimum, distance);
        if (seconds <= 2) withinTwo = Math.min(withinTwo, distance);
      }
      const margin = Math.max(Number(a.agv.safe_distance_m || 0), Number(b.agv.safe_distance_m || 0)) +
        Number(a.agv.position_accuracy_m || 0) + Number(b.agv.position_accuracy_m || 0);
      if (current <= margin || (minimum <= margin && minimum < current - 0.05)) {
        add(key, { type: 'agv_proximity', severity: withinTwo <= 0.02 ? 'critical' : 'warning',
          title: `Nguy cơ va chạm ${ids.join(' ↔ ')}`, agv_ids: ids,
          task_id: a.row.task_id || b.row.task_id || null,
          details: { clearance_m: rounded(current), predicted_clearance_m: rounded(minimum),
            safe_distance_m: rounded(margin) } });
      }
    }

    const activeByKey = new Map(active().map(item => [item.key, item]));
    // Các biên bản cũ không lưu key nội bộ. Ghép với điều kiện hiện tại
    // bằng loại cảnh báo, các xe liên quan và kệ trước khi cấp ID mới.
    for (const saved of restoreOnNextEvaluation) {
      let candidate;
      if (saved.status === 'active') {
        candidate = saved.key ? candidates.get(saved.key) : [...candidates.values()].find(item =>
          item.type === saved.type && (item.rack_id || null) === (saved.rack_id || null) &&
          item.agv_ids.join(':') === saved.agv_ids.join(':'));
      }
      const item = { ...saved, context: nextContext, key: candidate?.key || saved.id };
      if (candidate) activeByKey.set(candidate.key, item);
      else if (item.status === 'active') {
        item.status = 'cleared';
        item.cleared_at = at;
        item.clear_reason = 'Điều kiện cảnh báo đã hết khi mở lại phiên.';
      }
      alerts.push(item);
    }
    restoreOnNextEvaluation = [];
    const observedById = new Map(snapshot.agvs.map(row => [row.agv_id, row]));
    for (const [key, candidate] of candidates) {
      const existing = activeByKey.get(key);
      if (existing) {
        existing.details = candidate.details;
        existing.last_seen_at = at;
        if (existing.task_id !== candidate.task_id || existing.title !== candidate.title) {
          existing.task_id = candidate.task_id;
          existing.title = candidate.title;
          dirty = true;
        }
        if (existing.severity !== candidate.severity) { existing.severity = candidate.severity; dirty = true; }
      } else {
        const created = { id: `ALT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
          context: nextContext, ...candidate, status: 'active', started_at: at,
          last_seen_at: at, acknowledged_at: null, acknowledged_by: null, cleared_at: null, incident_id: null };
        alerts.push(created); emit('opened', created);
        dirty = true;
      }
    }
    for (const [key, item] of activeByKey) if (!candidates.has(key) &&
      !(item.type === 'position_anomaly' && item.agv_ids.some(id =>
        ['stale', 'offline'].includes(observedById.get(id)?.connection?.status))) &&
      (evaluated.has(key) || item.agv_ids.some(id => !presentIds.has(id)))) {
      close(item, at, item.agv_ids.some(id => !presentIds.has(id))
        ? 'Không còn telemetry mới để xác nhận nguy cơ.' : 'Điều kiện cảnh báo đã hết.'); dirty = true;
    }
    if (dirty) {
      const recent = alerts.filter(item => item.status !== 'active').slice(-1000);
      alerts = [...recent, ...alerts.filter(item => item.status === 'active')];
      save();
    }
    return active();
  }

  function restoreSavedAlerts(items) {
    restoreOnNextEvaluation = items;
    lastFingerprint = '';
  }
  return { evaluate, list, acknowledge, linkIncident, restoreSavedAlerts };
}

module.exports = { createAlertService, STALL_SECONDS };
