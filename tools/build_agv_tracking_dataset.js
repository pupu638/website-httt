// Deterministic, map-aware AGV telemetry for local tracking/replay demos.
const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('xlsx');
const warehouse = require('../src/server/warehouse-store');
const fields = require('../src/server/telemetry-fields');

const ROOT = path.join(__dirname, '..');
// node tools/build_agv_tracking_dataset.js [--scenario=start|demo]
// start (mặc định): đầu ngày, cả 5 AGV rảnh tại dock sạc; nhiệm vụ do website giao -> data/agv/simulation
// demo: kịch bản 10 phút có sẵn nhiệm vụ, lỗi xe, mất liên lạc -> data/agv/simulation-demo
const SCENARIO = (process.argv.find(arg => arg.startsWith('--scenario=')) || '--scenario=start').split('=')[1];
if (!['start', 'demo'].includes(SCENARIO)) throw new Error('--scenario phải là start hoặc demo');
const OUTPUT = path.join(ROOT, 'data', 'agv', SCENARIO === 'demo' ? 'simulation-demo' : 'simulation');
const MAP = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'warehouse', 'maps', 'warehouse-01.json'), 'utf8'));
const book = XLSX.readFile(path.join(ROOT, 'data', 'agv', 'agvs.xlsx'));
const AGVS = XLSX.utils.sheet_to_json(book.Sheets.AGVs, { defval: '', raw: true });
const RUN_ID = SCENARIO === 'demo' ? 'SIM-WAREHOUSE-01-10MIN-2S' : 'SIM-WAREHOUSE-01-START-2S';
const START_MS = Date.parse('2026-12-01T09:00:00+07:00');
const INTERVAL_S = 2;
const DURATION_S = SCENARIO === 'demo' ? 600 : 60;
// Khoảng thời gian AGV không gửi được bản tin (giây, gồm cả hai đầu). Dùng để thử nghiệm FR17/FR21.
const LINK_LOSS = SCENARIO === 'demo' ? { 'AGV-01': [92, 110] } : {};
const isLost = (agvId, t) => { const w = LINK_LOSS[agvId]; return Boolean(w) && t >= w[0] && t <= w[1]; };
const nodeById = new Map(MAP.nodes.map(node => [node.id, node]));
const edgeById = new Map(MAP.edges.map(edge => [edge.id, edge]));
const stationById = new Map(MAP.stations.map(station => [station.id, station]));
const telemetry = [], routeSteps = [], events = [];
let nextRoute = 1, nextEvent = 1;

const round = (value, digits = 3) => Number(value.toFixed(digits));
const timestamp = elapsed => new Date(START_MS + elapsed * 1000).toISOString();
function emitEvent(state, elapsed, type, reason = null) {
  events.push({
    event_id: `SIM-EVT-${String(nextEvent++).padStart(3, '0')}`,
    run_id: RUN_ID, timestamp: timestamp(elapsed), elapsed_s: elapsed,
    agv_id: state.agv.agv_id, task_id: state.task_id, route_id: state.route?.id || null,
    event_type: type, reason_code: reason,
  });
}
function heading(from, to) {
  return round((360 - Math.atan2(to.y_m - from.y_m, to.x_m - from.x_m) * 180 / Math.PI) % 360, 1);
}
function makeRoute(state, elapsed, fromId, toId, leg, payloadKg) {
  const result = warehouse.estimateRoute(MAP, { from: fromId, to: toId, payload_kg: payloadKg }, state.agv);
  if (!result.ok || result.edge_path.length === 0) throw new Error(`${state.agv.agv_id}: ${result.error || 'empty route'}`);
  const id = `SIM-ROUTE-${String(nextRoute++).padStart(3, '0')}`;
  const steps = result.edge_path.map((edgeId, index) => {
    const edge = edgeById.get(edgeId);
    const fromNodeId = result.node_path[index], toNodeId = result.node_path[index + 1];
    if (!edge || !((edge.from === fromNodeId && edge.to === toNodeId) ||
      (edge.direction === 'bidirectional' && edge.to === fromNodeId && edge.from === toNodeId))) {
      throw new Error(`Invalid directed edge ${edgeId}: ${fromNodeId} -> ${toNodeId}`);
    }
    const step = {
      run_id: RUN_ID, route_id: id, planned_at: timestamp(elapsed), agv_id: state.agv.agv_id,
      task_id: state.task_id, leg, step_order: index + 1, edge_id: edgeId,
      from_node_id: fromNodeId, to_node_id: toNodeId, length_m: Number(edge.length_m),
      reverse: edge.from !== fromNodeId,
      map_id: MAP.map_id, map_version: MAP.version,
    };
    routeSteps.push(step);
    return step;
  });
  state.route = { id, steps, index: 0, progress_m: 0, destination: toId, arrived: false };
  state.node_id = fromId;
  state.heading_deg = heading(nodeById.get(fromId), nodeById.get(steps[0].to_node_id));
  emitEvent(state, elapsed, 'route_started');
}
function createState(agvId, nodeId, soc, taskId, phase, payloadKg, operatingState) {
  const agv = AGVS.find(item => item.agv_id === agvId);
  const node = nodeById.get(nodeId);
  if (!agv || !node) throw new Error(`Missing AGV/node: ${agvId}/${nodeId}`);
  return {
    agv, node_id: nodeId, x_m: node.x_m, y_m: node.y_m,
    heading_deg: Number(agv.initial_heading_deg), energy_wh: agv.battery_capacity_wh * soc / 100,
    task_id: taskId, task_phase: phase, payload_kg: payloadKg,
    operating_state: operatingState, load_state: payloadKg > 0 ? 'loaded' : 'empty',
    route: null, speed_mps: 0, fault_code: null, unload_until: null, charge_until_pct: null, link_lost: false,
  };
}
const states = SCENARIO === 'start' ? [
  createState('AGV-01', 'P1', 92, null, null, 0, 'idle'),
  createState('AGV-02', 'P2', 85, null, null, 0, 'idle'),
  createState('AGV-03', 'P3', 78, null, null, 0, 'idle'),
  createState('AGV-04', 'P4', 88, null, null, 0, 'idle'),
  createState('AGV-05', 'P5', 95, null, null, 0, 'idle'),
] : [
  // Demo cũng bắt đầu đầu ca: cả 5 AGV đứng tại trạm sạc của mình, rồi chạy rỗng tới điểm lấy hàng.
  createState('AGV-01', 'P1', 82, 'SIM-TASK-101', 'to_pickup', 0, 'working'),
  createState('AGV-02', 'P2', 74, 'SIM-TASK-102', 'to_pickup', 0, 'working'),
  createState('AGV-03', 'P3', 64, null, null, 0, 'charging'),
  createState('AGV-04', 'P4', 69, 'SIM-TASK-104', 'to_pickup', 0, 'working'),
  createState('AGV-05', 'P5', 87, null, null, 0, 'idle'),
];
const byId = new Map(states.map(state => [state.agv.agv_id, state]));
// Nhiệm vụ của kịch bản demo: điểm lấy, điểm giao và khối lượng hàng.
const TASK_PLANS = {
  'AGV-01': { task_id: 'SIM-TASK-101', from: 'A-01', to: 'D1-01', payload_kg: 100 },
  'AGV-02': { task_id: 'SIM-TASK-102', from: 'D-03', to: 'D2-01', payload_kg: 120 },
  'AGV-04': { task_id: 'SIM-TASK-104', from: 'E-05', to: 'D1-03', payload_kg: 60 },
  // AGV-05 chuyển hàng giữa hai kệ; tuyến ngắn nhất đi qua E-015 (cạnh kệ D) nên ở kịch bản sự cố xe phải tính lại đường.
  'AGV-05': { task_id: 'SIM-TASK-105', from: 'D-03', to: 'E-08', payload_kg: 95, assign_at: 20, stay_after: true },
};

function initialize() {
  for (const id of ['AGV-01', 'AGV-02', 'AGV-04']) {
    const state = byId.get(id);
    emitEvent(state, 0, 'task_assigned');
    makeRoute(state, 0, state.node_id, TASK_PLANS[id].from, 'empty_to_pickup', 0);
  }
  emitEvent(byId.get('AGV-03'), 0, 'charging_started');
  byId.get('AGV-03').charge_until_pct = 66;
}
function transition(state, t) {
  const id = state.agv.agv_id;
  if (isLost(id, t) && !state.link_lost) { state.link_lost = true; emitEvent(state, t, 'link_lost', 'no_message_received'); }
  if (!isLost(id, t) && state.link_lost) { state.link_lost = false; emitEvent(state, t, 'link_restored'); }
  if (state.operating_state === 'charging' && state.charge_until_pct !== null &&
    state.energy_wh / state.agv.battery_capacity_wh * 100 >= state.charge_until_pct) {
    state.operating_state = 'idle'; state.charge_until_pct = null;
    emitEvent(state, t, 'charging_completed');
  }
  if (id === 'AGV-04' && t === 100) {
    state.operating_state = 'working'; state.task_phase = state.resume_phase; state.resume_phase = null;
    emitEvent(state, t, 'operator_resumed');
  }
  if (id === 'AGV-04' && t === 40) {
    state.resume_phase = state.task_phase;
    state.operating_state = 'fault'; state.speed_mps = 0; state.fault_code = 'DRIVE_MOTOR_FAULT';
    emitEvent(state, t, 'fault_detected', state.fault_code);
  }
  if (id === 'AGV-04' && t === 50) {
    state.operating_state = 'maintenance'; state.speed_mps = 0;
    emitEvent(state, t, 'maintenance_started', state.fault_code);
  }
  if (id === 'AGV-04' && t === 90) {
    emitEvent(state, t, 'maintenance_completed', state.fault_code);
    state.operating_state = 'paused'; state.speed_mps = 0; state.fault_code = null;
    emitEvent(state, t, 'task_paused', 'awaiting_operator_resume');
  }
  if (id === 'AGV-05' && t === TASK_PLANS[id].assign_at) {
    state.task_id = TASK_PLANS[id].task_id; state.task_phase = 'to_pickup'; state.operating_state = 'working';
    emitEvent(state, t, 'task_assigned');
    makeRoute(state, t, state.node_id, TASK_PLANS[id].from, 'empty_to_pickup', 0);
  }
  if (state.route?.arrived) {
    const arrivedLeg = state.task_phase;
    state.route = null; state.speed_mps = 0;
    if (arrivedLeg === 'to_dropoff') {
      state.task_phase = 'unloading'; state.unload_until = t + 10;
      emitEvent(state, t, 'arrived_dropoff');
      emitEvent(state, t, 'unloading_started');
    } else if (arrivedLeg === 'to_pickup') {
      state.task_phase = 'loading'; state.unload_until = t + 10;
      emitEvent(state, t, 'arrived_pickup');
      emitEvent(state, t, 'loading_started');
    } else if (arrivedLeg === 'to_charger') {
      state.task_phase = null; state.operating_state = 'idle';
      emitEvent(state, t, 'arrived_charger');
    }
  }
  if (state.unload_until !== null && t >= state.unload_until) {
    state.unload_until = null;
    if (state.task_phase === 'unloading') {
      emitEvent(state, t, 'unloading_completed');
      emitEvent(state, t, 'task_completed');
      state.task_id = null; state.task_phase = 'to_charger';
      state.payload_kg = 0; state.load_state = 'empty';
      // Xe chuyển hàng giữa hai kệ đứng chờ việc tiếp tại kệ đích, không về trạm sạc.
      if (TASK_PLANS[id]?.stay_after) { state.task_phase = null; state.operating_state = 'idle'; return; }
      const charger = stationById.get(state.agv.charging_station_id);
      makeRoute(state, t, state.node_id, charger.node_id, 'empty_to_charger', 0);
    } else if (state.task_phase === 'loading' && TASK_PLANS[id]) {
      const plan = TASK_PLANS[id];
      emitEvent(state, t, 'loading_completed');
      state.payload_kg = plan.payload_kg; state.load_state = 'loaded'; state.task_phase = 'to_dropoff';
      makeRoute(state, t, state.node_id, plan.to, 'loaded_delivery', plan.payload_kg);
    }
  }
}
function record(state, t) {
  const route = state.route;
  const step = route && !route.arrived ? route.steps[route.index] : null;
  const onNode = state.node_id !== null;
  telemetry.push({
    run_id: RUN_ID, timestamp: timestamp(t), elapsed_s: t, seq: t / INTERVAL_S + 1,
    agv_id: state.agv.agv_id, map_id: MAP.map_id, map_version: MAP.version,
    x_m: round(state.x_m), y_m: round(state.y_m), heading_deg: state.heading_deg,
    current_edge_id: onNode ? null : step?.edge_id || null,
    edge_progress: onNode ? null : round(step.reverse ? 1 - route.progress_m / step.length_m : route.progress_m / step.length_m, 5),
    link_status: isLost(state.agv.agv_id, t) ? 'lost' : 'ok',
    current_node_id: state.node_id, speed_mps: round(state.speed_mps),
    battery_soc_pct: round(state.energy_wh / state.agv.battery_capacity_wh * 100),
    battery_energy_wh: round(state.energy_wh), operating_state: state.operating_state,
    task_id: state.task_id, task_phase: state.task_phase, route_id: route?.id || null,
    load_state: state.load_state, payload_kg: state.payload_kg,
    fault_code: state.fault_code, source: 'simulation',
  });
}
function advance(state) {
  let remainingS = INTERVAL_S, traveledM = 0;
  const route = state.route;
  if (state.operating_state === 'working' && route && !route.arrived) {
    while (remainingS > 1e-9 && !route.arrived) {
      const step = route.steps[route.index], edge = edgeById.get(step.edge_id);
      const speed = Math.min(Number(state.agv.nominal_speed_mps), Number(edge.speed_limit_mps)) * 0.9;
      const remainingM = step.length_m - route.progress_m;
      const seconds = Math.min(remainingS, remainingM / speed);
      const distanceM = seconds * speed;
      route.progress_m += distanceM; traveledM += distanceM; remainingS -= seconds;
      const from = nodeById.get(step.from_node_id), to = nodeById.get(step.to_node_id);
      const progress = Math.min(1, route.progress_m / step.length_m);
      state.x_m = from.x_m + (to.x_m - from.x_m) * progress;
      state.y_m = from.y_m + (to.y_m - from.y_m) * progress;
      state.heading_deg = heading(from, to);
      state.node_id = null;
      if (route.progress_m + 1e-8 >= step.length_m) {
        state.node_id = step.to_node_id;
        state.x_m = to.x_m; state.y_m = to.y_m;
        route.index += 1; route.progress_m = 0;
        if (route.index === route.steps.length) route.arrived = true;
      }
    }
  }
  state.speed_mps = traveledM / INTERVAL_S;
  const capacity = Number(state.agv.battery_capacity_wh);
  if (state.operating_state === 'charging') {
    const charger = stationById.get(state.agv.charging_station_id);
    const watts = Math.min(Number(state.agv.max_charge_power_w), Number(charger.max_charge_power_w));
    const netWh = (watts * Number(state.agv.charging_efficiency_pct) / 100 - Number(state.agv.idle_power_w)) * INTERVAL_S / 3600;
    state.energy_wh = Math.min(capacity, state.energy_wh + netWh);
  } else {
    const ratio = Math.min(1, state.payload_kg / Number(state.agv.max_payload_kg));
    const whPerM = Number(state.agv.energy_consumption_empty_wh_per_m) + ratio *
      (Number(state.agv.energy_consumption_loaded_wh_per_m) - Number(state.agv.energy_consumption_empty_wh_per_m));
    state.energy_wh = Math.max(0, state.energy_wh - traveledM * whPerM - Number(state.agv.idle_power_w) * INTERVAL_S / 3600);
  }
}
function verify() {
  if (telemetry.length !== states.length * (DURATION_S / INTERVAL_S + 1)) throw new Error('Wrong sample count');
  const routes = new Set(routeSteps.map(step => step.route_id));
  for (const state of states) {
    const rows = telemetry.filter(row => row.agv_id === state.agv.agv_id);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row.elapsed_s !== i * INTERVAL_S || row.seq !== i + 1) throw new Error('Missing sample');
      if (row.route_id && !routes.has(row.route_id)) throw new Error('Missing route');
      if (row.x_m < 0 || row.x_m > MAP.coordinate_system.width_m || row.y_m < 0 || row.y_m > MAP.coordinate_system.height_m) throw new Error('Outside map');
      if (row.current_node_id && !nodeById.has(row.current_node_id)) throw new Error('Unknown node');
      if (row.current_edge_id && !edgeById.has(row.current_edge_id)) throw new Error('Unknown edge');
      if (row.current_edge_id) {
        const edge = edgeById.get(row.current_edge_id), a = nodeById.get(edge.from), b = nodeById.get(edge.to);
        const ex = a.x_m + (b.x_m - a.x_m) * row.edge_progress, ey = a.y_m + (b.y_m - a.y_m) * row.edge_progress;
        if (Math.hypot(ex - row.x_m, ey - row.y_m) > 0.01) throw new Error(`${row.agv_id}@${row.elapsed_s}: edge_progress không khớp tọa độ`);
      }
      if (row.battery_soc_pct < 0 || row.battery_soc_pct > 100) throw new Error('Invalid SOC');
      if (row.speed_mps > Number(state.agv.max_speed_mps) + 1e-6) throw new Error('Excess speed');
      if (i && row.operating_state !== 'charging' && rows[i-1].operating_state !== 'charging' && row.battery_energy_wh > rows[i-1].battery_energy_wh + 0.002) throw new Error('Unexpected battery gain');
    }
    const last = rows.at(-1);
    if (last.operating_state === 'working') throw new Error(`${last.agv_id} vẫn đang chạy ở giây ${DURATION_S}; tăng DURATION_S.`);
  }
  const ids = new Set();
  for (const row of telemetry) {
    if (ids.has(row.msg_id)) throw new Error(`Trùng msg_id ${row.msg_id}`);
    ids.add(row.msg_id);
    const missing = fields.missingColumns(row);
    if (missing.length) throw new Error(`Thiếu cột ${missing.join(', ')}`);
  }
}
function writeJsonl(name, rows) {
  fs.writeFileSync(path.join(OUTPUT, name), rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}
if (SCENARIO === 'demo') initialize();
for (let t = 0; t <= DURATION_S; t += INTERVAL_S) {
  for (const state of states) { if (SCENARIO === 'demo') transition(state, t); record(state, t); }
  if (t < DURATION_S) for (const state of states) advance(state);
}
fields.enrich({ telemetry, route_steps: routeSteps }, AGVS);
for (let i = 0; i < telemetry.length; i++) telemetry[i] = fields.orderRow(telemetry[i]);
for (const step of routeSteps) delete step.start_m;
verify();
fs.mkdirSync(OUTPUT, { recursive: true });
const manifest = {
  schema_version: '2.0', run_id: RUN_ID, source: 'simulation', display_timezone: 'Asia/Bangkok',
  telemetry_columns: fields.COLUMN_NAMES,
  link_loss: LINK_LOSS,
  start_at: timestamp(0), end_at: timestamp(DURATION_S), duration_s: DURATION_S,
  sample_interval_s: INTERVAL_S, agv_count: states.length,
  telemetry_rows: telemetry.length, route_step_rows: routeSteps.length, event_rows: events.length,
  map_id: MAP.map_id, map_version: MAP.version,
  agv_config: '../agvs.xlsx', map_file: '../../warehouse/maps/warehouse-01.json',
  files: ['telemetry.jsonl', 'route_steps.jsonl', 'events.jsonl'],
  scenario_tasks: SCENARIO === 'start' ? [] : Object.entries(TASK_PLANS)
    .map(([agv_id, plan]) => ({ task_id: plan.task_id, agv_id, from: plan.from, to: plan.to, payload_kg: plan.payload_kg })),
  assumptions: {
    route_speed_factor: 0.9,
    battery_model: 'D2 Wh/m by payload plus idle W; charge power limited by D2 and D3 station',
    no_traffic_reservation: true,
    simulation_tasks_are_separate_from_imported_tasks: true,
  },
};
fs.writeFileSync(path.join(OUTPUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
writeJsonl('telemetry.jsonl', telemetry);
writeJsonl('route_steps.jsonl', routeSteps);
writeJsonl('events.jsonl', events);
fs.writeFileSync(path.join(OUTPUT, 'dispatches.json'), JSON.stringify({ revision: 0, records: [] }, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ output: OUTPUT, ...Object.fromEntries(['telemetry_rows','route_step_rows','event_rows'].map(key => [key, manifest[key]])) }));
