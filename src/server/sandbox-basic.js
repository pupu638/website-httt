// Kịch bản Cơ bản được dựng lúc nạp phiên: thuật toán ghép cặp chọn xe, thuật toán tìm đường lập chuyến,
// xe nhường nhau khi sắp va chạm, AGV-04 lỗi động cơ thì đứng chờ tới khi người dùng xác nhận đã xử lý.
const matchingService = require('./matching-service');
const { planMission, missionRow } = require('./sandbox-mission');
const telemetryFields = require('./telemetry-fields');

const FAULT = { agv_id: 'AGV-04', at_s: 40, code: 'DRIVE_MOTOR_FAULT' };
const LINK_LOSS = { agv_id: 'AGV-01', from_s: 92, to_s: 110 };
const SAFE_M = 2.5;        // khoảng cách tâm xe tối thiểu khi tiến lại gần nhau
const MAX_WAIT_S = 60;     // hai xe chờ lẫn nhau quá lâu thì xe đứng trước trong danh sách được đi
const TASKS = [
  { task_id: 'SIM-TASK-101', from: 'A-01', to: 'D1-01', payload_kg: 100, at_s: 0 },
  { task_id: 'SIM-TASK-102', from: 'D-03', to: 'D2-01', payload_kg: 120, at_s: 0 },
  { task_id: 'SIM-TASK-103', from: 'B-02', to: 'D1-02', payload_kg: 80, at_s: 0 },
  { task_id: 'SIM-TASK-104', from: 'E-05', to: 'D1-03', payload_kg: 60, at_s: 0 },
  { task_id: 'SIM-TASK-105', from: 'D-03', to: 'E-08', payload_kg: 95, at_s: 20 },
];
const distance = (a, b) => Math.hypot(a.x_m - b.x_m, a.y_m - b.y_m);

// Ghép theo từng đợt nhiệm vụ đến; xe đã nhận việc không còn trong đợt sau.
function assign(map, agvs, startRows, startMs) {
  const busy = new Set(), assigned = [];
  const fleet = agvs.map(agv => ({ ...agv, enabled: String(agv.enabled).toLowerCase() !== 'false' }));
  for (const at of [...new Set(TASKS.map(task => task.at_s))]) {
    const now = startMs + at * 1000;
    const tasks = TASKS.filter(task => task.at_s === at).map(task => ({ task_id: task.task_id, status: 'queued',
      map_id: map.map_id, map_version: map.version, start_node_id: task.from, destination_node_id: task.to,
      weight_kg: task.payload_kg, priority: { level: 'Bình thường' }, requested_at: new Date(now).toISOString(),
      deadline_at: new Date(now + 3600e3).toISOString() }));
    const states = startRows.map(row => ({ agv_id: row.agv_id, status: busy.has(row.agv_id) ? 'busy' : 'idle',
      current_node_id: row.current_node_id, battery_pct: row.battery_soc_pct }));
    for (const pair of matchingService.preview({ tasks, agvs: fleet, map, states, source: 'simulation_basic', now }).pairs) {
      busy.add(pair.agv_id);
      assigned.push({ ...TASKS.find(task => task.task_id === pair.task_id), agv_id: pair.agv_id,
        reason: pair.reason, candidates: pair.candidates });
    }
  }
  return assigned;
}

// resolvedS: giây người dùng xác nhận đã sửa động cơ (null = chưa). Kết quả trước giây đó không đổi.
function build({ map, agvs, base, resolvedS = null }) {
  const interval = base.manifest.sample_interval_s, startMs = Date.parse(base.manifest.start_at);
  const startRows = base.telemetry.filter(row => row.elapsed_s === 0);
  const tasks = assign(map, agvs, startRows, startMs);
  const vehicles = startRows.map(start => {
    const task = tasks.find(item => item.agv_id === start.agv_id) || null;
    const still = { ...start, operating_state: 'idle', task_id: null, task_phase: null, route_id: null, speed_mps: 0,
      load_state: 'empty', payload_kg: 0, fault_code: null, distance_traveled_m: 0 };
    const mission = task && planMission({ map, agv: agvs.find(item => item.agv_id === start.agv_id), startRow: still,
      startS: task.at_s, task, blockedEdges: [], interval, runTag: 'basic' });
    if (mission && !mission.ok) throw new Error(`${start.agv_id}: ${mission.reason}`);
    return { id: start.agv_id, still, task, mission, p: 0, waited: 0, yielding: null };
  });
  const sample = (vehicle, p) => {
    if (!vehicle.mission || p < vehicle.task.at_s) return { ...vehicle.still };
    const row = missionRow(vehicle.mission, p - vehicle.task.at_s);
    delete row.reassigned;
    return row;
  };
  const finished = vehicle => !vehicle.mission || vehicle.p >= vehicle.mission.end_s;
  for (const vehicle of vehicles) vehicle.row = sample(vehicle, 0);

  const telemetry = [], events = [];
  const addEvent = (vehicle, type, s, reason = null) => events.push({ event_id: `SIM-BASIC-${vehicle.id}-${type}-${s}-${events.length}`,
    run_id: base.manifest.run_id, timestamp: new Date(startMs + s * 1000).toISOString(), elapsed_s: s,
    agv_id: vehicle.id, task_id: vehicle.task?.task_id || null, route_id: null, event_type: type, reason_code: reason });
  const record = (vehicle, t, extra) => telemetry.push({ ...vehicle.row, ...extra, run_id: base.manifest.run_id,
    agv_id: vehicle.id, elapsed_s: t, seq: t / interval + 1, timestamp: new Date(startMs + t * 1000).toISOString(),
    source: 'simulation', latency_ms: undefined,
    link_status: vehicle.id === LINK_LOSS.agv_id && t >= LINK_LOSS.from_s && t <= LINK_LOSS.to_s ? 'lost' : 'ok' });

  let end = base.manifest.duration_s;
  for (let t = 0; t <= end; t += interval) {
    for (const vehicle of vehicles) {
      const faulted = vehicle.id === FAULT.agv_id && t >= FAULT.at_s && (resolvedS === null || t < resolvedS);
      if (vehicle.id === FAULT.agv_id && t === FAULT.at_s) addEvent(vehicle, 'fault_detected', t, FAULT.code);
      if (vehicle.id === FAULT.agv_id && resolvedS !== null && t === Math.max(resolvedS, FAULT.at_s + interval)) {
        addEvent(vehicle, 'maintenance_completed', t, FAULT.code); addEvent(vehicle, 'operator_resumed', t);
      }
      if (vehicle.id === LINK_LOSS.agv_id && t === LINK_LOSS.from_s) addEvent(vehicle, 'link_lost', t, 'no_message_received');
      if (vehicle.id === LINK_LOSS.agv_id && t === LINK_LOSS.to_s + interval) addEvent(vehicle, 'link_restored', t);
      if (faulted) { record(vehicle, t, { operating_state: 'fault', fault_code: FAULT.code, speed_mps: 0 }); continue; }
      let blocker = null;
      if (t > 0 && !finished(vehicle)) {
        const next = sample(vehicle, vehicle.p + interval);
        blocker = vehicles.find(other => other !== vehicle && distance(next, other.row) < SAFE_M &&
          distance(next, other.row) < distance(vehicle.row, other.row) - 0.01) || null;
        const stuckOnFault = blocker?.id === FAULT.agv_id && resolvedS === null && t >= FAULT.at_s;
        if (blocker && !stuckOnFault && vehicle.waited >= MAX_WAIT_S) blocker = null;
      }
      if (blocker) {
        vehicle.waited += interval;
        if (!vehicle.yielding) addEvent(vehicle, 'yield_started', t, `yield_to_${blocker.id}`);
        vehicle.yielding = blocker.id;
        record(vehicle, t, { operating_state: 'paused', speed_mps: 0, traffic_hold: 'yield' });
        continue;
      }
      if (vehicle.yielding) { addEvent(vehicle, 'yield_ended', t); vehicle.yielding = null; vehicle.waited = 0; }
      const before = vehicle.p;
      if (t > 0) vehicle.p += interval;
      vehicle.row = sample(vehicle, vehicle.p);
      for (const event of vehicle.mission?.events || []) {
        const at = vehicle.task.at_s + event.at;
        if (t === 0 ? at <= 0 : at > before && at <= vehicle.p)
          addEvent(vehicle, event.type, t, event.type === 'task_assigned' ? 'matching_algorithm' : null);
      }
      record(vehicle, t, {});
    }
    // Còn xe chưa xong việc (do chờ) thì kéo dài phiên; xe đang lỗi chưa sửa thì không chờ.
    if (t + interval > end && t < 3600 && vehicles.some(vehicle => !finished(vehicle) &&
      !(resolvedS === null && (vehicle.id === FAULT.agv_id || vehicle.yielding)))) end += interval;
  }
  const route_steps = vehicles.flatMap(vehicle => (vehicle.mission?.routes || []).flatMap(route => route.steps.map(step =>
    ({ ...step, run_id: base.manifest.run_id, task_id: vehicle.task.task_id,
      planned_at: new Date(startMs + vehicle.task.at_s * 1000).toISOString() }))));
  const data = { ...base, telemetry, events, route_steps,
    manifest: { ...base.manifest, duration_s: end, end_at: new Date(startMs + end * 1000).toISOString(),
      scenario_tasks: [...tasks].sort((a, b) => a.task_id.localeCompare(b.task_id)) } };
  return telemetryFields.enrich(data, agvs);
}

module.exports = { build, FAULT };
