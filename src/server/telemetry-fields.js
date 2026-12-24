// Lược đồ cột của telemetry AGV (D5) và các trường suy ra từ chuỗi mẫu + lộ trình.
// Dùng chung cho tools/build_agv_tracking_dataset.js (ghi file) và simulation-runtime
// (tính lại sau khi ghép phân công mới), nên hàm enrich() luôn idempotent.

const COLUMNS = [
  // định danh bản tin
  ['run_id', 'Mã phiên/kịch bản'],
  ['msg_id', 'Mã bản tin duy nhất của AGV (agv_id-seq)'],
  ['seq', 'Số thứ tự bản tin của AGV, tăng dần theo từng mẫu'],
  ['timestamp', 'Thời điểm AGV đo (ISO UTC)'],
  ['elapsed_s', 'Giây tính từ đầu kịch bản'],
  ['received_at', 'Thời điểm server nhận = timestamp + latency_ms (ISO UTC)'],
  ['latency_ms', 'Độ trễ truyền bản tin (ms)'],
  ['link_status', 'ok | lost — lost: AGV không gửi được bản tin, server không nhận'],
  ['source', 'simulation | simulation_dispatch'],
  ['agv_id', 'Mã AGV (D2)'],
  ['map_id', 'Mã bản đồ (D3)'],
  ['map_version', 'Phiên bản bản đồ (D3)'],
  // vị trí
  ['x_m', 'Tọa độ X trong hệ mét D3'],
  ['y_m', 'Tọa độ Y trong hệ mét D3'],
  ['heading_deg', 'Hướng (0 = đông, tăng theo chiều kim đồng hồ)'],
  ['position_accuracy_m', 'Sai số định vị (m), lấy từ D2'],
  ['current_node_id', 'Node đang đứng (null nếu giữa đường)'],
  ['current_edge_id', 'Cạnh đang đi (null nếu đang ở node)'],
  ['edge_progress', 'Tiến độ trên cạnh theo chiều from→to của D3 (0–1)'],
  ['next_node_id', 'Node kế tiếp trên lộ trình hiện tại'],
  // chuyển động
  ['speed_mps', 'Vận tốc (m/s)'],
  ['distance_traveled_m', 'Odometer: tổng quãng đường đã đi từ đầu phiên (m)'],
  // pin
  ['battery_soc_pct', 'Phần trăm pin (theo dung lượng danh định D2)'],
  ['battery_energy_wh', 'Năng lượng còn lại (Wh)'],
  ['battery_voltage_v', 'Điện áp pin (V)'],
  ['battery_current_a', 'Dòng pin (A): dương = xả, âm = sạc'],
  ['battery_temp_c', 'Nhiệt độ pin (°C)'],
  // trạng thái và nhiệm vụ
  ['operating_state', 'idle | working | charging | fault | maintenance | paused'],
  ['fault_code', 'Mã lỗi (null nếu không có)'],
  ['task_id', 'Nhiệm vụ đang giữ (null nếu không)'],
  ['task_phase', 'to_pickup | loading | to_dropoff | unloading | to_charger | null'],
  ['load_state', 'empty | loaded'],
  ['payload_kg', 'Tải đang ở trên xe (kg)'],
  ['estimated_free_in_s', 'Ước tính số giây nữa AGV rảnh (0 = đang rảnh, null = chưa dự kiến)'],
  // lộ trình
  ['route_id', 'Lộ trình đang đi (null nếu đứng yên)'],
  ['route_version', 'Số lộ trình AGV đã được cấp từ đầu phiên (tăng khi có lộ trình mới)'],
  ['destination_node_id', 'Node đích của lộ trình hiện tại'],
  ['route_remaining_m', 'Quãng đường còn lại của lộ trình hiện tại (m)'],
  ['route_eta_s', 'Thời gian còn lại ước tính để tới đích (giây)']
];
const COLUMN_NAMES = COLUMNS.map(([name]) => name);
const OPERATING_STATES = ['idle', 'working', 'charging', 'fault', 'maintenance', 'paused'];

const round = (value, digits = 3) => Number(Number(value).toFixed(digits));

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967296;
}
function latencyFor(agvId, seq) {
  const r = hash(`${agvId}:${seq}`);
  return Math.round(r > 0.97 ? 600 + r * 400 : 45 + r * 95);
}

function indexRoutes(routeSteps) {
  const routes = new Map();
  for (const step of routeSteps) {
    const list = routes.get(step.route_id) || [];
    list.push(step); routes.set(step.route_id, list);
  }
  for (const steps of routes.values()) {
    steps.sort((a, b) => a.step_order - b.step_order);
    let start = 0;
    for (const step of steps) { step.start_m = start; start += Number(step.length_m); }
    steps.total_m = start;
  }
  return routes;
}
function routeProgressM(row, steps) {
  if (row.current_edge_id) {
    const step = steps.find(item => item.edge_id === row.current_edge_id);
    if (!step) return null;
    const progress = Number(row.edge_progress);
    return step.start_m + step.length_m * (step.reverse ? 1 - progress : progress);
  }
  if (row.current_node_id) {
    const from = steps.find(item => item.from_node_id === row.current_node_id);
    if (from) return from.start_m;
    const last = steps.at(-1);
    if (last?.to_node_id === row.current_node_id) return steps.total_m;
  }
  return null;
}

// data: { manifest, telemetry, route_steps }. Sửa trực tiếp các dòng telemetry, trả về data.
function enrich(data, agvs) {
  const byAgv = new Map(agvs.map(agv => [agv.agv_id, agv]));
  const routes = indexRoutes(data.route_steps);
  const groups = new Map();
  for (const row of data.telemetry) {
    const list = groups.get(row.agv_id) || []; list.push(row); groups.set(row.agv_id, list);
  }
  for (const [agvId, rows] of groups) {
    const agv = byAgv.get(agvId);
    if (!agv) throw new Error(`Telemetry có AGV ${agvId} không nằm trong D2.`);
    const capacityW = Number(agv.max_discharge_power_w) || 4000;
    const nominalV = Number(agv.battery_nominal_voltage_v);
    let odometer = 0, temp = 28, version = 0, lastRoute = null, previous = null;
    for (const row of rows) {
      if (previous) odometer += Math.hypot(row.x_m - previous.x_m, row.y_m - previous.y_m);
      previous = row;
      row.distance_traveled_m = round(odometer);
      row.position_accuracy_m = Number(agv.position_accuracy_m);
      row.link_status = row.link_status === 'lost' ? 'lost' : 'ok';
      row.latency_ms = Number.isFinite(row.latency_ms) ? row.latency_ms : latencyFor(agvId, row.seq);
      row.msg_id = `${agvId}-${String(row.seq).padStart(5, '0')}`;
      row.received_at = new Date(Date.parse(row.timestamp) + row.latency_ms).toISOString();

      const soc = Number(row.battery_soc_pct);
      row.battery_voltage_v = round(nominalV * (0.88 + 0.12 * soc / 100), 2);
      let powerW;
      if (row.operating_state === 'charging') powerW = -Number(agv.max_charge_power_w) * Number(agv.charging_efficiency_pct) / 100;
      else {
        const ratio = Math.min(1, Number(row.payload_kg) / Number(agv.max_payload_kg));
        const whPerM = Number(agv.energy_consumption_empty_wh_per_m) + ratio *
          (Number(agv.energy_consumption_loaded_wh_per_m) - Number(agv.energy_consumption_empty_wh_per_m));
        powerW = Math.min(capacityW, Number(agv.idle_power_w) + Number(row.speed_mps) * whPerM * 3600);
      }
      row.battery_current_a = round(powerW / row.battery_voltage_v, 2);
      temp += (28 + 14 * Math.min(1, Math.abs(powerW) / capacityW) - temp) * 0.06;
      row.battery_temp_c = round(temp, 1);

      const route = row.route_id ? routes.get(row.route_id) : null;
      if (row.route_id && row.route_id !== lastRoute) version += 1;
      if (row.route_id) lastRoute = row.route_id;
      row.route_version = version;
      row.destination_node_id = route ? route.at(-1).to_node_id
        : (['loading', 'unloading'].includes(row.task_phase) ? row.current_node_id : null);
      row.next_node_id = null; row.route_remaining_m = null; row.route_eta_s = null;
      if (route) {
        const done = routeProgressM(row, route);
        if (done !== null) {
          if (row.current_edge_id) row.next_node_id = route.find(item => item.edge_id === row.current_edge_id).to_node_id;
          else row.next_node_id = route.find(item => item.start_m >= done - 1e-6 && item.from_node_id === row.current_node_id)?.to_node_id ?? null;
          row.route_remaining_m = round(Math.max(0, route.total_m - done));
          const speed = Number(row.speed_mps) > 0.05 ? Number(row.speed_mps)
            : Math.min(Number(agv.nominal_speed_mps), Number(agv.max_speed_mps)) * 0.9;
          row.route_eta_s = round(row.route_remaining_m / speed, 1);
        }
      }
    }
    let nextFree = null;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.operating_state === 'idle' && !row.task_id) nextFree = row.elapsed_s;
      row.estimated_free_in_s = nextFree === null ? null : nextFree - row.elapsed_s;
    }
  }
  return data;
}

function orderRow(row) {
  const ordered = {};
  for (const name of COLUMN_NAMES) ordered[name] = row[name] === undefined ? null : row[name];
  return ordered;
}
function missingColumns(row) { return COLUMN_NAMES.filter(name => !(name in row)); }

module.exports = { COLUMNS, COLUMN_NAMES, OPERATING_STATES, enrich, orderRow, missingColumns, latencyFor };
