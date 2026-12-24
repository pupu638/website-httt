const fs = require('node:fs');
const path = require('node:path');
const fields = require('./telemetry-fields');
const { eastRackContact } = require('./alert-geometry');

const DIR = process.env.AGV_SIM_DIR ? path.resolve(process.env.AGV_SIM_DIR)
  : path.resolve(__dirname, '..', '..', 'data', 'agv', 'simulation');

function readJsonl(filename, DIR) {
  return fs.readFileSync(path.join(DIR, filename), 'utf8')
    .split(/\r?\n/).filter(Boolean).map((line, index) => {
      try { return JSON.parse(line); }
      catch { throw new Error(`${filename}: dòng ${index + 1} không phải JSON hợp lệ.`); }
    });
}

// Kịch bản dựng sẵn vẫn phát được trên bản đồ mới nếu các điểm và đoạn đường nó dùng không đổi.
function sameGeometry(map, { telemetry, route_steps }) {
  const nodes = new Map((map.nodes || []).map(node => [node.id, node]));
  const edges = new Map((map.edges || []).filter(edge => edge.enabled !== false).map(edge => [edge.id, edge]));
  return telemetry.every(row => {
    if (row.current_edge_id) return edges.has(row.current_edge_id);
    const node = row.current_node_id ? nodes.get(row.current_node_id) : null;
    return !row.current_node_id || Boolean(node && Math.hypot(node.x_m - row.x_m, node.y_m - row.y_m) < 0.05);
  }) && route_steps.every(step => {
    const edge = edges.get(step.edge_id);
    return edge && Math.abs(Number(edge.length_m) - Number(step.length_m)) < 0.05 &&
      ((edge.from === step.from_node_id && edge.to === step.to_node_id) ||
        (edge.direction === 'bidirectional' && edge.to === step.from_node_id && edge.from === step.to_node_id));
  });
}

// acceptSameGeometry: nhận bản đồ khác phiên bản khi hình học mà kịch bản dùng vẫn nguyên.
function loadDataset(map, agvs, dir = DIR, { acceptSameGeometry = false } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  if (manifest.map_id !== map.map_id || (!acceptSameGeometry && manifest.map_version !== map.version)) {
    throw new Error(`Dataset dùng ${manifest.map_id} v${manifest.map_version}, nhưng map hiện tại là ${map.map_id} v${map.version}. Hãy tạo lại dataset.`);
  }
  const telemetry = readJsonl('telemetry.jsonl', dir);
  const route_steps = readJsonl('route_steps.jsonl', dir);
  const events = readJsonl('events.jsonl', dir);
  if (manifest.map_version !== map.version) {
    if (!sameGeometry(map, { telemetry, route_steps }))
      throw new Error('Bản đồ đã đổi điểm hoặc đoạn đường mà kịch bản mẫu dùng. Hãy tạo lại dữ liệu kịch bản.');
    manifest.map_version = map.version;
    for (const row of telemetry) row.map_version = map.version;
    for (const step of route_steps) step.map_version = map.version;
  }
  // Xe đang tạm ngưng vẫn có trong D2; kịch bản mẫu và đồng hồ chung không được hỏng vì trạng thái bật/tắt.
  const ids = new Set(agvs.map(agv => agv.agv_id));
  const nodeIds = new Set((map.nodes || []).map(node => node.id));
  const edgeIds = new Set((map.edges || []).filter(edge => edge.enabled !== false).map(edge => edge.id));
  if (telemetry.length !== manifest.telemetry_rows || route_steps.length !== manifest.route_step_rows || events.length !== manifest.event_rows) {
    throw new Error('Số dòng dataset không khớp manifest. Hãy tạo lại dataset.');
  }
  const byAgv = new Map();
  // Kích thước xe trong D2 có thể đã thay đổi sau khi xuất dữ liệu mẫu.
  const contacts = new Map();
  for (const row of telemetry) {
    const missing = fields.missingColumns(row);
    if (missing.length) throw new Error(`Telemetry thiếu cột ${missing.slice(0, 4).join(', ')}. Hãy tạo lại dataset.`);
    if (!fields.OPERATING_STATES.includes(row.operating_state)) throw new Error(`${row.agv_id}: operating_state không hợp lệ.`);
    if (!ids.has(row.agv_id)) throw new Error(`AGV ${row.agv_id} không có trong D2.`);
    if (row.run_id !== manifest.run_id || row.map_id !== map.map_id || row.map_version !== map.version) throw new Error('Telemetry không khớp kịch bản/map.');
    if (!Number.isFinite(row.x_m) || !Number.isFinite(row.y_m) || !Number.isFinite(row.battery_soc_pct)) throw new Error('Telemetry thiếu tọa độ hoặc pin.');
    if (row.current_node_id && !nodeIds.has(row.current_node_id)) throw new Error(`Node ${row.current_node_id} không tồn tại.`);
    if (row.current_edge_id && !edgeIds.has(row.current_edge_id)) throw new Error(`Edge ${row.current_edge_id} không tồn tại.`);
    if (row.fault_code === 'SHELF_COLLISION' && manifest.collision_rack_id) {
      if (!contacts.has(row.agv_id)) {
        const rack = (map.racks || []).find(item => item.id === manifest.collision_rack_id);
        if (!rack) throw new Error(`Bản đồ không còn kệ ${manifest.collision_rack_id} mà kịch bản mẫu dùng.`);
        contacts.set(row.agv_id, eastRackContact(row, agvs.find(item => item.agv_id === row.agv_id), rack));
      }
      Object.assign(row, contacts.get(row.agv_id));
    }
    const rows = byAgv.get(row.agv_id) || [];
    if (row.elapsed_s !== rows.length * manifest.sample_interval_s) throw new Error(`${row.agv_id}: các mẫu không cách đều ${manifest.sample_interval_s} giây.`);
    rows.push(row); byAgv.set(row.agv_id, rows);
  }
  const expectedPerAgv = manifest.duration_s / manifest.sample_interval_s + 1;
  if (byAgv.size !== manifest.agv_count || [...byAgv.values()].some(rows => rows.length !== expectedPerAgv)) {
    throw new Error('Dataset thiếu mẫu của một hoặc nhiều AGV.');
  }
  for (const step of route_steps) {
    if (!ids.has(step.agv_id) || !edgeIds.has(step.edge_id) || !nodeIds.has(step.from_node_id) || !nodeIds.has(step.to_node_id)) {
      throw new Error(`Lộ trình ${step.route_id} có tham chiếu D2/D3 không hợp lệ.`);
    }
  }
  return { manifest, telemetry, route_steps, events };
}

// Dữ liệu nền của hệ thống đang vận hành: đúng các xe đang bật trên đúng bản đồ hiện tại.
// Dataset trên đĩa chỉ là mẫu ban đầu: bản đồ đổi phiên bản, xe thêm mới hoặc tạm ngưng thì dựng lại từ mẫu,
// xe nào chưa có dữ liệu thì đậu ở trạm của mình.
function loadFleetDataset(map, agvs, dir = DIR) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const sameMap = manifest.map_id === map.map_id && manifest.map_version === map.version;
  const known = new Set(agvs.map(agv => agv.agv_id));
  const rows = readJsonl('telemetry.jsonl', dir);
  // Dữ liệu đúng bản đồ thì vẫn qua đủ các bước kiểm tra dataset.
  const base = sameMap && rows.every(row => known.has(row.agv_id)) ? loadDataset(map, agvs, dir)
    : { telemetry: rows, route_steps: [], events: [] };
  const nodes = new Map((map.nodes || []).map(node => [node.id, node]));
  const byAgv = new Map();
  for (const row of base.telemetry) {
    const list = byAgv.get(row.agv_id) || []; list.push(row); byAgv.set(row.agv_id, list);
  }
  const template = rows[0];
  const samples = manifest.duration_s / manifest.sample_interval_s + 1;
  const telemetry = [], ids = new Set();
  for (const agv of agvs.filter(item => item.enabled)) {
    const own = byAgv.get(agv.agv_id);
    if (base.telemetry !== rows && own) { telemetry.push(...own); ids.add(agv.agv_id); continue; }
    const station = (map.stations || []).find(item => item.id === agv.charging_station_id);
    const node = nodes.get(station?.node_id) || nodes.get(agv.initial_node_id);
    if (!node) continue; // chưa có chỗ đậu hợp lệ trên bản đồ: không phát vị trí bịa
    const soc = own ? Number(own[0].battery_soc_pct) : 100;
    for (let index = 0; index < samples; index++) {
      const elapsed = index * manifest.sample_interval_s;
      telemetry.push({ ...template, run_id: manifest.run_id, agv_id: agv.agv_id, seq: index + 1, elapsed_s: elapsed,
        timestamp: new Date(Date.parse(manifest.start_at) + elapsed * 1000).toISOString(), latency_ms: null, link_status: 'ok',
        map_id: map.map_id, map_version: map.version, x_m: node.x_m, y_m: node.y_m,
        heading_deg: Number(agv.initial_heading_deg) || 0, current_node_id: node.id, current_edge_id: null, edge_progress: null,
        next_node_id: null, speed_mps: 0, battery_soc_pct: soc,
        battery_energy_wh: Number((Number(agv.battery_capacity_wh) * soc / 100).toFixed(3)),
        operating_state: 'idle', fault_code: null, task_id: null, task_phase: null, load_state: 'empty', payload_kg: 0,
        route_id: null, destination_node_id: null, route_remaining_m: null, route_eta_s: null, estimated_free_in_s: 0 });
    }
    ids.add(agv.agv_id);
  }
  const route_steps = base.route_steps.filter(step => ids.has(step.agv_id));
  const events = base.events.filter(event => ids.has(event.agv_id));
  return { manifest: { ...manifest, map_id: map.map_id, map_version: map.version, agv_count: ids.size,
    telemetry_rows: telemetry.length, route_step_rows: route_steps.length, event_rows: events.length },
  telemetry, route_steps, events };
}

// Các xe có sẵn trong dữ liệu kịch bản mẫu.
let sampleIds = null;
function sampleAgvIds() {
  sampleIds ||= new Set(readJsonl('telemetry.jsonl', path.resolve(__dirname, '..', '..', 'data', 'agv', 'simulation-demo')).map(row => row.agv_id));
  return sampleIds;
}

module.exports = { sampleAgvIds, loadDataset, loadFleetDataset };
