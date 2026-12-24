const fs = require('./persistent-fs');
const path = require('node:path');
const crypto = require('node:crypto');
const FILE = process.env.AGV_INCIDENT_FILE || path.resolve(__dirname, '../../data/history/incidents.json');
const JOURNAL = process.env.AGV_INCIDENT_TX_FILE || `${FILE}.transaction`;

function all() {
  if (!fs.existsSync(FILE)) return [];
  return JSON.parse(fs.readFileSync(FILE, 'utf8'));
}
function save(items) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
  fs.renameSync(tmp, FILE);
}
// Biên bản hiện trường: mọi mục đều không bắt buộc, mỗi mục tối đa 2.000 ký tự; gửi một lần, không sửa.
const SCENE_FIELDS = ['description', 'agv_condition', 'cargo_condition', 'affected', 'immediate_action'];
function sceneReport(body = {}, actor) {
  const report = {};
  for (const field of SCENE_FIELDS) {
    const value = String(body[field] ?? '').trim();
    if (value.length > 2000) throw Object.assign(new Error('Mỗi mục biên bản tối đa 2.000 ký tự.'), { status: 400 });
    report[field] = value;
  }
  return { ...report, submitted_by: actor, submitted_at: new Date().toISOString() };
}
// linkAlerts(incidentId) gắn các cảnh báo đã xảy ra của AGV với sự cố và trả về bản chụp để lưu trong biên bản.
function report({ reporter, description, runId, historyRunId = null, sample, sessionId = null,
  scope = 'operations', linkAlerts = null, automatic = false, cargoDrop = null, scene = null, cargoAssessment = null,
  evidence = null, cargoHandling = null }) {
  const items = all();
  if (items.some(item => item.run_id === runId && item.session_id === sessionId && !['rejected', 'closed'].includes(item.status)))
    throw Object.assign(new Error('Sự cố này đã được báo cáo.'), { status: 409 });
  const simulationFaults = { BATTERY_DEPLETED: 'AGV hết pin giữa đường', CARGO_DROPPED: 'AGV rớt hàng giữa đường' };
  const faultCode = scope === 'simulation' && simulationFaults[sample.fault_code] ? sample.fault_code : 'SHELF_COLLISION';
  const incident = { id: `INC-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    run_id: runId, history_run_id: historyRunId, session_id: sessionId, scope, fault_code: faultCode,
    fault_name: simulationFaults[faultCode] || 'AGV va vào kệ',
    agv_id: sample.agv_id, task_id: sample.task_id, x_m: sample.x_m, y_m: sample.y_m,
    edge_id: sample.current_edge_id, battery_soc_pct: sample.battery_soc_pct ?? null, occurred_at: sample.timestamp,
    reported_at: new Date().toISOString(), reporter, description, status: 'pending_confirmation',
    confirmed_at: null, confirmed_by: null,
    zone: { edge_ids: sample.current_edge_id ? [sample.current_edge_id] : [], confirmed_at: null, confirmed_by: null },
    supplements: [], photos: [], notifications: [], scene_report: scene,
    cargo: { state: sample.load_state === 'loaded' ? 'on_faulted_agv' : 'at_pickup',
      picked_up: sample.load_state === 'loaded', weight_kg: sample.payload_kg || 0,
      location: sample.load_state === 'loaded' ? `AGV ${sample.agv_id} tại ${sample.current_edge_id}` : 'Điểm lấy hàng' },
    task: { task_id: sample.task_id, state: 'Đang thực hiện', disposition: null,
      reassignment_allowed: false, replacement_task_id: null } };
  if (faultCode === 'CARGO_DROPPED') {
    if (!cargoDrop) throw Object.assign(new Error('Chưa có dữ liệu xác nhận rớt hàng.'), { status: 409 });
    incident.cargo_drop_confirmation = cargoDrop;
    incident.task.destination_node_id = sample.destination_node_id || 'D2-01';
    incident.cargo = { state: 'on_floor', picked_up: true, weight_kg: cargoDrop.weight_kg,
      location: `Mặt đường ${cargoDrop.edge_id}`, x_m: cargoDrop.x_m, y_m: cargoDrop.y_m };
    if (!automatic) incident.task.state = 'Dừng do rớt hàng · chờ nhân viên kho xếp lại hàng';
    // Nhánh forklift: người báo xác nhận sự cố ngay khi gửi; xe lỗi được kéo về sửa, xe nâng đưa hàng về dock.
    if (cargoHandling === 'forklift') {
      const at = incident.reported_at;
      Object.assign(incident, { cargo_handling: 'forklift', cargo_assessment: cargoAssessment || 'intact',
        status: 'confirmed', confirmed_at: at, confirmed_by: reporter,
        history: [{ action: 'confirm', from: 'pending_confirmation', to: 'confirmed', at, actor: reporter,
          note: 'Xác nhận sự cố: phong tỏa đường, kéo AGV về trạm sửa, gọi forklift chở hàng về dock.' }] });
      Object.assign(incident.zone, { confirmed_at: at, confirmed_by: reporter });
      Object.assign(incident.task, { state: 'Dừng do rớt hàng · chờ forklift đưa hàng về dock', disposition: 'forklift_recovery' });
    }
  }
  // Va kệ: người báo cáo ghi hàng còn nguyên hay đã hư; quyết định nhiệm vụ được ghép lại ngay hay tạm giữ.
  if (cargoAssessment && faultCode === 'SHELF_COLLISION') incident.cargo_assessment = cargoAssessment;
  // Dữ liệu hiện trường do hệ thống đo (vị trí, giờ, tải, diễn biến pin) lưu cùng biên bản, người dùng không sửa được.
  if (evidence) incident.evidence = evidence;
  const alerts = linkAlerts ? linkAlerts(incident.id) : [];
  incident.alert_ids = alerts.map(item => item.id);
  incident.alerts = alerts;
  if (automatic) {
    const at = new Date().toISOString();
    incident.status = 'confirmed';
    incident.confirmed_at = at;
    incident.confirmed_by = 'system';
    incident.reported_by_system = true;
    incident.task.state = incident.cargo.picked_up ? 'Dừng do sự cố · chờ thu hồi hàng' : 'Chờ phân lại';
    incident.task.disposition = incident.cargo.picked_up ? 'cargo_recovery_required' : 'reassignment_ready';
    incident.task.reassignment_allowed = !incident.cargo.picked_up;
    incident.history = [{ action: 'auto_confirm', at, actor: 'system', note: description }];
  }
  items.push(incident); save(items); return incident;
}
module.exports = { all, save, report, sceneReport, SCENE_FIELDS, JOURNAL };
