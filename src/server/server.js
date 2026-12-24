const http = require('node:http');
const fs = require('./persistent-fs');
const path = require('node:path');
const crypto = require('node:crypto');
const XLSX = require('xlsx');
const warehouseStore = require('./warehouse-store');
const taskStore = require('./task-store');
const matchingService = require('./matching-service');
const { fingerprint: matchingPreviewFingerprint } = require('./matching-preview-version');
const simulationStore = require('./simulation-store');
const simulationRuntime = require('./simulation-runtime');
const agvRealtime = require('./agv-realtime');
const agvFeed = require('./agv-feed');
const { createAlertService } = require('./agv-alerts');
const alertSimulationTasks = require('./alert-simulation-tasks');
const telemetryFields = require('./telemetry-fields');
const dynamicSimulation = require('./dynamic-simulation');
const { createDispatcher } = require('./dispatch-service');
const activityLog = require('./activity-log');
const simulationHistory = require('./simulation-history');
const incidentStore = require('./incident-store');
const incidentLifecycle = require('./incident-lifecycle');
const incidentPhotos = require('./incident-photos');
const incidentReports = require('./incident-report');
const { createService: createDispatchFaultService } = require('./dispatch-fault');
const { createSandbox } = require('./scenario-sandbox');
const simPlanner = require('./sim-planner').createPlanner();
const { createMovementRecorder } = require('./movement-recorder');
const resetMail = require('./reset-mail');
const { bootstrapAdmin } = require('./bootstrap-admin');
const persistence = require('./cloud-persistence');
if (process.env.NODE_ENV === 'production' && !persistence.enabled) throw new Error('Production phải khởi động bằng npm start với cấu hình Supabase.');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'src', 'client');
const DATA_DIR = path.join(PROJECT_ROOT, 'data', 'accounts');
const DB_FILE = process.env.AGV_ACCOUNTS_FILE || path.join(DATA_DIR, 'accounts.json');
const AGV_DATA_DIR = path.join(PROJECT_ROOT, 'data', 'agv');
const AGV_FILE = process.env.AGV_FILE || path.join(AGV_DATA_DIR, 'agvs.xlsx');
const PORT = Number(process.env.PORT || 4173);
const sessions = new Map();
const sandboxes = new Map();
const LOGIN_LOCK_MS = 10 * 60 * 1000;
const LOGIN_WARNING_LIMIT = 3;
const LOGIN_FAILURE_LIMIT = 5;
const RESET_TOKEN_MS = 15 * 60 * 1000;
const RESET_REQUEST_GAP_MS = 60 * 1000;
const resetTokenHash = token => crypto.createHash('sha256').update(token).digest('hex');

const AGV_FIELDS = [
  'agv_id', 'model', 'manufacturer', 'drive_type', 'width_m', 'length_m', 'height_m',
  'empty_weight_kg', 'max_payload_kg', 'max_speed_mps', 'nominal_speed_mps',
  'max_acceleration_mps2', 'max_deceleration_mps2', 'min_turning_radius_m',
  'safe_distance_m', 'battery_chemistry', 'battery_nominal_voltage_v', 'battery_capacity_ah',
  'battery_capacity_wh', 'battery_usable_capacity_pct', 'max_charge_power_w',
  'max_discharge_power_w', 'charging_efficiency_pct', 'energy_consumption_empty_wh_per_m',
  'energy_consumption_loaded_wh_per_m', 'idle_power_w', 'localization_type',
  'position_accuracy_m', 'initial_map_id', 'initial_node_id', 'initial_x_m', 'initial_y_m',
  'initial_heading_deg', 'charging_station_id', 'communication_protocol', 'firmware_version', 'enabled', 'disable_after_task'
];
const AGV_NUMERIC_FIELDS = AGV_FIELDS.filter(field => ![
  'agv_id', 'model', 'manufacturer', 'drive_type', 'battery_chemistry', 'localization_type',
  'initial_map_id', 'initial_node_id', 'charging_station_id', 'communication_protocol',
  'firmware_version', 'enabled', 'disable_after_task'
].includes(field));
const AGV_REQUIRED_TEXT = [
  'agv_id', 'model', 'manufacturer', 'drive_type', 'battery_chemistry', 'localization_type',
  'initial_map_id', 'initial_node_id', 'charging_station_id', 'communication_protocol', 'firmware_version'
];
const AGV_POSITIVE_FIELDS = AGV_NUMERIC_FIELDS.filter(field => ![
  'min_turning_radius_m', 'initial_x_m', 'initial_y_m', 'initial_heading_deg'
].includes(field));

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}
const PASSWORD_MIN = 8;
const passwordError = password => password.length < PASSWORD_MIN ? `Mật khẩu phải có ít nhất ${PASSWORD_MIN} ký tự.` : null;
const validEmail = email => email.length <= 254 && /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email);
// Email là khóa để đặt lại mật khẩu nên không được trùng, kể cả với yêu cầu đang chờ duyệt.
function emailError(db, email, self = null) {
  if (!validEmail(email)) return { status: 400, error: 'Email không đúng định dạng (ví dụ: ten@congty.vn).' };
  const same = item => item !== self && String(item.email || '').toLowerCase() === email;
  if (db.accounts.some(same)) return { status: 409, error: 'Email này đã được tài khoản khác sử dụng.' };
  if (db.pending.some(same)) return { status: 409, error: 'Email này đã có yêu cầu chờ duyệt.' };
  return null;
}
// Đơn bị từ chối được giữ lại để báo lý do khi người đó đăng nhập; đăng ký lại thì đơn cũ được bỏ.
const REJECTED_KEEP = 200;
const REASON_MAX = 300;
const reasonText = value => String(value ?? '').trim();
function reasonError(reason, action) {
  if (!reason) return `Cần ghi lý do ${action}.`;
  return reason.length > REASON_MAX ? `Lý do ${action} tối đa ${REASON_MAX} ký tự.` : null;
}
function passwordMatches(password, account) {
  const candidate = crypto.scryptSync(password, account.salt, 64);
  const stored = Buffer.from(account.hash, 'hex');
  return stored.length === candidate.length && crypto.timingSafeEqual(stored, candidate);
}
function loadDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    const { fullName, username, password } = bootstrapAdmin();
    const adminPassword = hashPassword(password);
    saveDb({ accounts: [{ fullName, username, role: 'admin', ...adminPassword }], pending: [] });
  }
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}
function saveDb(db) { fs.mkdirSync(path.dirname(DB_FILE), { recursive: true }); fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8'); }
async function send(res, status, data) {
  try { await persistence.flush(); }
  catch (error) { console.error('Supabase:', error.message); return persistence.unavailable(res); }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
function readBody(req, limit = 1_000_000) { return new Promise((resolve, reject) => {
  const parts = []; let size = 0, oversized = false;
  req.on('data', chunk => { size += chunk.length; if (size > limit) oversized = true; else if (!oversized) parts.push(chunk); });
  req.on('end', () => { if (oversized) return reject(Object.assign(new Error('Dữ liệu gửi lên quá lớn.'), { status: 413 }));
    try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { reject(Object.assign(new Error('JSON không hợp lệ.'), { status: 400 })); } });
  req.on('error', reject);
}); }
function sessionToken(req) { return req.headers.authorization?.replace(/^Bearer\s+/i, '') || ''; }
function currentUser(req) {
  const token = sessionToken(req), session = token && sessions.get(token);
  if (!session) return null;
  const account = loadDb().accounts.find(a => a.username === session.username && a.active !== false);
  if (!account) { sessions.delete(token); return null; }
  return { username: account.username, role: account.role };
}
function safeMember(member) { return { fullName: member.fullName, username: member.username, phone: member.phone,
  email: member.email, role: member.role, active: member.active !== false, createdAt: member.createdAt }; }
function revokeSessions(username) { for (const [token, session] of sessions) if (session.username === username) sessions.delete(token); }

function normalizeKey(value) {
  return String(value || '').trim().toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}
function booleanValue(value) {
  if (typeof value === 'boolean') return value;
  const normalized = String(value ?? '').trim().toLowerCase();
  if (['true', '1', 'yes', 'y', 'co', 'có', 'enabled', 'active'].includes(normalized)) return true;
  if (['false', '0', 'no', 'n', 'khong', 'không', 'disabled', 'inactive'].includes(normalized)) return false;
  return null;
}
function numberValue(value) {
  if (typeof value === 'number') return value;
  const parsed = Number(String(value ?? '').trim().replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}
function normalizeAgv(source) {
  const normalizedSource = Object.fromEntries(Object.entries(source || {}).map(([key, value]) => [normalizeKey(key), value]));
  const agv = {};
  for (const field of AGV_FIELDS) {
    if (field === 'enabled') agv[field] = booleanValue(normalizedSource[field]);
    else if (field === 'disable_after_task') agv[field] = booleanValue(normalizedSource[field]) === true;
    else if (AGV_NUMERIC_FIELDS.includes(field)) agv[field] = numberValue(normalizedSource[field]);
    else agv[field] = String(normalizedSource[field] ?? '').trim();
  }
  if (agv.battery_capacity_wh === null && agv.battery_nominal_voltage_v !== null && agv.battery_capacity_ah !== null) {
    agv.battery_capacity_wh = Number((agv.battery_nominal_voltage_v * agv.battery_capacity_ah).toFixed(2));
  }
  return agv;
}
function validateAgv(source, rowNumber) {
  const agv = normalizeAgv(source), errors = [];
  const prefix = rowNumber ? `Dòng ${rowNumber}: ` : '';
  for (const field of AGV_REQUIRED_TEXT) if (!agv[field]) errors.push(`${prefix}${field} là bắt buộc.`);
  for (const field of AGV_NUMERIC_FIELDS) if (agv[field] === null) errors.push(`${prefix}${field} phải là số.`);
  for (const field of AGV_POSITIVE_FIELDS) if (agv[field] !== null && agv[field] <= 0) errors.push(`${prefix}${field} phải lớn hơn 0.`);
  if (agv.min_turning_radius_m !== null && agv.min_turning_radius_m < 0) errors.push(`${prefix}min_turning_radius_m không được âm.`);
  if (agv.battery_usable_capacity_pct !== null && (agv.battery_usable_capacity_pct <= 0 || agv.battery_usable_capacity_pct > 100)) errors.push(`${prefix}battery_usable_capacity_pct phải trong khoảng (0, 100].`);
  if (agv.charging_efficiency_pct !== null && (agv.charging_efficiency_pct <= 0 || agv.charging_efficiency_pct > 100)) errors.push(`${prefix}charging_efficiency_pct phải trong khoảng (0, 100].`);
  if (agv.initial_heading_deg !== null && (agv.initial_heading_deg < 0 || agv.initial_heading_deg >= 360)) errors.push(`${prefix}initial_heading_deg phải từ 0 đến dưới 360.`);
  if (agv.enabled === null) errors.push(`${prefix}enabled phải là true hoặc false.`);
  if (agv.agv_id && !/^[A-Za-z0-9_-]+$/.test(agv.agv_id)) errors.push(`${prefix}agv_id chỉ được chứa chữ, số, dấu gạch ngang và gạch dưới.`);
  if (agv.battery_capacity_wh && agv.battery_nominal_voltage_v && agv.battery_capacity_ah) {
    const expectedWh = agv.battery_nominal_voltage_v * agv.battery_capacity_ah;
    if (Math.abs(agv.battery_capacity_wh - expectedWh) / expectedWh > 0.1) errors.push(`${prefix}battery_capacity_wh lệch quá 10% so với voltage × Ah.`);
  }
  return { agv, errors };
}
function agvImportIssue(message, rows) {
  const match = String(message).match(/^Dòng (\d+): ([a-z][a-z0-9_]*)\b/i);
  const row = match ? Number(match[1]) : null, column = match ? match[2] : null;
  const source = rows.find(item => item.__row_number === row) || (row ? rows[row - 2] : null);
  const raw = source?.[column];
  return { row, column, value: raw == null || String(raw).trim() === '' ? '(trống)' : String(raw).slice(0, 120), message };
}
let agvCache = { mtimeMs: -1, agvs: [] };
function loadAgvs() {
  fs.mkdirSync(AGV_DATA_DIR, { recursive: true });
  if (!fs.existsSync(AGV_FILE)) return [];
  const mtimeMs = fs.statSync(AGV_FILE).mtimeMs;
  if (agvCache.mtimeMs !== mtimeMs) {
    const workbook = XLSX.readFile(AGV_FILE, { cellDates: false });
    const sheet = workbook.Sheets.AGVS || workbook.Sheets.AGVs || workbook.Sheets[workbook.SheetNames[0]];
    agvCache = { mtimeMs, agvs: sheet ? XLSX.utils.sheet_to_json(sheet, { defval: '', raw: true }).map(normalizeAgv) : [] };
  }
  return agvCache.agvs.map(agv => ({ ...agv }));
}
// Xe đã xóa được chuyển sang sheet riêng trong cùng file: khỏi đội xe nhưng còn cấu hình để tra cứu.
const DELETED_SHEET = 'DeletedAGVs';
function loadDeletedAgvs() {
  if (!fs.existsSync(AGV_FILE)) return [];
  const sheet = XLSX.readFile(AGV_FILE, { cellDates: false }).Sheets[DELETED_SHEET];
  return sheet ? XLSX.utils.sheet_to_json(sheet, { defval: '', raw: true })
    .map(row => ({ ...normalizeAgv(row), deleted_at: row.deleted_at, deleted_by: row.deleted_by })) : [];
}
// Kịch bản mẫu của trang Mô phỏng dựng sẵn cho các xe mẫu, nên xe mẫu đã xóa vẫn chạy ở đó (không ảnh hưởng đội xe thật).
function sandboxAgvs() {
  const agvs = loadAgvs(), present = new Set(agvs.map(agv => agv.agv_id));
  const missing = [...simulationStore.sampleAgvIds()].filter(id => !present.has(id));
  if (!missing.length) return agvs;
  const deleted = loadDeletedAgvs().filter(agv => missing.includes(agv.agv_id))
    .map(({ deleted_at, deleted_by, ...agv }) => ({ ...agv, enabled: true, disable_after_task: false }));
  return [...agvs, ...deleted].sort((a, b) => a.agv_id.localeCompare(b.agv_id));
}
// Kênh dữ liệu thời gian thực: bộ giả lập đẩy bản tin vào hub D5; 3.0 và giao diện chỉ đọc hub.
const realtimeHub = agvRealtime.hub;
const realtimeFeeder = agvFeed.createFeeder({ hub: realtimeHub, runtime: simulationRuntime,
  loadMap: () => warehouseStore.loadCurrentMap(), loadAgvs: () => loadAgvs() });
// Nhật ký hoạt động (trang Lịch sử): đăng nhập/tài khoản, nhiệm vụ, di chuyển AGV, ghép cặp.
const activity = activityLog.log;
const audit = entry => activity.record(entry);
// Lịch sử mô phỏng nằm ở kho riêng (simulation-history.jsonl), không lẫn với lịch sử thực tế.
const simHistory = simulationHistory.log;
const ALERT_ACTIONS = { opened: 'Cảnh báo mới', acknowledged: 'Đã được xem', cleared: 'Hết cảnh báo', linked: 'Gắn với sự cố' };
// Cảnh báo thật (kênh D5): mở / được xác nhận đã xem / tự hết / gắn sự cố đều được ghi vào lịch sử thực tế.
const alertService = createAlertService({ onEvent(type, alert) {
  audit({ category: 'alert', action: type, actor: type === 'acknowledged' ? alert.acknowledged_by : null,
    agv_id: alert.agv_ids?.[0] || null, task_id: alert.task_id || null,
    summary: `${ALERT_ACTIONS[type] || type}: ${alert.title}`,
    details: { ...alert.details, alert_id: alert.id, type: alert.type, severity: alert.severity, title: alert.title,
      agv_ids: alert.agv_ids, rack_id: alert.rack_id || null, incident_id: alert.incident_id || null,
      clear_reason: alert.clear_reason || null, acknowledged_by: alert.acknowledged_by || null } });
} });
function evaluateAlerts(snapshot = realtimeHub.snapshot()) {
  const map = warehouseStore.loadCurrentMap(), agvs = loadAgvs();
  const simulated = snapshot.feed?.source === 'simulation'
    ? alertSimulationTasks.fromDataset(simulationRuntime.playbackData(map, agvs)) : [];
  return alertService.evaluate({ snapshot, map, agvs,
    tasks: [...simulated, ...taskStore.loadTasks()] });
}
const movementRecorder = createMovementRecorder({ hub: realtimeHub, log: activity });
const dispatcher = createDispatcher({ taskStore, warehouseStore, simulationRuntime, matchingService, dynamic: dynamicSimulation,
  hub: realtimeHub, feeder: realtimeFeeder, loadAgvs: () => loadAgvs(), audit, flaggedAgvs: () => realFlaggedAgvs() });
const dispatchFault = createDispatchFaultService({ warehouseStore, simulationRuntime, loadAgvs: () => loadAgvs(), audit, alertService });
function restoreSandbox({ id, owner, scenario, runId, incident }) {
  const sandbox = createSandbox({ map: warehouseStore.loadCurrentMap(), agvs: sandboxAgvs(), owner, id, history: simHistory });
  sandbox.restore({ status: incident?.status, zoneConfirmed: Boolean(incident?.zone?.confirmed_at),
    incident_id: incident?.id, agv_id: incident?.agv_id, alerts: incident?.alerts, history_run_id: runId, scenario,
    battery_service: incident?.battery_service, cargoStatus: { recovered: Boolean(incident?.cargo?.floor_cleared_at),
      clearance: incident?.agv_clearance, ...shelfStatus(incident) } });
  return sandbox;
}
// Ghép việc thật không nhận cờ pin từ hồ sơ mô phỏng (diễn tập không được làm mất xe của hệ thống đang chạy).
const realFlaggedAgvs = () => incidentLifecycle.flaggedAgvs(incidentStore.all().filter(item => item.scope !== 'simulation'));
function sandboxFor(req, user) {
  const session = sessions.get(sessionToken(req));
  if (!session.sandbox_id || !sandboxes.has(session.sandbox_id)) {
    const checkpoint = simHistory.latestCheckpoint({ owner: user.username });
    const resumeCargo = checkpoint?.details.scenario === 'cargo_dropped' && !sandboxes.has(checkpoint.session_id);
    const runId = checkpoint?.details.history_run_id;
    const incident = resumeCargo && incidentStore.all().find(item => item.session_id === checkpoint.session_id &&
      item.history_run_id === runId && item.fault_code === 'CARGO_DROPPED');
    const sandbox = resumeCargo ? restoreSandbox({ id: checkpoint.session_id, owner: user.username,
      scenario: 'cargo_dropped', runId, incident })
      : createSandbox({ map: warehouseStore.loadCurrentMap(), agvs: sandboxAgvs(), owner: user.username, history: simHistory });
    sandboxes.set(sandbox.id, sandbox); session.sandbox_id = sandbox.id;
  }
  return sandboxes.get(session.sandbox_id);
}
incidentLifecycle.recover();
simulationRuntime.restoreClock({ completedDispatchIds: taskStore.loadTasks()
  .filter(task => task.status === 'Hoàn thành').map(task => task.dispatch_id) });
const latestFault = incidentStore.all().filter(item => item.fault_code === 'SHELF_COLLISION' &&
  item.scope !== 'simulation' && ['pending_confirmation', 'confirmed', 'inspected', 'repairing', 'repaired', 'closed'].includes(item.status)).at(-1);
if (latestFault) simulationRuntime.setIncidentStage(latestFault.status, warehouseStore.loadCurrentMap(), loadAgvs());
const actorOf = user => ({ actor: user?.username ?? null, actor_role: user?.role ?? null });
// Ghi một bước xử lý sự cố của phiên mô phỏng vào lịch sử mô phỏng (không vào lịch sử thực tế).
function simAudit(entry, incident) {
  // Hồ sơ rớt hàng do hệ thống tự lập (cách cũ) ghi theo từng bước; hồ sơ do nhân viên gửi biên bản ghi như các sự cố khác.
  if (incident.fault_code === 'CARGO_DROPPED' && incident.reported_by_system) return simHistory.recordCargoIncident(incident, entry);
  simHistory.record({ category: 'incident', session_id: incident.session_id, owner: incident.reporter,
    agv_id: incident.agv_id, task_id: incident.task_id, ...entry,
    details: { incident_id: incident.id, history_run_id: incident.history_run_id || null, ...entry.details } });
}
// Thông tin phiên mô phỏng cần từ hồ sơ. Hết pin: đã mang pin ra chưa và đã ghi lắp pin mấy lần.
// Va kệ: hàng nguyên/hư, đã mở đường, đã có hàng thay.
function shelfStatus(incident) {
  if (incident?.fault_code === 'BATTERY_DEPLETED') return { dispatched: Boolean(incident.battery_dispatched_at),
    service_count: (incident.failed_services?.length || 0) + (incident.battery_service ? 1 : 0) };
  if (incident?.cargo_handling === 'forklift') return { handling: 'forklift', assessment: incident.cargo_assessment };
  if (incident?.fault_code !== 'SHELF_COLLISION') return {};
  return { assessment: incident.cargo_assessment, reopened: Boolean(incident.zone?.reopened_at),
    replacement_s: incident.cargo?.replacement_s ?? null };
}
function applySandboxIncident(sandbox, incident) {
  const cargo = incident.fault_code === 'CARGO_DROPPED';
  if (!sandbox || (cargo && sandbox.historyRunId !== incident.history_run_id)) return;
  return sandbox.setStage(incident.status, Boolean(incident.zone?.confirmed_at), incident.battery_service,
    cargo ? { recovered: Boolean(incident.cargo?.floor_cleared_at), clearance: incident.agv_clearance, ...shelfStatus(incident) }
      : shelfStatus(incident));
}
function syncSandbox(sandbox, { background = false } = {}) {
  const state = sandbox.current({ touch: !background });
  // Va kệ: khi xe lỗi đã được đưa về trạm thì hàng cũng rời xe (về điểm lấy, hoặc khu tạm giữ nếu hư).
  if (state.shelf_recovery) {
    const held = incidentStore.all().find(item => item.scope === 'simulation' && item.session_id === sandbox.id &&
      item.history_run_id === state.history_run_id && item.fault_code === 'SHELF_COLLISION' &&
      item.status !== 'rejected' && item.cargo_assessment && item.cargo?.state === 'on_faulted_agv');
    if (held) {
      const updated = incidentLifecycle.returnShelfCargo(held.id, { from: state.shelf_recovery.from });
      const step = updated.history.at(-1);
      simAudit({ action: step.action, actor: 'system', actor_role: 'simulation', summary: `${updated.id}: ${step.note}`,
        details: { ...step, sample_elapsed_s: state.shelf_recovery.returned_s } }, updated);
    }
  }
  // Hết pin: sau khi xe chạy tiếp, ghi vào hồ sơ giờ chạy lại và giờ giao xong chuyến đang dở.
  const swap = state.battery_swap;
  if (swap?.released_s != null) {
    const filed = incidentStore.all().find(item => item.scope === 'simulation' && item.session_id === sandbox.id &&
      item.history_run_id === state.history_run_id && item.fault_code === 'BATTERY_DEPLETED' && item.status === 'closed');
    const outcome = { resumed_s: swap.released_s, completed_s: swap.completed_s };
    // Đã ghi giờ giao xong thì giữ nguyên (phiên khôi phục có thể đang ở giây sớm hơn).
    if (filed && filed.outcome?.completed_s == null && JSON.stringify(filed.outcome) !== JSON.stringify(outcome))
      incidentLifecycle.saveBatteryOutcome(filed.id, outcome);
  }
  // Rớt hàng, nhánh forklift: ghi vào hồ sơ từng mốc xe về trạm, hàng về dock, mở đường.
  if (state.cargo_forklift) {
    const open = incidentStore.all().find(item => item.scope === 'simulation' && item.session_id === sandbox.id &&
      item.history_run_id === state.history_run_id && item.cargo_handling === 'forklift' &&
      !['closed', 'rejected'].includes(item.status));
    if (open) {
      const { incident, steps } = incidentLifecycle.advanceForklift(open.id, state.cargo_forklift);
      for (const step of steps) simAudit({ action: step.action, actor: 'system', actor_role: 'simulation',
        summary: `${incident.id}: ${step.note}`, details: { ...step } }, incident);
      if (steps.length) return applySandboxIncident(sandbox, incident) || state;
    }
    return state;
  }
  // Rớt hàng giống va kệ / hết pin: nhân viên gửi biên bản thì mới lập hồ sơ (POST /api/incidents).
  // Khi nhân viên kho đã xếp hàng lên lại AGV (mô phỏng) thì hồ sơ được ghi nhận và đóng lại.
  if (state.scenario !== 'cargo_dropped' || !state.cargo_reload || state.incident_stage === 'closed') return state;
  const incident = incidentStore.all().find(item => item.scope === 'simulation' && item.session_id === sandbox.id &&
    item.history_run_id === state.history_run_id && item.fault_code === 'CARGO_DROPPED' &&
    !['closed', 'rejected'].includes(item.status));
  if (!incident) return state;
  const resolved = incidentLifecycle.resolveCargoReloaded(incident.id, state.cargo_reload);
  for (const step of resolved.history.slice(-2)) simAudit({ action: step.action, actor: 'system', actor_role: 'simulation',
    summary: `${resolved.id}: ${step.note}`, details: { ...step, sample_elapsed_s: state.cargo_reload.reloaded_s } }, resolved);
  return applySandboxIncident(sandbox, resolved) || state;
}
// Trả lời tra cứu lịch sử cho cả hai kho (thực tế / mô phỏng) với cùng bộ lọc và định dạng.
function historyResponse(res, url, { store, categories, allowed, owner, extraFilters = () => ({}) }) {
  const param = name => url.searchParams.get(name) || undefined;
  const isDate = value => value === undefined || /^\d{4}-\d{2}-\d{2}$/.test(value);
  const category = param('category'), shift = param('shift'), status = param('status'), sessionId = param('session_id');
  if (category && !allowed.includes(category)) return send(res, 400, { error: 'Dạng lịch sử không hợp lệ hoặc bạn không có quyền xem.' });
  if (shift && !activityLog.SHIFTS[shift]) return send(res, 400, { error: 'Ca làm việc không hợp lệ.' });
  if (status && !['success', 'failure'].includes(status)) return send(res, 400, { error: 'Trạng thái không hợp lệ.' });
  if (!isDate(param('from')) || !isDate(param('to'))) return send(res, 400, { error: 'Ngày phải có dạng YYYY-MM-DD.' });
  if (param('from') && param('to') && param('from') > param('to')) return send(res, 400, { error: '"Từ ngày" không được sau "Đến ngày".' });
  if (sessionId && sessionId.length > 80) return send(res, 400, { error: 'Mã phiên không hợp lệ.' });
  const result = store.query({ category, shift, status, from: param('from'), to: param('to'), agv_id: param('agv_id'),
    q: param('q'), session_id: sessionId, history_run_id: param('history_run_id'), owner, page: url.searchParams.get('page'),
    pageSize: url.searchParams.get('page_size'), allowedCategories: allowed });
  let agvIds = [];
  try { agvIds = loadAgvs().map(agv => agv.agv_id); } catch { /* bộ lọc AGV vẫn dùng được nhờ danh sách từ nhật ký */ }
  return send(res, 200, { ...result, filters: {
    categories: allowed.map(name => ({ id: name, label: categories[name] })),
    shifts: Object.entries(activityLog.SHIFTS).map(([id, shiftInfo]) => ({ id, label: shiftInfo.label, from_hour: shiftInfo.from, to_hour: shiftInfo.to })),
    agvs: [...new Set([...(owner ? [] : agvIds), ...store.agvIds({ owner })])].sort(), ...extraFilters() } });
}
function saveAgvs(agvs, deleted = null) {
  agvCache = { mtimeMs: -1, agvs: [] };
  fs.mkdirSync(path.dirname(AGV_FILE), { recursive: true });
  const workbook = fs.existsSync(AGV_FILE) ? XLSX.readFile(AGV_FILE) : XLSX.utils.book_new();
  const sheet = XLSX.utils.json_to_sheet(agvs, { header: AGV_FIELDS });
  sheet['!autofilter'] = { ref: `A1:${XLSX.utils.encode_col(AGV_FIELDS.length - 1)}${agvs.length + 1}` };
  sheet['!cols'] = AGV_FIELDS.map(field => ({ wch: Math.max(12, Math.min(34, field.length + 3)) }));
  if (workbook.Sheets.AGVs) workbook.Sheets.AGVs = sheet;
  else XLSX.utils.book_append_sheet(workbook, sheet, 'AGVs');
  if (deleted) {
    const archive = XLSX.utils.json_to_sheet(deleted, { header: [...AGV_FIELDS, 'deleted_at', 'deleted_by'] });
    if (workbook.Sheets[DELETED_SHEET]) workbook.Sheets[DELETED_SHEET] = archive;
    else XLSX.utils.book_append_sheet(workbook, archive, DELETED_SHEET);
  }
  XLSX.writeFile(workbook, AGV_FILE, { compression: true });
  persistence.mark(AGV_FILE);
}
function findAgv(agvs, id) { return agvs.find(agv => agv.agv_id.toLowerCase() === String(id).toLowerCase()); }
function runningTaskAgvs() {
  // Cấu hình của xe đã nhận việc phải được giữ nguyên cả khi mô phỏng tạm dừng.
  const active = new Set(taskStore.loadTasks().filter(task => task.assigned_agv &&
    !['Hoàn thành', 'Đã hủy'].includes(task.status)).map(task => task.assigned_agv));
  for (const incident of incidentStore.all()) if (incident.scope === 'dispatch' && !incident.vehicle_cleared_at)
    active.add(incident.agv_id);
  return active;
}
// Lý do chưa xóa được xe; null là xóa được. Chỉ xóa xe đang rảnh, đã về chỗ đậu và không vướng sự cố.
function agvDeleteBlocker(agv, agvs) {
  if (agvs.length <= 1) return 'Đội xe phải còn ít nhất 1 AGV.';
  const id = agv.agv_id, tasks = taskStore.loadTasks().filter(task => !['Hoàn thành', 'Đã hủy'].includes(task.status));
  const own = tasks.find(task => task.assigned_agv === id);
  if (own) return `${id} đang thực hiện ${own.task_id}; hãy đợi xong hoặc hủy nhiệm vụ trước.`;
  const queued = tasks.find(task => task.queued_agv === id);
  if (queued) return `${id} đang giữ chỗ cho ${queued.task_id}; hãy hoãn hoặc hủy nhiệm vụ đó, hoặc đợi xe làm xong.`;
  if (runningTaskAgvs().has(id) || realFlaggedAgvs().includes(id) || incidentStore.all().some(item => item.agv_id === id &&
    item.scope !== 'simulation' && item.scope !== 'dispatch' && !['closed', 'rejected'].includes(item.status)))
    return `${id} còn sự cố chưa xử lý xong; hãy đóng sự cố và mở lại xe trước.`;
  if (!agv.enabled) return null;
  realtimeFeeder.sync();
  const state = realtimeHub.matchingStates().find(item => item.agv_id === id);
  return state && (state.current_edge_id || !['idle', 'charging', 'unknown'].includes(state.status)) ? `${id} đang trên đường về chỗ đậu; hãy đợi xe đậu xong.` : null;
}
function processPendingAgvDisables() {
  const active = runningTaskAgvs(), agvs = loadAgvs();
  const finished = agvs.filter(agv => agv.disable_after_task && !active.has(agv.agv_id));
  if (!finished.length) return;
  for (const agv of finished) { agv.enabled = false; agv.disable_after_task = false; }
  saveAgvs(agvs);
  for (const agv of finished) audit({ category: 'agv', action: 'disable', actor: 'system', agv_id: agv.agv_id,
    summary: `${agv.agv_id} tạm ngưng sau khi hoàn thành nhiệm vụ` });
}
function waitingTaskMapImpact(map) {
  const tasks = taskStore.loadTasks().filter(task => !task.assigned_agv && !['Hoàn thành', 'Đã hủy'].includes(task.status));
  const affected = tasks.flatMap(task => {
    const pickup = taskStore.location(map, task.start_point), dropoff = taskStore.location(map, task.destination);
    const reasons = [];
    if (!pickup) reasons.push(`Điểm lấy ${task.start_point} không còn hợp lệ`);
    if (!dropoff) reasons.push(`Điểm giao ${task.destination} không còn hợp lệ`);
    return reasons.length ? [{ task_id: task.task_id, reasons }] : [];
  });
  return { waiting_count: tasks.length, affected };
}
function rebindWaitingTasks(map) {
  const tasks = taskStore.loadTasks(); let updated = 0;
  for (const task of tasks) {
    if (task.assigned_agv || ['Hoàn thành', 'Đã hủy'].includes(task.status)) continue;
    const pickup = taskStore.location(map, task.start_point), dropoff = taskStore.location(map, task.destination);
    if (!pickup || !dropoff) throw Object.assign(new Error(`Nhiệm vụ ${task.task_id} không còn điểm lấy hoặc giao hợp lệ.`), { status: 409 });
    Object.assign(task, { start_point: pickup.point_id, start_node_id: pickup.node_id, start_x_m: pickup.x_m, start_y_m: pickup.y_m,
      destination: dropoff.point_id, destination_node_id: dropoff.node_id, destination_x_m: dropoff.x_m, destination_y_m: dropoff.y_m,
      map_id: map.map_id, map_version: map.version });
    updated++;
  }
  if (updated) taskStore.saveTasks(tasks);
  return updated;
}
function saveMapWithWaitingTasks(input, successStatus) {
  const validation = warehouseStore.validateMap(input);
  if (!validation.valid) return { status: 400, data: { error: 'Bản đồ chưa hợp lệ.', errors: validation.errors, warnings: validation.warnings } };
  return taskStore.withLock(() => {
    if (runningTaskAgvs().size) return { status: 409, data: { error: 'Không thể sửa bản đồ khi AGV đang thực hiện nhiệm vụ.' } };
    const impact = waitingTaskMapImpact(validation.map);
    if (impact.affected.length) return { status: 409, data: { error: 'Bản đồ mới làm nhiệm vụ đang chờ mất điểm lấy hoặc giao hợp lệ.', task_impact: impact } };
    const saved = warehouseStore.saveMap(validation.map);
    const updated = rebindWaitingTasks(saved.map);
    return { status: successStatus, data: { map: saved.map,
      validation: { valid: true, warnings: saved.warnings, stats: saved.stats }, updated_waiting_tasks: updated } };
  });
}

const server = http.createServer(persistence.wrapHandler(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET' && url.pathname === '/healthz') {
      const state = persistence.status();
      res.writeHead(state.ready ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(state));
    }
    if (req.method === 'POST' && url.pathname === '/api/register') {
      const form = await readBody(req);
      const fullName = String(form.fullName || '').trim(), username = String(form.username || '').trim(), phone = String(form.phone || '').trim(), email = String(form.email || '').trim().toLowerCase(), password = String(form.password || '');
      if (!fullName || !username || !phone || !email || !password) return send(res, 400, { error: 'Vui lòng điền đầy đủ thông tin.' });
      if (!validEmail(email)) return send(res, 400, { error: 'Email không đúng định dạng (ví dụ: ten@congty.vn).' });
      if (passwordError(password)) return send(res, 400, { error: passwordError(password) });
      const db = loadDb(), normalized = username.toLowerCase();
      if (db.accounts.some(a => a.username.toLowerCase() === normalized) || db.pending.some(a => a.username.toLowerCase() === normalized)) {
        audit({ category: 'auth', action: 'register', actor: username, status: 'failure', summary: `Đăng ký ${username} bị từ chối: tên tài khoản đã tồn tại hoặc đang chờ duyệt`, details: { email } });
        return send(res, 409, { error: 'Tên tài khoản đã được sử dụng hoặc đang chờ duyệt.' });
      }
      const taken = emailError(db, email);
      if (taken) {
        audit({ category: 'auth', action: 'register', actor: username, status: 'failure', summary: `Đăng ký ${username} bị từ chối: email đã được dùng hoặc đang chờ duyệt`, details: { email } });
        return send(res, taken.status, { error: taken.error });
      }
      db.rejected = (db.rejected || []).filter(item => item.username.toLowerCase() !== normalized && item.email !== email);
      db.pending.push({ fullName, username, phone, email, ...hashPassword(password), createdAt: new Date().toISOString() }); saveDb(db);
      audit({ category: 'auth', action: 'register', actor: username, summary: `${username} (${fullName}) gửi yêu cầu đăng ký, chờ duyệt`, details: { full_name: fullName, email, phone } });
      return send(res, 201, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/login') {
      const body = await readBody(req), username = String(body.username || '').trim();
      const db = loadDb(), account = db.accounts.find(a => a.username.toLowerCase() === username.toLowerCase());
      const now = Date.now();
      if (account?.loginLockedUntil && account.loginLockedUntil > now) {
        const retryAfterSeconds = Math.ceil((account.loginLockedUntil - now) / 1000);
        res.setHeader('Retry-After', String(retryAfterSeconds));
        return send(res, 429, { error: `Tài khoản tạm khóa do nhập sai mật khẩu nhiều lần. Thử lại sau ${Math.ceil(retryAfterSeconds / 60)} phút.`, retryAfterSeconds });
      }
      if (account?.loginLockedUntil) {
        account.loginFailures = [];
        account.loginLockedUntil = null;
      }
      // Chỉ người biết đúng mật khẩu của đơn mới thấy kết quả từ chối.
      const rejected = !account && (db.rejected || []).find(item => item.username.toLowerCase() === username.toLowerCase());
      if (rejected && passwordMatches(String(body.password || ''), rejected))
        return send(res, 403, { error: `Yêu cầu đăng ký của bạn đã bị từ chối. Lý do: ${rejected.reason} Bạn có thể sửa thông tin và đăng ký lại.` });
      if (!account || !passwordMatches(String(body.password || ''), account)) {
        if (account && account.active !== false) {
          account.loginFailures = (Array.isArray(account.loginFailures) ? account.loginFailures : [])
            .filter(timestamp => Number.isFinite(timestamp));
          account.loginFailures.push(now);
          if (account.loginFailures.length >= LOGIN_FAILURE_LIMIT) {
            account.loginFailures = [];
            account.loginLockedUntil = now + LOGIN_LOCK_MS;
          } else account.loginLockedUntil = null;
          saveDb(db);
        }
        audit({ category: 'auth', action: 'login', actor: username.slice(0, 64) || null, status: 'failure',
          summary: `Đăng nhập thất bại với tên tài khoản "${username.slice(0, 64)}"`, details: { reason: account ? 'Sai mật khẩu' : 'Không có tài khoản' } });
        if (account?.loginLockedUntil) {
          res.setHeader('Retry-After', String(LOGIN_LOCK_MS / 1000));
          return send(res, 429, { error: 'Tài khoản tạm khóa do nhập sai mật khẩu 5 lần. Thử lại sau 10 phút.', retryAfterSeconds: LOGIN_LOCK_MS / 1000 });
        }
        if (account?.active !== false && account?.loginFailures?.length >= LOGIN_WARNING_LIMIT)
          return send(res, 401, { error: `Bạn đã nhập sai mật khẩu ${account.loginFailures.length} lần. Sai 5 lần sẽ bị khóa đăng nhập trong 10 phút.` });
        return send(res, 401, { error: 'Tài khoản hoặc mật khẩu không đúng.' });
      }
      if (account.active === false) return send(res, 403, { error: 'Tài khoản đã bị vô hiệu hóa. Vui lòng liên hệ quản trị viên.' });
      account.loginFailures = []; account.loginLockedUntil = null; saveDb(db);
      const token = crypto.randomBytes(32).toString('hex'); sessions.set(token, { username: account.username, role: account.role });
      audit({ category: 'auth', action: 'login', actor: account.username, actor_role: account.role, summary: `${account.username} đăng nhập` });
      return send(res, 200, { token, username: account.username, role: account.role });
    }
    if (req.method === 'POST' && url.pathname === '/api/password-reset/request') {
      const body = await readBody(req), email = String(body.email || '').trim().toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254)
        return send(res, 400, { error: 'Vui lòng nhập email hợp lệ.' });
      let mailConfiguration;
      try { mailConfiguration = resetMail.configuration(); }
      catch (error) {
        console.error('Cấu hình email đặt lại mật khẩu:', error.message);
        return send(res, 503, { error: 'Chức năng gửi liên kết chưa sẵn sàng. Vui lòng thử lại sau hoặc liên hệ quản trị viên.' });
      }
      const generic = { message: mailConfiguration.mode === 'outbox'
        ? 'Nếu email thuộc tài khoản đang hoạt động, liên kết đặt lại đã được lưu trong hộp thư thử nghiệm trên máy.'
        : 'Nếu email thuộc tài khoản đang hoạt động, chúng tôi đã gửi liên kết đặt lại mật khẩu.' };
      const db = loadDb(), account = db.accounts.find(a => a.active !== false && String(a.email || '').toLowerCase() === email);
      if (!account || account.resetRequestedAt > Date.now() - RESET_REQUEST_GAP_MS) return send(res, 200, generic);
      const token = crypto.randomBytes(32).toString('hex');
      account.resetTokenHash = resetTokenHash(token);
      account.resetTokenExpiresAt = Date.now() + RESET_TOKEN_MS;
      account.resetRequestedAt = Date.now();
      saveDb(db);
      try { await resetMail.sendResetEmail(email, token); }
      catch (error) {
        const currentDb = loadDb(), currentAccount = currentDb.accounts.find(a => a.username === account.username);
        if (currentAccount?.resetTokenHash === resetTokenHash(token)) {
          currentAccount.resetTokenHash = null; currentAccount.resetTokenExpiresAt = null; currentAccount.resetRequestedAt = null;
          saveDb(currentDb);
        }
        console.error('Không gửi được email đặt lại mật khẩu:', error.message);
        return send(res, 503, { error: 'Chưa gửi được email. Vui lòng thử lại sau.' });
      }
      audit({ category: 'auth', action: 'request_password_reset', actor: account.username,
        summary: `${account.username} yêu cầu đặt lại mật khẩu` });
      return send(res, 200, generic);
    }
    if (req.method === 'POST' && ['/api/password-reset/check', '/api/password-reset/confirm'].includes(url.pathname)) {
      const body = await readBody(req), token = String(body.token || '');
      const db = loadDb();
      const account = /^[a-f0-9]{64}$/.test(token) ? db.accounts.find(a => a.resetTokenHash === resetTokenHash(token)) : null;
      if (!account || account.active === false || !account.resetTokenExpiresAt || account.resetTokenExpiresAt <= Date.now())
        return send(res, 400, { error: 'Liên kết đặt lại mật khẩu không hợp lệ hoặc đã hết hạn. Hãy yêu cầu liên kết mới.' });
      if (url.pathname.endsWith('/check')) return send(res, 200, { valid: true });
      const password = String(body.password || '');
      if (password.length < PASSWORD_MIN)
        return send(res, 400, { error: 'Mật khẩu mới phải có ít nhất 8 ký tự.' });
      if (Buffer.byteLength(password, 'utf8') > 1024)
        return send(res, 400, { error: 'Mật khẩu mới quá dài. Vui lòng dùng tối đa 1024 byte.' });
      if (password !== String(body.confirmPassword || ''))
        return send(res, 400, { error: 'Hai mật khẩu chưa khớp.' });
      Object.assign(account, hashPassword(password));
      account.resetTokenHash = null; account.resetTokenExpiresAt = null; account.resetRequestedAt = null;
      account.loginFailures = []; account.loginLockedUntil = null;
      saveDb(db); revokeSessions(account.username);
      audit({ category: 'auth', action: 'reset_password', actor: account.username,
        summary: `${account.username} đã đặt lại mật khẩu` });
      return send(res, 200, { message: 'Mật khẩu đã được cập nhật. Vui lòng đăng nhập bằng mật khẩu mới.' });
    }
    if (req.method === 'POST' && url.pathname === '/api/logout') {
      const leaving = currentUser(req);
      if (leaving) audit({ category: 'auth', action: 'logout', ...actorOf(leaving), summary: `${leaving.username} đăng xuất` });
      const sandboxId = sessions.get(sessionToken(req))?.sandbox_id;
      sessions.delete(sessionToken(req));
      if (sandboxId && ![...sessions.values()].some(item => item.sandbox_id === sandboxId)) sandboxes.delete(sandboxId);
      return send(res, 200, { ok: true });
    }
    if (url.pathname.startsWith('/api/')) {
      incidentLifecycle.recover();
      const user = currentUser(req);
      if (!user) return send(res, 401, { error: 'Phiên đăng nhập hết hạn. Vui lòng đăng nhập lại.' });
      if (req.method === 'GET' && url.pathname === '/api/session') return send(res, 200, user);
      if (req.method === 'GET' && url.pathname === '/api/me') {
        return send(res, 200, { account: safeMember(loadDb().accounts.find(a => a.username === user.username)) });
      }
      const scenarioDownload = url.pathname.match(/^\/api\/simulation\/scenarios\/([a-z_]+)\/download$/);
      if (req.method === 'GET' && scenarioDownload) {
        const allowed = new Set(['shelf_collision', 'battery_depleted', 'cargo_dropped', 'person_collision']);
        const id = scenarioDownload[1];
        if (!allowed.has(id)) return send(res, 404, { error: 'Không có dataset này.' });
        const filename = path.join(AGV_DATA_DIR, 'fault-scenarios', `${id}.xlsx`);
        if (!fs.existsSync(filename)) return send(res, 404, { error: 'Chưa có file Excel của kịch bản.' });
        res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${id}.xlsx"`, 'Cache-Control': 'no-store' });
        return fs.createReadStream(filename).pipe(res);
      }
      if (req.method === 'PUT' && url.pathname === '/api/me') {
        const body = await readBody(req), db = loadDb(), account = db.accounts.find(a => a.username === user.username);
        const fullName = String(body.fullName || '').trim(), email = String(body.email || '').trim().toLowerCase();
        if (!fullName || !email) return send(res, 400, { error: 'Họ tên và email không được để trống.' });
        // Chỉ kiểm tra khi đổi email: hồ sơ cũ vẫn lưu được các mục khác.
        const invalid = email !== String(account.email || '').toLowerCase() ? emailError(db, email, account) : null;
        if (invalid) return send(res, invalid.status, { error: invalid.error });
        if (body.newPassword) {
          if (passwordError(String(body.newPassword))) return send(res, 400, { error: passwordError(String(body.newPassword)) });
          if (!passwordMatches(String(body.currentPassword || ''), account)) return send(res, 403, { error: 'Mật khẩu hiện tại không đúng.' });
          Object.assign(account, hashPassword(String(body.newPassword)));
        }
        if (body.newPassword || email !== String(account.email || '').toLowerCase()) {
          account.resetTokenHash = null; account.resetTokenExpiresAt = null;
          account.resetRequestedAt = null;
        }
        account.fullName = fullName; account.email = email; account.phone = String(body.phone || '').trim();
        saveDb(db); audit({ category: 'auth', action: 'update_profile', ...actorOf(user), summary: `${user.username} cập nhật hồ sơ` });
        return send(res, 200, { account: safeMember(account) });
      }

      if (req.method === 'GET' && url.pathname === '/api/simulation/agv') {
        try { return send(res, 200, simulationRuntime.playbackData(warehouseStore.loadCurrentMap(), loadAgvs())); }
        catch (error) { return send(res, 409, { error: error.message }); }
      }
      // Nhiệm vụ tự nhập của Mô phỏng: tách hẳn khỏi /api/tasks (dữ liệu vận hành thật).
      const planRoute = url.pathname.match(/^\/api\/sandbox\/plan(?:\/(import|match|clear|approve))?$/);
      if (planRoute && req.method === (planRoute[1] ? 'POST' : 'GET')) {
        const body = ['import','approve'].includes(planRoute[1]) ? await readBody(req) : null;
        try {
          const map = warehouseStore.loadCurrentMap(), agvs = sandboxAgvs();
          if (planRoute[1]) {
            const sandbox = sandboxFor(req, user);
            if (planRoute[1] === 'approve') {
              if (user.role !== 'admin') return send(res, 403, { error: 'Chỉ quản trị viên được duyệt kế hoạch.' });
              const plan = simPlanner.view(user.username, map, agvs);
              if (!body.revision || plan.revision !== body.revision)
                return send(res, 409, { error: 'Kế hoạch đã đổi. Tải lại và duyệt kế hoạch mới.' });
              const snapshot = sandbox.approvePlan(body.revision);
              return send(res, 200, { ...simPlanner.approve(user.username, body.revision, map, agvs), snapshot });
            }
            sandbox.checkPlanChange();
            const plan = planRoute[1] === 'import' ? simPlanner.load(user.username, body, map, agvs)
              : simPlanner[planRoute[1]](user.username, map, agvs);
            const snapshot = ['import','match'].includes(planRoute[1]) && plan.result?.pairs.length
              ? sandbox.usePlan(plan, { requiresApproval: true })
              : planRoute[1] === 'import' || sandbox.hasImportedPlan ? sandbox.preparePlan() : sandbox.current();
            return send(res, 200, { ...plan, snapshot });
          }
          return send(res, 200, simPlanner.view(user.username, map, agvs));
        } catch (error) { return send(res, error.status || 409, { error: error.message, errors: error.errors }); }
      }
      if (req.method === 'POST' && url.pathname === '/api/sandbox/motor_fault') {
        const body = await readBody(req);
        try { return send(res, 200, sandboxFor(req, user).resolveMotorFault(user.username, body.note)); }
        catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      if (req.method === 'GET' && url.pathname === '/api/sandbox/state') {
        try { return send(res, 200, syncSandbox(sandboxFor(req, user))); }
        catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      if (req.method === 'POST' && url.pathname === '/api/sandbox/select') {
        try {
          const body = await readBody(req), sandbox = sandboxFor(req, user);
          if (sandbox.scenario === 'cargo_dropped') syncSandbox(sandbox);
          return send(res, 200, sandbox.select(String(body.id || '')));
        }
        catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      if (req.method === 'POST' && url.pathname === '/api/sandbox/control') {
        const body = await readBody(req);
        try {
          const sandbox = sandboxFor(req, user);
          if (sandbox.scenario === 'cargo_dropped') syncSandbox(sandbox);
          const snapshot = sandbox.control(body.action, body.speed);
          return send(res, 200, snapshot.cargo_reload || snapshot.cargo_forklift ? syncSandbox(sandbox) : snapshot);
        }
        catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      if (req.method === 'POST' && url.pathname === '/api/sandbox/join') {
        const body = await readBody(req);
        const incident = incidentStore.all().find(item => item.id === body.incident_id && item.scope === 'simulation');
        if (!incident || (user.role !== 'admin' && incident.reporter !== user.username))
          return send(res, 404, { error: 'Không tìm thấy phiên sự cố.' });
        let sandbox = sandboxes.get(incident.session_id);
        if (incident.fault_code === 'CARGO_DROPPED') {
          const checkpoint = simHistory.latestCheckpoint({ session_id: incident.session_id });
          const activeRun = sandbox ? sandbox.historyRunId : checkpoint?.details.history_run_id;
          if (activeRun !== incident.history_run_id)
            return send(res, 409, { error: `Lần chạy đã lưu. Tra cứu mã ${incident.history_run_id} trong Lịch sử mô phỏng.` });
        }
        if (!sandbox) {
          const scenario = { BATTERY_DEPLETED: 'battery_depleted', CARGO_DROPPED: 'cargo_dropped' }[incident.fault_code] || 'shelf_collision';
          sandbox = restoreSandbox({ id: incident.session_id, owner: incident.reporter,
            scenario, runId: incident.history_run_id, incident });
          sandboxes.set(sandbox.id, sandbox);
        }
        sessions.get(sessionToken(req)).sandbox_id = sandbox.id;
        return send(res, 200, sandbox.current());
      }
      const sandboxAlertAck = url.pathname.match(/^\/api\/sandbox\/alerts\/([^/]+)\/ack$/);
      if (req.method === 'POST' && sandboxAlertAck) {
        try { return send(res, 200, { alert: sandboxFor(req, user).acknowledgeAlert(decodeURIComponent(sandboxAlertAck[1]), user.username) }); }
        catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      if (req.method === 'POST' && url.pathname === '/api/simulation/scenario') {
        return send(res, 410, { error: 'Dùng phiên mô phỏng riêng tại /api/sandbox/select.' });
      }
      if (req.method === 'GET' && url.pathname === '/api/incidents') {
        incidentLifecycle.recover();
        // Quản trị viên được báo các phiên đã hết pin quá lâu mà chưa ai gửi biên bản.
        const pendingReports = user.role !== 'admin' ? [] : [...sandboxes.values()].flatMap(sandbox => {
          const waiting = sandbox.current({ touch: false }).report_overdue;
          return waiting?.escalated ? [{ owner: sandbox.owner, session_id: sandbox.id, ...waiting }] : [];
        });
        return send(res, 200, { pending_reports: pendingReports, incidents: incidentStore.all().filter(item => user.role === 'admin' ||
          item.scope !== 'simulation' || item.reporter === user.username).slice().reverse() });
      }
      if (req.method === 'POST' && url.pathname === '/api/incidents') {
        const sandbox = sandboxFor(req, user), state = sandbox.current();
        const sample = state.battery_swap || state.shelf_recovery || state.agvs.some(item => item.being_towed) ? sandbox.faultSample()
          : state.agvs.find(item => item.agv_id === 'AGV-02');
        const body = await readBody(req);
        // Rớt hàng: người báo chọn xếp lại lên AGV (mặc định) hoặc để forklift chở về dock, xe về trạm sửa.
        const handling = state.scenario === 'cargo_dropped' ? String(body.cargo_handling || 'reload') : null;
        if (handling && !['reload', 'forklift'].includes(handling))
          return send(res, 400, { error: 'Cách xử lý phải là xếp lại lên AGV hoặc forklift chở về dock.' });
        const assessment = state.scenario === 'shelf_collision' || handling === 'forklift'
          ? String(body.cargo_state || 'intact') : null;
        if (assessment && !['intact', 'damaged'].includes(assessment))
          return send(res, 400, { error: 'Tình trạng hàng phải là còn nguyên hoặc hư hỏng.' });
        const expected = { shelf_collision: 'SHELF_COLLISION', battery_depleted: 'BATTERY_DEPLETED', cargo_dropped: 'CARGO_DROPPED' };
        if (!expected[state.scenario] || state.feed.sample_elapsed_s < (state.feed.fault_at_s ?? 40) || sample?.fault_code !== expected[state.scenario] ||
          (state.scenario === 'cargo_dropped' && !state.cargo_drop_confirmation))
          return send(res, 409, { error: { shelf_collision: 'Chưa có va chạm kệ trong phiên mô phỏng.',
            cargo_dropped: 'Chưa có sự cố rớt hàng trong phiên mô phỏng.' }[state.scenario] || 'Chưa có sự cố hết pin trong phiên mô phỏng.' });
        // Biên bản hiện trường gửi kèm khi báo sự cố: không mục nào bắt buộc, gửi xong không sửa được.
        let scene;
        try { scene = incidentStore.sceneReport(body, user.username); }
        catch (error) { return send(res, error.status || 400, { error: error.message }); }
        const description = scene.description || 'Biên bản hiện trường không ghi mô tả.';
        try {
          // Cảnh báo đã xảy ra trước đó của AGV này được gắn hai chiều với biên bản sự cố.
          const incident = incidentStore.report({ reporter: user.username, description, runId: state.run_id,
            historyRunId: state.history_run_id, sample,
            sessionId: sandbox.id, scope: 'simulation', scene, cargoDrop: state.cargo_drop_confirmation || null,
            cargoAssessment: assessment, evidence: state.battery_evidence || null, cargoHandling: handling,
            linkAlerts: incidentId => sandbox.linkIncident(sample.agv_id, incidentId) });
          sandbox.setStage(incident.status, Boolean(incident.zone?.confirmed_at), null, shelfStatus(incident));
          simAudit({ action: 'reported', ...actorOf(user),
            summary: `${incident.id}: ${incident.fault_name} ${incident.cargo_handling ? 'đã xác nhận · chờ forklift' : 'chờ xác nhận'} · ${incident.alert_ids.length} cảnh báo trước đó`,
            details: { description: incident.description, fault_code: incident.fault_code, edge_id: incident.edge_id,
              cargo_state: incident.cargo.state, cargo_assessment: incident.cargo_assessment, alert_ids: incident.alert_ids,
              alerts: incident.alerts.map(item => `${item.type} (${item.severity})`),
              scene_report: incident.scene_report } }, incident);
          return send(res, 201, { incident });
        } catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      const shelfAction = url.pathname.match(/^\/api\/incidents\/([^/]+)\/(clear_scene|release|replacement_ready)$/);
      if (req.method === 'POST' && shelfAction) {
        try {
          const [, incidentId, action] = shelfAction;
          const body = await readBody(req);
          const target = incidentStore.all().find(item => item.id === incidentId && item.scope === 'simulation');
          if (!target || (user.role !== 'admin' && target.reporter !== user.username))
            return send(res, 404, { error: 'Không tìm thấy sự cố.' });
          const sandbox = sandboxes.get(target.session_id);
          const sameRun = sandbox && sandbox.historyRunId === target.history_run_id;
          if (action === 'release' && target.cargo_handling === 'forklift') {
            if (sameRun) syncSandbox(sandbox);
            const released = incidentLifecycle.releaseForklift(incidentId, user.username, user.role, body.note);
            if (sameRun) applySandboxIncident(sandbox, released);
            simAudit({ action, ...actorOf(user), summary: `${released.id}: ${released.status} · ${released.agv_id} · ${released.task_id}`,
              details: { ...released.history.at(-1) } }, released);
            return send(res, 200, { incident: released });
          }
          if (action === 'replacement_ready' && !sameRun)
            return send(res, 409, { error: 'Phiên của hồ sơ này không còn mở. Bấm "Xem phiên này" rồi thử lại.' });
          const incident = action === 'replacement_ready'
            ? incidentLifecycle.replacementReady(incidentId, user.username)
            : incidentLifecycle.shelfStep(incidentId, action, user.username, user.role, body.note);
          if (action === 'replacement_ready') {
            const snapshot = sandbox.replacementReady();
            incidentLifecycle.saveReplacementSecond(incidentId, snapshot.shelf_recovery?.replacement_s ?? null);
          } else if (sameRun) applySandboxIncident(sandbox, incident);
          const step = incident.history.findLast(item => item.action === action);
          simAudit({ action, ...actorOf(user), summary: `${incident.id}: ${incident.status} · ${incident.agv_id} · ${incident.task_id}`,
            details: { ...step } }, incident);
          return send(res, 200, { incident: incidentStore.all().find(item => item.id === incidentId) });
        } catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      const batteryAction = url.pathname.match(/^\/api\/incidents\/([^/]+)\/(confirm_scene|battery_service|test_release)$/);
      if (req.method === 'POST' && batteryAction) {
        try {
          const [, incidentId, action] = batteryAction;
          const body = await readBody(req);
          const target = incidentStore.all().find(item => item.id === incidentId && item.scope === 'simulation');
          if (!target || (user.role !== 'admin' && target.reporter !== user.username))
            return send(res, 404, { error: 'Không tìm thấy sự cố.' });
          const sandbox = sandboxes.get(target.session_id);
          const sameRun = sandbox && sandbox.historyRunId === target.history_run_id;
          let details = body;
          // Giờ mô phỏng lúc mở khóa để tính thời gian xe ngừng (không lấy từ người dùng).
          if (action === 'test_release') details = { ...body,
            sample_s: sameRun ? syncSandbox(sandbox).feed.sample_elapsed_s : null };
          if (action !== 'test_release') {
            // Nhân viên đi ra và lắp pin ngay trong phiên đang chạy, nên phiên của hồ sơ phải đang mở.
            if (!sameRun) return send(res, 409, { error: 'Phiên của hồ sơ này không còn mở. Bấm "Xem phiên này" rồi thử lại.' });
            // Không có chỗ cắm sạc giữa đường: xử lý tại chỗ luôn là thay pin.
            if (action === 'battery_service') details = { ...body, method: 'replace',
              staff_arrived: Boolean(syncSandbox(sandbox).battery_swap?.arrived) };
          }
          const incident = incidentLifecycle.batteryStep(incidentId, action, user.username, user.role, details);
          const step = incident.history.at(-1);
          if (sameRun) applySandboxIncident(sandbox, incident);
          simAudit({ action: step.action, ...actorOf(user), summary: `${incident.id}: ${incident.status} · ${incident.agv_id} · ${incident.task_id}`,
            details: { ...step } }, incident);
          if (step.action === 'test_release' && incident.battery_flag)
            audit({ category: 'agv', action: 'battery_flag', ...actorOf(user), agv_id: incident.agv_id,
              summary: `${incident.agv_id} bị gắn cờ pin nghi lỗi (${incident.battery_flag.battery_id}), tạm không ghép việc trong mô phỏng`,
              details: { incident_id: incident.id, reason: incident.battery_flag.reason } });
          return send(res, 200, { incident });
        } catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      const incidentReport = url.pathname.match(/^\/api\/incidents\/([^/]+)\/report$/);
      if (req.method === 'GET' && incidentReport) {
        incidentLifecycle.recover();
        const incident = incidentStore.all().find(item => item.id === incidentReport[1] && item.fault_code === 'BATTERY_DEPLETED');
        if (!incident || (user.role !== 'admin' && incident.reporter !== user.username))
          return send(res, 404, { error: 'Không tìm thấy biên bản.' });
        const photos = (incident.photos || []).flatMap(photo => {
          try { return [{ ...photo, data_base64: incidentPhotos.read(photo).toString('base64') }]; } catch { return []; }
        });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return res.end(incidentReports.renderReport(incident, { photos, printedBy: user.username }));
      }
      // Lịch sử pin theo xe (dựng từ các hồ sơ hết pin) và cờ pin nghi lỗi đang mở.
      if (req.method === 'GET' && url.pathname === '/api/battery-health') {
        incidentLifecycle.recover();
        const all = incidentStore.all().filter(item => item.fault_code === 'BATTERY_DEPLETED' && item.status !== 'rejected');
        const flagged = incidentLifecycle.flaggedAgvs(all);
        const vehicles = [...new Set(all.map(item => item.agv_id))].map(agvId => ({ agv_id: agvId, flagged: flagged.includes(agvId),
          flag: all.findLast(item => item.agv_id === agvId && item.battery_flag && !item.battery_flag.cleared_at)?.battery_flag || null,
          events: all.filter(item => item.agv_id === agvId && (user.role === 'admin' || item.reporter === user.username))
            .flatMap(item => (item.history || []).filter(step => ['battery_service', 'test_failed', 'test_release', 'battery_checked'].includes(step.action))
              .map(step => ({ ...step, incident_id: item.id })))
            .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 20) }));
        return send(res, 200, { vehicles });
      }
      const batteryCheck = url.pathname.match(/^\/api\/battery-health\/([^/]+)\/check$/);
      if (req.method === 'POST' && batteryCheck) {
        try {
          const incident = incidentLifecycle.checkBattery(decodeURIComponent(batteryCheck[1]), user.username, user.role, await readBody(req));
          const check = incident.history.at(-1);
          const entry = { action: 'battery_check', ...actorOf(user), agv_id: incident.agv_id,
            summary: `${incident.agv_id}: ${check.result === 'passed' ? 'kiểm tra pin đạt' : `đã thay pin ${check.new_battery_id}`}, gỡ cờ pin nghi lỗi`,
            details: { incident_id: incident.id, note: check.note } };
          audit({ category: 'agv', ...entry });
          simAudit({ ...entry, action: 'battery_checked', details: { ...check } }, incident);
          return send(res, 200, { incident });
        } catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      const incidentPhoto = url.pathname.match(/^\/api\/incidents\/([^/]+)\/photos\/([0-9a-f-]+)$/);
      if (req.method === 'GET' && incidentPhoto) {
        const incident = incidentStore.all().find(item => item.id === incidentPhoto[1]);
        if (!incident || (user.role !== 'admin' && incident.reporter !== user.username))
          return send(res, 404, { error: 'Không tìm thấy ảnh.' });
        const photo = incident.photos?.find(item => item.id === incidentPhoto[2]);
        if (!photo) return send(res, 404, { error: 'Không tìm thấy ảnh.' });
        try { const bytes = incidentPhotos.read(photo); res.writeHead(200,
          { 'Content-Type': photo.mime_type, 'Content-Length': bytes.length,
            'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `inline; filename="${photo.id}${path.extname(photo.stored_name)}"` });
          return res.end(bytes); } catch { return send(res, 404, { error: 'Ảnh chưa sẵn sàng.' }); }
      }
      const reportUpdate = url.pathname.match(/^\/api\/incidents\/([^/]+)\/(confirm_zone|supplement|photos|scene_report)$/);
      if (req.method === 'POST' && reportUpdate) {
        try {
          const target = incidentStore.all().find(item => item.id === reportUpdate[1]);
          if (!target || (user.role !== 'admin' && target.reporter !== user.username))
            return send(res, 404, { error: 'Không tìm thấy sự cố.' });
          if (reportUpdate[2] === 'confirm_zone' && user.role !== 'admin')
            return send(res, 403, { error: 'Chỉ quản trị viên được xác nhận vùng an toàn.' });
          const body = await readBody(req, reportUpdate[2] === 'photos' ? 3_000_000 : 1_000_000);
          let photo = null, updated;
          try {
            if (reportUpdate[2] === 'photos') photo = incidentPhotos.save(body);
            updated = incidentLifecycle.updateReport(target.id, reportUpdate[2] === 'photos' ? 'photo' : reportUpdate[2],
              user.username, photo ? { photo } : body);
          } catch (error) { if (photo && !fs.existsSync(incidentStore.JOURNAL)) incidentPhotos.remove(photo); throw error; }
          if (reportUpdate[2] === 'confirm_zone')
            applySandboxIncident(sandboxes.get(updated.session_id), updated);
          const scene = reportUpdate[2] === 'scene_report';
          simAudit({ action: reportUpdate[2], ...actorOf(user),
            summary: scene ? `${updated.id}: đã gửi biên bản hiện trường (đã khóa)` : `${updated.id}: ${reportUpdate[2]}`,
            details: scene ? { ...updated.history.at(-1), scene_report: updated.scene_report } : updated.history.at(-1) }, updated);
          return send(res, 200, { incident: updated });
        } catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      const incidentAction = url.pathname.match(/^\/api\/incidents\/([^/]+)\/(confirm|reject|inspect|start_repair|finish_repair|close)$/);
      if (req.method === 'POST' && incidentAction) {
        try {
          const body = await readBody(req);
          const target = incidentStore.all().find(item => item.id === incidentAction[1]);
          if (target?.scope === 'simulation' && user.role !== 'admin' && target.reporter !== user.username)
            return send(res, 403, { error: 'Bạn không thuộc phiên sự cố này.' });
          const incident = incidentLifecycle.transition(incidentAction[1], incidentAction[2], user.username, user.role, body.note, body);
          if (incident.scope === 'simulation') {
            const sandbox = sandboxes.get(incident.session_id);
            applySandboxIncident(sandbox, incident);
          } else { simulationRuntime.setIncidentStage(incident.status, warehouseStore.loadCurrentMap(), loadAgvs()); realtimeFeeder.sync(); }
          const handled = { action: incidentAction[2], ...actorOf(user),
            summary: `${incident.id}: ${incident.status} · ${incident.agv_id} · ${incident.task_id}`,
            details: { ...incident.history.findLast(step => step.action === incidentAction[2]), session_id: incident.session_id } };
          if (incident.scope === 'simulation') simAudit(handled, incident);
          else audit({ category: 'incident', agv_id: incident.agv_id, task_id: incident.task_id, ...handled });
          if (incidentAction[2] === 'confirm' && incident.scope !== 'simulation') audit({ category: 'task', action: 'cancel', ...actorOf(user),
            agv_id: incident.agv_id, task_id: incident.task_id,
            summary: `${incident.task_id} đã hủy do sự cố ${incident.id}`, details: { incident_id: incident.id, reason: 'Sự cố AGV va vào kệ' } });
          return send(res, 200, { incident });
        } catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      const cargoRecovery = url.pathname.match(/^\/api\/incidents\/([^/]+)\/cargo$/);
      if (req.method === 'POST' && cargoRecovery) {
        try {
          const incident = incidentStore.all().find(item => item.id === cargoRecovery[1]);
          if (!incident || (user.role !== 'admin' && incident.reporter !== user.username))
            return send(res, 404, { error: 'Không tìm thấy sự cố.' });
          const updated = incidentLifecycle.recordCargo(incident.id, user.username, await readBody(req));
          const sandbox = sandboxes.get(updated.session_id);
          if (updated.fault_code === 'CARGO_DROPPED' && updated.cargo.floor_cleared_at && sandbox?.historyRunId === updated.history_run_id)
            sandbox.clearDroppedCargo();
          const step = updated.history.at(-1);
          simAudit({ action: step.action, ...actorOf(user),
            summary: `${updated.id}: ${step.action === 'cargo_recovery_progress' ? 'mặt đường còn vật cản' : 'đã ghi nhận thu hồi hàng'} · ${updated.cargo.location}`,
            details: updated.cargo }, updated);
          return send(res, 200, { incident: updated });
        } catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      const dispatchCargo = url.pathname.match(/^\/api\/incidents\/([^/]+)\/recover-cargo$/);
      if (req.method === 'POST' && dispatchCargo) {
        if (user.role !== 'admin') return send(res, 403, { error: 'Chỉ quản trị viên được xác nhận thu hồi hàng.' });
        try { return send(res, 200, dispatchFault.recoverCargo(dispatchCargo[1], user, await readBody(req))); }
        catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      const clearFaultedAgv = url.pathname.match(/^\/api\/incidents\/([^/]+)\/clear-agv$/);
      if (req.method === 'POST' && clearFaultedAgv) {
        if (user.role !== 'admin') return send(res, 403, { error: 'Chỉ quản trị viên được mở lại AGV sau sự cố.' });
        try { return send(res, 200, { incident: dispatchFault.clearAgv(clearFaultedAgv[1], user) }); }
        catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      if (req.method === 'GET' && url.pathname === '/api/simulation/state') {
        try { return send(res, 200, simulationRuntime.current(warehouseStore.loadCurrentMap(), loadAgvs())); }
        catch (error) { return send(res, 409, { error: error.message }); }
      }
      if (req.method === 'POST' && url.pathname === '/api/simulation/control') {
        const body = await readBody(req);
        // Đặt lại đưa mọi việc đang dở về hàng chờ của cả hệ thống nên chỉ quản trị viên được làm.
        if (body.action === 'reset' && user.role !== 'admin') return send(res, 403, { error: 'Chỉ quản trị viên được đặt lại phiên vận hành chung.' });
        try {
          // "Chạy lại" khi phiên đã chạy hết cũng là một lần chạy mới, không phát lại các lệnh đã xong.
          const rerun = body.action === 'start' &&
            simulationRuntime.current(warehouseStore.loadCurrentMap(), loadAgvs()).mode === 'finished';
          const reset = body.action === 'reset' || rerun ? dispatcher.resetSimulation(user) : null;
          const state = body.action === 'reset' ? reset
            : simulationRuntime.control(body.action, warehouseStore.loadCurrentMap(), loadAgvs(), body.speed);
          dispatcher.onSimulationControl(body.action);
          return send(res, 200, state);
        }
        catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }

      // ---- Kênh dữ liệu AGV thời gian thực (D5) cho giao diện 4.0 và thuật toán ghép cặp 3.0 ----
      if (req.method === 'GET' && url.pathname === '/api/agv/realtime') {
        try {
          realtimeFeeder.sync();
          const snapshot = realtimeHub.snapshot();
          evaluateAlerts(snapshot);
          return send(res, 200, { ...snapshot, alerts: alertService.list({ activeOnly: true }) });
        }
        catch (error) { return send(res, 409, { error: error.message }); }
      }
      if (req.method === 'GET' && url.pathname === '/api/alerts') {
        try { realtimeFeeder.sync(); evaluateAlerts(); return send(res, 200,
          { active: alertService.list({ activeOnly: true }), recent: alertService.list({ limit: 100 }) }); }
        catch (error) { return send(res, 409, { error: error.message }); }
      }
      const alertAck = url.pathname.match(/^\/api\/alerts\/([^/]+)\/ack$/);
      if (req.method === 'POST' && alertAck) {
        try { return send(res, 200, { alert: alertService.acknowledge(decodeURIComponent(alertAck[1]), user.username) }); }
        catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      if (req.method === 'GET' && url.pathname === '/api/agv/realtime/matching') {
        try {
          realtimeFeeder.sync();
          const snapshot = realtimeHub.snapshot({ eventCount: 0 });
          return send(res, 200, { generated_at: snapshot.generated_at, feed: snapshot.feed,
            states: realtimeHub.matchingStates(), thresholds: { stale_after_s: realtimeHub.config.staleAfterS, offline_after_s: realtimeHub.config.offlineAfterS } });
        } catch (error) { return send(res, 409, { error: error.message }); }
      }
      if (req.method === 'GET' && url.pathname === '/api/agv/realtime/columns') {
        return send(res, 200, { columns: telemetryFields.COLUMNS.map(([name, description]) => ({ name, description })) });
      }
      if (req.method === 'GET' && url.pathname === '/api/agv/realtime/routes') {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
        return send(res, 200, { routes: realtimeHub.routeHistory({ agvId: url.searchParams.get('agv_id') || undefined, limit }) });
      }
      const realtimeHistory = url.pathname.match(/^\/api\/agv\/realtime\/history\/([^/]+)$/);
      if (req.method === 'GET' && realtimeHistory) {
        try { realtimeFeeder.sync(); } catch (error) { return send(res, 409, { error: error.message }); }
        const limit = Math.min(900, Math.max(1, Number(url.searchParams.get('limit')) || 120));
        const sinceSeq = Number(url.searchParams.get('since_seq') ?? -1);
        if (!Number.isSafeInteger(sinceSeq) || sinceSeq < -1)
          return send(res, 400, { error: 'since_seq phải là số nguyên từ -1 trở lên.' });
        const history = realtimeHub.history(decodeURIComponent(realtimeHistory[1]),
          { limit, sinceSeq });
        return history ? send(res, 200, history) : send(res, 404, { error: 'Chưa nhận bản tin nào từ AGV này.' });
      }
      if (req.method === 'POST' && url.pathname === '/api/agv/telemetry') {
        if (user.role !== 'admin') return send(res, 403, { error: 'Bạn không có quyền thực hiện thao tác này.' });
        const body = await readBody(req);
        const messages = Array.isArray(body.messages) ? body.messages : [body];
        if (!messages.length || messages.length > 200) return send(res, 400, { error: 'Gửi từ 1 đến 200 bản tin mỗi lần.' });
        const results = messages.map(message => realtimeHub.ingest(
          { epoch: realtimeHub.epoch, ...message }));
        if (results.some(result => result.accepted)) evaluateAlerts();
        return send(res, results.some(result => result.accepted) ? 202 : 422, { results,
          accepted: results.filter(result => result.accepted).length });
      }

      if (req.method === 'GET' && url.pathname === '/api/tasks') {
        dispatcher.completeDueTasks();
        const map = warehouseStore.loadCurrentMap(), agvs = loadAgvs();
        return send(res, 200, { tasks: simulationRuntime.projectedTasks(taskStore.loadTasks(), map, agvs) });
      }
      if (req.method === 'GET' && url.pathname === '/api/tasks/matching/context') {
        const map = warehouseStore.loadCurrentMap();
        const agvs = loadAgvs();
        return send(res, 200, {
          map: { map_id: map.map_id, version: map.version, nodes: map.nodes.map(node => ({ id: node.id, x_m: node.x_m, y_m: node.y_m })) },
          agvs: agvs.map(agv => ({ agv_id: agv.agv_id, enabled: agv.enabled, initial_node_id: agv.initial_node_id,
            max_payload_kg: agv.max_payload_kg, charging_station_id: agv.charging_station_id })),
          simulation: simulationRuntime.current(map, agvs)
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/tasks/matching/preview') {
        const body = await readBody(req);
        const map = warehouseStore.loadCurrentMap(), agvs = loadAgvs();
        const useManual = body.source === 'manual';
        const snapshot = useManual ? null : simulationRuntime.current(map, agvs);
        if (snapshot) realtimeFeeder.sync(snapshot);
        const states = useManual ? body.states : realtimeHub.matchingStates();
        const tasks = simulationRuntime.projectedTasks(taskStore.loadTasks(), map, agvs, snapshot || undefined);
        // Dữ liệu nhập tay chỉ để thử giả định: không lập hàng đợi nối việc.
        const result = snapshot ? dispatcher.propose({ map, agvs, tasks, states, snapshot })
          : matchingService.preview({ tasks, agvs, map, states, source: 'manual', flaggedAgvs: realFlaggedAgvs() });
        if (snapshot && result.ok) {
          result.preview_revision = matchingPreviewFingerprint({ map, agvs, tasks, states, snapshot });
          result.telemetry = { run_id: snapshot.run_id, mode: snapshot.mode,
          sample_elapsed_s: snapshot.sample_elapsed_s, sampled_at: snapshot.sampled_at,
          dispatch_revision: snapshot.dispatch_revision, channel: 'realtime-hub',
          agvs: realtimeHub.snapshot({ eventCount: 0 }).agvs };
        }
        return send(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && url.pathname === '/api/tasks/matching/commit') {
        const body = await readBody(req);
        const queue = body.queue ?? [];
        if (!Array.isArray(body.pairs) || !Array.isArray(queue) || (!body.pairs.length && !queue.length) ||
          body.pairs.length > Math.max(5, loadAgvs().length) || queue.length > 1000)
          return send(res, 400, { error: 'Chọn ít nhất 1 cặp đề xuất để xác nhận.' });
        try { return send(res, 200, dispatcher.commit({ pairs: body.pairs, queue, trigger: 'manual', actor: user,
          expect: { run_id: body.run_id, dispatch_revision: body.dispatch_revision,
            preview_revision: body.preview_revision } })); }
        catch (error) {
          if (error.status) {
            const first = body.pairs[0] || queue[0] || {};
            audit({ category: 'matching', action: 'assign', ...actorOf(user), status: 'failure',
              agv_id: first.agv_id ?? null, task_id: first.task_id ?? null,
              summary: `Xác nhận ghép cặp không thành công: ${error.message}`,
              details: { trigger: 'manual', pairs: body.pairs.map(pair => ({ task_id: pair.task_id, agv_id: pair.agv_id })), error: error.message } });
            return send(res, error.status, { error: error.message,
              refresh_required: Boolean(error.refresh_required), conflicts: error.conflicts || [] });
          }
          throw error;
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/dispatch/rounds') {
        try { realtimeFeeder.sync(); return send(res, 200, dispatcher.rounds()); }
        catch (error) { return send(res, 409, { error: error.message }); }
      }
      if (req.method === 'POST' && url.pathname === '/api/dispatch/auto') {
        if (user.role !== 'admin') return send(res, 403, { error: 'Chỉ quản trị viên được bật hoặc tắt tự động ghép.' });
        const body = await readBody(req);
        dispatcher.setAuto(body.enabled === true, user);
        return send(res, 200, { auto: dispatcher.auto });
      }
      if (req.method === 'POST' && url.pathname === '/api/tasks/import') {
        const body = await readBody(req), map = warehouseStore.loadCurrentMap();
        const validation = warehouseStore.validateMap(map);
        if (!validation.valid) return send(res, 409, { error: 'Bản đồ D3 hiện tại chưa hợp lệ.', errors: validation.errors });
        const fileName = String(body.file_name || '').slice(0, 200) || null;
        // Nhập lại file cũ: nhiệm vụ đã giao/đã xong được giữ nguyên nên hạn cũ của chúng không phải lỗi.
        const locked = new Set(taskStore.loadTasks().filter(taskStore.isLocked).map(task => task.task_id.toLowerCase()));
        const result = taskStore.importRows(body.rows, validation.map, Date.now(), { overdueAllowed: id => locked.has(id.toLowerCase()) });
        if (result.errors.length) {
          audit({ category: 'task', action: 'import', ...actorOf(user), status: 'failure',
            summary: `Import nhiệm vụ${fileName ? ` từ ${fileName}` : ''} thất bại: ${result.errors.length} lỗi`,
            details: { file_name: fileName, rows: Array.isArray(body.rows) ? body.rows.length : 0, errors: result.errors.slice(0, 10), error_count: result.errors.length } });
          return send(res, 400, { error: 'File nhiệm vụ chưa hợp lệ.', errors: result.errors });
        }
        try {
          const saved = taskStore.withLock(() => {
            const merged = taskStore.mergeImported(taskStore.loadTasks(), result.tasks);
            taskStore.saveTasks(merged.tasks);
            return merged;
          });
          audit({ category: 'task', action: 'import', ...actorOf(user),
            summary: `Import ${result.tasks.length} nhiệm vụ${fileName ? ` từ ${fileName}` : ''}: thêm ${saved.created}, cập nhật ${saved.updated}, giữ nguyên ${saved.preserved}`,
            details: { file_name: fileName, rows: result.tasks.length, created: saved.created, updated: saved.updated,
              preserved: saved.preserved, total_after: saved.tasks.length, task_ids: result.tasks.slice(0, 50).map(task => task.task_id) } });
          return send(res, 200, { ok: true, ...saved, total: saved.tasks.length });
        } catch (error) { if (error.status) return send(res, error.status, { error: error.message }); throw error; }
      }
      if (req.method === 'POST' && url.pathname === '/api/tasks') {
        const body = await readBody(req), map = warehouseStore.loadCurrentMap();
        const result = taskStore.importRows([body], map, Date.now(), { overdueAllowed: () => false });
        const taskDetails = task => ({ start_point: task.start_point, destination: task.destination, weight_kg: task.weight_kg,
          deadline_at: task.deadline_at, business_impact: task.business_impact, priority: task.priority?.level ?? null });
        if (result.errors.length) {
          audit({ category: 'task', action: 'create', ...actorOf(user), status: 'failure', task_id: String(body.task_id || '') || null,
            summary: `Tạo nhiệm vụ thủ công ${body.task_id || ''} không hợp lệ`.replace('  ', ' '), details: { errors: result.errors.slice(0, 10) } });
          return send(res, 400, { error: 'Nhiệm vụ chưa hợp lệ.', errors: result.errors });
        }
        try {
          const task = taskStore.withLock(() => {
            const existing = taskStore.loadTasks();
            if (existing.some(item => item.task_id.toLowerCase() === result.tasks[0].task_id.toLowerCase()))
              throw Object.assign(new Error('task_id đã tồn tại.'), { status: 409 });
            taskStore.saveTasks([...existing, result.tasks[0]]);
            return result.tasks[0];
          });
          audit({ category: 'task', action: 'create', ...actorOf(user), task_id: task.task_id,
            summary: `Tạo nhiệm vụ thủ công ${task.task_id}: ${task.start_point} → ${task.destination}`, details: taskDetails(task) });
          return send(res, 201, { task });
        } catch (error) {
          if (error.status) {
            audit({ category: 'task', action: 'create', ...actorOf(user), status: 'failure', task_id: result.tasks[0].task_id,
              summary: `Tạo nhiệm vụ ${result.tasks[0].task_id} thất bại: ${error.message}`, details: {} });
            return send(res, error.status, { error: error.message });
          }
          throw error;
        }
      }
      const taskDetail = url.pathname.match(/^\/api\/tasks\/([^/]+)$/);
      const cancelTask = url.pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
      const faultTask = url.pathname.match(/^\/api\/tasks\/([^/]+)\/fault$/);
      if (req.method === 'POST' && faultTask) {
        try { return send(res, 201, dispatchFault.report(decodeURIComponent(faultTask[1]), user, (await readBody(req)).description)); }
        catch (error) { return send(res, error.status || 409, { error: error.message }); }
      }
      if (req.method === 'POST' && cancelTask) {
        try { return send(res, 200, { task: dispatcher.cancelTask(decodeURIComponent(cancelTask[1]), user) }); }
        catch (error) { if (error.status) return send(res, error.status, { error: error.message }); throw error; }
      }
      const holdTask = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(hold|release)$/);
      if (req.method === 'POST' && holdTask) {
        const held = holdTask[2] === 'hold', reason = held ? reasonText((await readBody(req)).reason) : '';
        const invalid = held ? reasonError(reason, 'hoãn') : null;
        if (invalid) return send(res, 400, { error: invalid });
        try { return send(res, 200, { task: dispatcher.setHold(decodeURIComponent(holdTask[1]), held, { reason, actor: user }) }); }
        catch (error) { if (error.status) return send(res, error.status, { error: error.message }); throw error; }
      }
      if (req.method === 'PUT' && taskDetail) {
        const id = decodeURIComponent(taskDetail[1]), body = await readBody(req), map = warehouseStore.loadCurrentMap();
        try {
          const task = taskStore.withLock(() => {
            const existing = taskStore.loadTasks(), index = existing.findIndex(item => item.task_id.toLowerCase() === id.toLowerCase());
            if (index < 0) throw Object.assign(new Error('Không tìm thấy nhiệm vụ.'), { status: 404 });
            if (taskStore.isLocked(existing[index])) throw Object.assign(new Error('Nhiệm vụ đã phân công hoặc đang chạy; không được sửa bằng luồng nhập.'), { status: 409 });
            const result = taskStore.importRows([{ ...body, task_id: existing[index].task_id,
              requested_at: body.requested_at || existing[index].requested_at }], map, Date.now(),
              { overdueAllowed: (_, deadline) => deadline === existing[index].deadline_at });
            if (result.errors.length) throw Object.assign(new Error(result.errors.join(' ')), { status: 400 });
            existing[index] = { ...taskStore.keepHold(existing[index], result.tasks[0]), imported_at: existing[index].imported_at };
            existing[index].priority = taskStore.priority(existing[index]);
            taskStore.saveTasks(existing);
            return existing[index];
          });
          audit({ category: 'task', action: 'update', ...actorOf(user), task_id: task.task_id,
            summary: `Sửa nhiệm vụ ${task.task_id}: ${task.start_point} → ${task.destination}`,
            details: { start_point: task.start_point, destination: task.destination, weight_kg: task.weight_kg,
              deadline_at: task.deadline_at, business_impact: task.business_impact, priority: task.priority?.level ?? null } });
          return send(res, 200, { task });
        } catch (error) {
          if (error.status) {
            audit({ category: 'task', action: 'update', ...actorOf(user), status: 'failure', task_id: id,
              summary: `Sửa nhiệm vụ ${id} thất bại: ${error.message}`, details: {} });
            return send(res, error.status, { error: error.message });
          }
          throw error;
        }
      }

      // ---- Lịch sử hoạt động: member không xem được lịch sử đăng nhập/tài khoản ----
      if (req.method === 'GET' && url.pathname === '/api/history') {
        const allowed = Object.keys(activityLog.CATEGORIES).filter(name => user.role === 'admin' || name !== 'auth');
        return historyResponse(res, url, { store: activity, categories: activityLog.CATEGORIES, allowed });
      }
      // Lịch sử mô phỏng (kho riêng): quản trị viên xem mọi phiên, nhân viên chỉ xem phiên của mình.
      if (req.method === 'GET' && url.pathname === '/api/simulation-history') {
        const owner = user.role === 'admin' ? undefined : user.username;
        for (const incident of incidentStore.all()) {
          if (incident.fault_code === 'CARGO_DROPPED' && (!owner || incident.reporter === owner))
            simHistory.recordCargoIncident(incident);
        }
        return historyResponse(res, url, { store: simHistory, categories: simulationHistory.CATEGORIES,
          allowed: Object.keys(simulationHistory.CATEGORIES), owner,
          extraFilters: () => ({ sessions: simHistory.sessions({ owner }).slice(0, 100),
            runs: simHistory.runs({ owner, session_id: url.searchParams.get('session_id') || undefined }).slice(0, 500) }) });
      }

      if (req.method === 'GET' && url.pathname === '/api/agvs') {
        const search = String(url.searchParams.get('search') || '').trim().toLowerCase();
        const enabledFilter = url.searchParams.get('enabled');
        let agvs = loadAgvs();
        if (search) agvs = agvs.filter(agv => [agv.agv_id, agv.model, agv.manufacturer].some(value => String(value).toLowerCase().includes(search)));
        if (enabledFilter !== null) {
          const enabled = booleanValue(enabledFilter);
          if (enabled !== null) agvs = agvs.filter(agv => agv.enabled === enabled);
        }
        return send(res, 200, { agvs });
      }
      const agvDetail = url.pathname.match(/^\/api\/agvs\/([^/]+)$/);
      if (req.method === 'GET' && agvDetail) {
        const agv = findAgv(loadAgvs(), decodeURIComponent(agvDetail[1]));
        return agv ? send(res, 200, { agv }) : send(res, 404, { error: 'Không tìm thấy AGV.' });
      }

      if (req.method === 'GET' && url.pathname === '/api/warehouse/maps') return send(res, 200, { maps: warehouseStore.listMaps() });
      if (req.method === 'GET' && url.pathname === '/api/warehouse/maps/current') {
        const map = warehouseStore.loadCurrentMap(), validation = warehouseStore.validateMap(map);
        return send(res, 200, { map: validation.map, validation: { valid: validation.valid, errors: validation.errors, warnings: validation.warnings, stats: validation.stats, agv_reference_issues: warehouseStore.validateAgvReferences(validation.map, loadAgvs()) } });
      }
      const warehouseMapDetail = url.pathname.match(/^\/api\/warehouse\/maps\/([^/]+)$/);
      if (req.method === 'GET' && warehouseMapDetail) {
        const map = warehouseStore.loadMap(decodeURIComponent(warehouseMapDetail[1]));
        if (!map) return send(res, 404, { error: 'Không tìm thấy bản đồ kho.' });
        const validation = warehouseStore.validateMap(map);
        return send(res, 200, { map: validation.map, validation: { valid: validation.valid, errors: validation.errors, warnings: validation.warnings, stats: validation.stats, agv_reference_issues: warehouseStore.validateAgvReferences(validation.map, loadAgvs()) } });
      }
      if (req.method === 'POST' && url.pathname === '/api/warehouse/routes/estimate') {
        const body = await readBody(req), map = warehouseStore.loadCurrentMap();
        const agv = body.agv_id ? findAgv(loadAgvs(), body.agv_id) : null;
        if (body.agv_id && !agv) return send(res, 404, { error: 'Không tìm thấy AGV dùng để ước lượng.' });
        const result = warehouseStore.estimateRoute(map, body, agv);
        return send(res, result.ok ? 200 : 400, result);
      }

      if (user.role !== 'admin') return send(res, 403, { error: 'Bạn không có quyền thực hiện thao tác này.' });

      if (req.method === 'POST' && url.pathname === '/api/warehouse/maps/validate') {
        const validation = warehouseStore.validateMap(await readBody(req));
        return send(res, validation.valid ? 200 : 400, { valid: validation.valid, errors: validation.errors, warnings: validation.warnings, stats: validation.stats,
          task_impact: validation.valid ? waitingTaskMapImpact(validation.map) : null });
      }
      if (req.method === 'POST' && url.pathname === '/api/warehouse/maps') {
        const result = saveMapWithWaitingTasks(await readBody(req), 201);
        return send(res, result.status, result.data);
      }
      if (req.method === 'PUT' && warehouseMapDetail) {
        const id = decodeURIComponent(warehouseMapDetail[1]), input = await readBody(req);
        if (String(input.map_id || '').toLowerCase() !== id.toLowerCase()) return send(res, 400, { error: 'map_id trong dữ liệu không khớp URL.' });
        const result = saveMapWithWaitingTasks(input, 200);
        return send(res, result.status, result.data);
      }

      if (req.method === 'POST' && url.pathname === '/api/agvs') {
        const { agv, errors } = validateAgv(await readBody(req));
        if (errors.length) return send(res, 400, { error: 'Dữ liệu AGV chưa hợp lệ.', errors });
        const agvs = loadAgvs();
        if (findAgv(agvs, agv.agv_id)) return send(res, 409, { error: 'Mã AGV đã tồn tại.' });
        agvs.push(agv); saveAgvs(agvs);
        return send(res, 201, { agv });
      }
      const deferredDisable = url.pathname.match(/^\/api\/agvs\/([^/]+)\/disable-after-task$/);
      if (deferredDisable && ['POST', 'DELETE'].includes(req.method)) {
        const id = decodeURIComponent(deferredDisable[1]), agvs = loadAgvs(), agv = findAgv(agvs, id);
        if (!agv) return send(res, 404, { error: 'Không tìm thấy AGV.' });
        if (req.method === 'DELETE') {
          agv.disable_after_task = false;
          saveAgvs(agvs);
          return send(res, 200, { agv });
        }
        if (!agv.enabled) return send(res, 409, { error: 'AGV đã tạm ngưng.' });
        if (runningTaskAgvs().has(agv.agv_id)) {
          agv.disable_after_task = true;
          saveAgvs(agvs);
          audit({ category: 'agv', action: 'schedule_disable', ...actorOf(user), agv_id: agv.agv_id,
            summary: `${user.username} hẹn tạm ngưng ${agv.agv_id} sau nhiệm vụ hiện tại` });
          return send(res, 200, { agv, deferred: true });
        }
        agv.enabled = false; agv.disable_after_task = false; saveAgvs(agvs);
        return send(res, 200, { agv, deferred: false });
      }
      if (req.method === 'PUT' && agvDetail) {
        const id = decodeURIComponent(agvDetail[1]), agvs = loadAgvs(), index = agvs.findIndex(item => item.agv_id.toLowerCase() === id.toLowerCase());
        if (index < 0) return send(res, 404, { error: 'Không tìm thấy AGV.' });
        if (runningTaskAgvs().has(agvs[index].agv_id)) return send(res, 409, { error: 'AGV đang thực hiện nhiệm vụ; chưa thể sửa cấu hình.' });
        const input = await readBody(req);
        const { agv, errors } = validateAgv({ ...agvs[index], ...input,
          agv_id: agvs[index].agv_id, ...(input.enabled !== undefined ? { disable_after_task: false } : {}) });
        if (errors.length) return send(res, 400, { error: 'Dữ liệu AGV chưa hợp lệ.', errors });
        agvs[index] = agv; saveAgvs(agvs);
        return send(res, 200, { agv });
      }
      if (req.method === 'DELETE' && agvDetail) {
        const result = taskStore.withLock(() => {
          const agvs = loadAgvs(), agv = findAgv(agvs, decodeURIComponent(agvDetail[1]));
          if (!agv) return { status: 404, error: 'Không tìm thấy AGV.' };
          const blocker = agvDeleteBlocker(agv, agvs);
          if (blocker) return { status: 409, error: blocker };
          saveAgvs(agvs.filter(item => item !== agv), [...loadDeletedAgvs().filter(item => item.agv_id !== agv.agv_id),
            { ...agv, deleted_at: new Date().toISOString(), deleted_by: user.username }]);
          return { agv };
        });
        if (result.error) return send(res, result.status, { error: result.error });
        realtimeFeeder.sync();
        audit({ category: 'agv', action: 'delete', ...actorOf(user), agv_id: result.agv.agv_id,
          summary: `${user.username} xóa ${result.agv.agv_id} (${result.agv.model}) khỏi đội xe`, details: { model: result.agv.model } });
        return send(res, 200, { ok: true, agv_id: result.agv.agv_id });
      }
      if (req.method === 'POST' && url.pathname === '/api/agvs/import') {
        const body = await readBody(req), rows = Array.isArray(body.rows) ? body.rows : [];
        if (!rows.length) return send(res, 400, { error: 'File không có dữ liệu AGV.' });
        const lineOf = (row, index) => Number.isInteger(row?.__row_number) && row.__row_number >= 2 && row.__row_number <= 1_000_000 ? row.__row_number : index + 2;
        const checked = rows.map((row, index) => validateAgv(row, lineOf(row, index)));
        const errors = checked.flatMap(result => result.errors);
        const imported = checked.map(result => result.agv), ids = new Set();
        for (let index = 0; index < imported.length; index++) {
          const key = imported[index].agv_id.toLowerCase();
          if (key && ids.has(key)) errors.push(`Dòng ${lineOf(rows[index], index)}: agv_id bị trùng trong file.`);
          ids.add(key);
        }
        if (errors.length) return send(res, 400, { error: 'File AGV chưa hợp lệ.', errors,
          issues: errors.map(message => agvImportIssue(message, rows)) });
        const running = runningTaskAgvs();
        if (imported.some(agv => running.has(agv.agv_id))) return send(res, 409, { error: 'File chứa AGV đang thực hiện nhiệm vụ; chưa thể cập nhật cấu hình.' });
        const agvs = loadAgvs(); let created = 0, updated = 0;
        for (const agv of imported) {
          const index = agvs.findIndex(item => item.agv_id.toLowerCase() === agv.agv_id.toLowerCase());
          if (index >= 0) { agvs[index] = agv; updated++; }
          else { agvs.push(agv); created++; }
        }
        saveAgvs(agvs);
        return send(res, 200, { ok: true, created, updated, total: agvs.length });
      }

      if (req.method === 'GET' && url.pathname === '/api/members') return send(res, 200, { members: loadDb().pending.map(safeMember) });
      if (req.method === 'GET' && url.pathname === '/api/accounts') return send(res, 200, { accounts: loadDb().accounts.map(safeMember) });
      const remove = url.pathname.match(/^\/api\/accounts\/([^/]+)$/);
      if (req.method === 'PATCH' && remove) {
        const username = decodeURIComponent(remove[1]), body = await readBody(req), db = loadDb();
        const account = db.accounts.find(a => a.username.toLowerCase() === username.toLowerCase());
        if (!account) return send(res, 404, { error: 'Không tìm thấy tài khoản.' });
        if (body.role !== undefined && !['admin', 'member'].includes(body.role)) return send(res, 400, { error: 'Vai trò không hợp lệ.' });
        if (body.active !== undefined && typeof body.active !== 'boolean') return send(res, 400, { error: 'Trạng thái không hợp lệ.' });
        if (account.username === user.username && (body.active === false || body.role === 'member'))
          return send(res, 409, { error: 'Không thể tự khóa hoặc hạ quyền tài khoản đang dùng.' });
        const nextEmail = body.email === undefined ? null : String(body.email).trim().toLowerCase();
        const invalid = nextEmail && nextEmail !== String(account.email || '').toLowerCase() ? emailError(db, nextEmail, account) : null;
        if (invalid) return send(res, invalid.status, { error: invalid.error });
        if (body.password !== undefined && passwordError(String(body.password))) return send(res, 400, { error: passwordError(String(body.password)) });
        if (body.role !== undefined) account.role = body.role;
        if (body.active !== undefined) account.active = body.active;
        if (body.fullName !== undefined) account.fullName = String(body.fullName).trim();
        if (body.email !== undefined) account.email = String(body.email).trim().toLowerCase();
        if (body.phone !== undefined) account.phone = String(body.phone).trim();
        if (body.password !== undefined) {
          Object.assign(account, hashPassword(String(body.password)));
        }
        if (!account.fullName || !account.email && account.username !== 'phuong') return send(res, 400, { error: 'Thiếu họ tên hoặc email.' });
        if (body.active !== undefined || body.password !== undefined) { account.loginFailures = []; account.loginLockedUntil = null; }
        if (body.active === false || body.password !== undefined || body.email !== undefined) {
          account.resetTokenHash = null; account.resetTokenExpiresAt = null; account.resetRequestedAt = null;
        }
        saveDb(db); if (body.active === false || body.password !== undefined) revokeSessions(account.username);
        audit({ category: 'auth', action: 'update_account', ...actorOf(user), summary: `${user.username} cập nhật tài khoản ${account.username}`,
          details: { target: account.username, role: account.role, active: account.active !== false } });
        return send(res, 200, { account: safeMember(account) });
      }
      if (req.method === 'DELETE' && remove) {
        const username = decodeURIComponent(remove[1]), db = loadDb(), before = db.accounts.length;
        db.accounts = db.accounts.filter(a => !(a.username !== user.username && a.username.toLowerCase() === username.toLowerCase()));
        if (db.accounts.length === before) return send(res, 404, { error: 'Không tìm thấy tài khoản thành viên.' });
        saveDb(db);
        revokeSessions(username);
        audit({ category: 'auth', action: 'delete_account', ...actorOf(user), summary: `${user.username} xóa tài khoản thành viên ${username}`, details: { target: username } });
        return send(res, 200, { ok: true });
      }
      // Duyệt theo tên tài khoản, không theo vị trí: danh sách có thể đã đổi từ lúc quản trị viên mở trang.
      const approve = url.pathname.match(/^\/api\/members\/([^/]+)\/approve$/);
      if (req.method === 'POST' && approve) {
        const username = decodeURIComponent(approve[1]).toLowerCase(), db = loadDb();
        const index = db.pending.findIndex(item => item.username.toLowerCase() === username), member = db.pending[index];
        if (!member) return send(res, 404, { error: 'Yêu cầu này không còn trong danh sách chờ.' });
        db.pending.splice(index, 1); db.accounts.push({ fullName: member.fullName, username: member.username, phone: member.phone, email: member.email, salt: member.salt, hash: member.hash, role: 'member', createdAt: member.createdAt }); saveDb(db);
        audit({ category: 'auth', action: 'approve', ...actorOf(user), summary: `${user.username} duyệt tài khoản ${member.username} (${member.fullName})`,
          details: { target: member.username, full_name: member.fullName, email: member.email } });
        return send(res, 200, { ok: true });
      }
      const reject = url.pathname.match(/^\/api\/members\/([^/]+)\/reject$/);
      if (req.method === 'POST' && reject) {
        const reason = reasonText((await readBody(req)).reason), invalid = reasonError(reason, 'từ chối');
        if (invalid) return send(res, 400, { error: invalid });
        const username = decodeURIComponent(reject[1]).toLowerCase(), db = loadDb();
        const index = db.pending.findIndex(item => item.username.toLowerCase() === username), member = db.pending[index];
        if (!member) return send(res, 404, { error: 'Yêu cầu này không còn trong danh sách chờ.' });
        db.pending.splice(index, 1);
        db.rejected = [...(db.rejected || []), { username: member.username, email: member.email, salt: member.salt, hash: member.hash,
          reason: /[.!?…]$/.test(reason) ? reason : `${reason}.`, rejectedAt: new Date().toISOString(), rejectedBy: user.username }].slice(-REJECTED_KEEP);
        saveDb(db);
        audit({ category: 'auth', action: 'reject', ...actorOf(user), summary: `${user.username} từ chối đơn đăng ký ${member.username} (${member.fullName}): ${reason}`,
          details: { target: member.username, full_name: member.fullName, email: member.email, reason } });
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'Không tìm thấy API.' });
    }
    if (req.method === 'GET' && url.pathname === '/vendor/xlsx.full.min.js') {
      const filename = require.resolve('xlsx/dist/xlsx.full.min.js');
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      return fs.createReadStream(filename).pipe(res);
    }
    const requested = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const filename = path.resolve(PUBLIC_DIR, `.${requested}`);
    if (!filename.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(filename) || !fs.statSync(filename).isFile()) return send(res, 404, { error: 'Không tìm thấy tệp.' });
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml; charset=utf-8' };
    res.writeHead(200, { 'Content-Type': types[path.extname(filename)] || 'application/octet-stream' }); fs.createReadStream(filename).pipe(res);
  } catch (error) { if (!error.status) console.error(error); send(res, error.status || 500, { error: error.status ? error.message : 'Lỗi máy chủ.' }); }
}));
let feedErrorShown = false;
persistence.schedule(() => {
  const now = Date.now();
  for (const [id, sandbox] of sandboxes) if (now - sandbox.lastAccess > 30 * 60_000 &&
    ![...sessions.values()].some(session => session.sandbox_id === id)) sandboxes.delete(id);
}, 60_000);
persistence.schedule(() => {
  // advanceQueues chạy trước khi phát telemetry: xe nối việc không bị phát mẫu "đang về trạm".
  try { processPendingAgvDisables(); dispatcher.completeDueTasks(); dispatcher.advanceQueues(); realtimeFeeder.sync(); evaluateAlerts(); movementRecorder.checkConnections(); dispatcher.completeDueTasks(); processPendingAgvDisables(); dispatcher.autoTick(); simulationRuntime.tickClock(); feedErrorShown = false; }
  catch (error) { if (!feedErrorShown) console.error('Kênh telemetry/điều phối:', error.message); feedErrorShown = true; }
}, 1000);
persistence.schedule(() => {
  for (const sandbox of sandboxes.values()) {
    try { syncSandbox(sandbox, { background: true }); } catch (error) { console.error('Không đồng bộ được sự cố mô phỏng:', error.message); }
  }
}, 1000);
server.listen(PORT, process.env.AGV_HOST || undefined, () =>
  console.log(`AGV Fleet đang chạy tại http://${process.env.AGV_HOST || 'localhost'}:${PORT}`));
if (persistence.enabled) {
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    simulationRuntime.saveClock();
    const closed = new Promise(resolve => server.close(resolve));
    Promise.all([closed, persistence.stop()]).then(() => process.exit(0)).catch(error => {
      console.error('Không hoàn tất lưu dữ liệu khi dừng:', error.message);
      process.exit(1);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
