const fs = require('./persistent-fs');
const path = require('node:path');
const { LOAD_SECONDS, UNLOAD_SECONDS } = require('./task-timing');

const FILE = process.env.AGV_TASKS_FILE || path.resolve(__dirname, '../../data/tasks/active/tasks.json');
const HIGH_DEADLINE_MINUTES = 30;
const HIGH_WAIT_MINUTES = 60;

function key(value) {
  return String(value ?? '').trim().toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}
function fields(source) {
  return Object.fromEntries(Object.entries(source || {}).map(([name, value]) => [key(name), value]));
}
function field(row, names) {
  for (const name of names) if (row[name] !== undefined && String(row[name]).trim() !== '') return String(row[name]).trim();
  return '';
}
function parseDate(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const local = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  let input = text;
  if (local) {
    const [, day, month, year, hour, minute, second = '00'] = local;
    input = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T${hour.padStart(2, '0')}:${minute}:${second}+07:00`;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(input)) return null;
  const calendar = input.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
  const [, year, month, day, hour, minute, second = '00'] = calendar;
  const maxDay = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  if (+month < 1 || +month > 12 || +day < 1 || +day > maxDay || +hour > 23 || +minute > 59 || +second > 59) return null;
  const timestamp = Date.parse(input);
  if (!Number.isFinite(timestamp)) return null;
  if (local) {
    const bangkok = new Date(timestamp + 7 * 3600000).toISOString().slice(0, 19);
    if (bangkok !== input.slice(0, 19)) return null;
  }
  return new Date(timestamp).toISOString();
}
function impactValue(value) {
  const normalized = key(value || 'normal');
  if (['normal', 'binh_thuong', 'thap', 'low'].includes(normalized)) return 'normal';
  if (['high', 'cao'].includes(normalized)) return 'high';
  if (['critical', 'khan_cap', 'nghiem_trong', 'rat_cao'].includes(normalized)) return 'critical';
  return null;
}
function isHeld(row) {
  const flag = key(field(row, ['hold_status', 'is_held', 'blocked', 'status', 'trang_thai']));
  return ['blocked', 'paused', 'hold', 'on_hold', 'bi_hoan', 'bi_hoan_chua_duoc_nhan', 'tam_hoan', 'hoan', 'true', 'yes', '1'].includes(flag);
}
function location(map, input) {
  const cleaned = String(input || '').trim();
  const shelf = key(cleaned).match(/^(?:ke|rack)_([a-e])_(?:box|o|bay)_(\d{1,2})$/);
  const id = shelf ? `${shelf[1].toUpperCase()}-${shelf[2].padStart(2, '0')}` : cleaned.toUpperCase();
  const nodeById = new Map((map.nodes || []).map(node => [node.id.toUpperCase(), node]));
  const point = (map.service_points || []).find(item => item.id.toUpperCase() === id);
  const station = (map.stations || []).find(item => item.id.toUpperCase() === id);
  const dock = (map.docks || []).find(item => item.id.toUpperCase() === id);
  const node = nodeById.get((point?.approach_node || station?.node_id || dock?.handoff_node || dock?.node_id || id).toUpperCase());
  return node ? { point_id: point?.id || station?.id || dock?.id || node.id, node_id: node.id, x_m: node.x_m, y_m: node.y_m } : null;
}
function priority(task, now = Date.now()) {
  const held = task.hold_active && !task.assigned_agv;
  if (held) return { level: 'Bị hoãn - chưa được nhận', reason: 'Nhiệm vụ đang bị hoãn và chưa có AGV tiếp nhận.' };
  const deadlineMinutes = (Date.parse(task.deadline_at) - now) / 60000;
  const waitedMinutes = (now - Date.parse(task.requested_at)) / 60000;
  if (deadlineMinutes <= 0 || task.business_impact === 'critical')
    return { level: 'Khẩn cấp', reason: deadlineMinutes <= 0 ? 'Đã đến hoặc quá hạn.' : 'Ảnh hưởng vận hành nghiêm trọng.' };
  if (deadlineMinutes <= HIGH_DEADLINE_MINUTES || task.business_impact === 'high' || waitedMinutes >= HIGH_WAIT_MINUTES)
    return { level: 'Cao', reason: deadlineMinutes <= HIGH_DEADLINE_MINUTES ? 'Còn không quá 30 phút đến hạn.' : task.business_impact === 'high' ? 'Ảnh hưởng vận hành cao.' : 'Đã chờ ít nhất 60 phút.' };
  return { level: 'Bình thường', reason: 'Còn thời gian trước hạn và không có ảnh hưởng cao.' };
}
// overdueAllowed (tuỳ chọn): hàm (task_id, deadline) cho biết hạn đã qua có được giữ lại không.
// Bỏ trống thì không kiểm tra: phần Mô phỏng nhập lại file cũ để diễn tập.
function importRows(rows, map, now = Date.now(), { overdueAllowed = null } = {}) {
  const errors = [], seen = new Set(), tasks = [];
  if (!Array.isArray(rows) || !rows.length) return { tasks, errors: ['File không có nhiệm vụ.'] };
  if (rows.length > 1000) return { tasks, errors: ['Mỗi lần chỉ nhập tối đa 1000 nhiệm vụ.'] };
  for (let index = 0; index < rows.length; index++) {
    const row = fields(rows[index]), line = index + 2;
    const taskId = field(row, ['task_id', 'ma_nhiem_vu', 'ma_task']);
    const startInput = field(row, ['start_point', 'diem_bat_dau', 'diem_xuat_phat']);
    const endInput = field(row, ['destination', 'diem_den', 'dich_den']);
    const deadline = parseDate(field(row, ['deadline_at', 'deadline', 'han_hoan_thanh']));
    const requestedText = field(row, ['requested_at', 'created_at', 'thoi_diem_tao']);
    const requested = requestedText ? parseDate(requestedText) : new Date(now).toISOString();
    const impact = impactValue(field(row, ['business_impact', 'muc_anh_huong', 'incident_severity']));
    const start = location(map, startInput), end = location(map, endInput);
    if (!taskId) errors.push(`Dòng ${line}: thiếu task_id.`);
    if (taskId && seen.has(taskId.toLowerCase())) errors.push(`Dòng ${line}: task_id trùng trong file.`);
    seen.add(taskId.toLowerCase());
    if (!start) errors.push(`Dòng ${line}: start_point "${startInput}" không có node trên bản đồ D3.`);
    if (!end) errors.push(`Dòng ${line}: destination "${endInput}" không có node trên bản đồ D3.`);
    if (!deadline) errors.push(`Dòng ${line}: deadline_at phải có ngày và giờ (ISO kèm múi giờ hoặc DD/MM/YYYY HH:mm theo giờ Bangkok).`);
    if (start && end && start.node_id === end.node_id) errors.push(`Dòng ${line}: điểm lấy và điểm giao trùng nhau (${startInput}).`);
    if (overdueAllowed && deadline && Date.parse(deadline) <= now && !overdueAllowed(taskId, deadline))
      errors.push(`Dòng ${line}: hạn hoàn thành (deadline_at) đã qua, hãy chọn thời điểm sau hiện tại.`);
    if (!requested) errors.push(`Dòng ${line}: requested_at không hợp lệ.`);
    if (requested && Date.parse(requested) > now + 60000) errors.push(`Dòng ${line}: requested_at không được ở tương lai.`);
    if (!impact) errors.push(`Dòng ${line}: business_impact phải là normal, high hoặc critical.`);
    const checkLocation = (prefix, point) => {
      if (!point) return;
      const nodeId = field(row, [`${prefix}_node_id`]);
      const x = field(row, [`${prefix}_x_m`]), y = field(row, [`${prefix}_y_m`]);
      if (nodeId && nodeId.toUpperCase() !== point.node_id.toUpperCase()) errors.push(`Dòng ${line}: ${prefix}_node_id không khớp D3.`);
      const numericX = Number(x.replace(',', '.')), numericY = Number(y.replace(',', '.'));
      if (x && (!Number.isFinite(numericX) || Math.abs(numericX - point.x_m) > 0.001)) errors.push(`Dòng ${line}: ${prefix}_x_m không khớp D3.`);
      if (y && (!Number.isFinite(numericY) || Math.abs(numericY - point.y_m) > 0.001)) errors.push(`Dòng ${line}: ${prefix}_y_m không khớp D3.`);
    };
    checkLocation('start', start); checkLocation('destination', end);
    const weightText = field(row, ['weight_kg', 'khoi_luong_kg']);
    const weight = weightText ? Number(weightText.replace(',', '.')) : null;
    if (!weightText || !Number.isFinite(weight) || weight <= 0) errors.push(`Dòng ${line}: weight_kg là bắt buộc và phải lớn hơn 0 kg.`);
    if (!taskId || !start || !end || !deadline || !requested || !impact || !weightText || !Number.isFinite(weight) || weight <= 0) continue;
    const hold = isHeld(row);
    const task = {
      task_id: taskId, start_point: start.point_id, start_node_id: start.node_id, start_x_m: start.x_m, start_y_m: start.y_m,
      destination: end.point_id, destination_node_id: end.node_id, destination_x_m: end.x_m, destination_y_m: end.y_m,
      map_id: map.map_id, map_version: map.version, requested_at: requested, deadline_at: deadline,
      business_impact: impact, cargo_type: field(row, ['cargo_type', 'loai_hang']), weight_kg: weight,
      loading_seconds: LOAD_SECONDS, unloading_seconds: UNLOAD_SECONDS,
      handling_minutes: (LOAD_SECONDS + UNLOAD_SECONDS) / 60,
      hold_active: hold, blocked_reason: field(row, ['blocked_reason', 'ly_do_hoan']),
      assigned_agv: null, status: null, progress_percent: null, distance_m: null,
      imported_at: new Date(now).toISOString()
    };
    task.priority = priority(task, now);
    tasks.push(task);
  }
  return { tasks, errors };
}
function loadTasks(now = Date.now()) {
  if (!fs.existsSync(FILE)) return [];
  const tasks = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  return tasks.map(task => {
    // Nhiệm vụ chưa giao dùng quy định hiện tại, kể cả khi được nhập trước lần đổi thời gian dỡ hàng.
    const current = !task.assigned_agv && !['Hoàn thành', 'Đã hủy'].includes(task.status)
      ? { ...task, loading_seconds: LOAD_SECONDS, unloading_seconds: UNLOAD_SECONDS,
        handling_minutes: (LOAD_SECONDS + UNLOAD_SECONDS) / 60 }
      : task;
    return { ...current, priority: priority(current, now) };
  });
}
function saveTasks(tasks) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const temporary = `${FILE}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(tasks, null, 2), 'utf8');
  fs.renameSync(temporary, FILE);
}
function isLocked(task) {
  return Boolean(task.assigned_agv) || Boolean(task.status && !['pending', 'queued', 'chờ phân công', 'đã nhập'].includes(String(task.status).toLowerCase()));
}
// Nhiệm vụ được hoãn bằng nút Hoãn chỉ được bỏ hoãn bằng nút Bỏ hoãn: sửa hoặc nhập lại file không tự gỡ.
function keepHold(existing, next) {
  if (!existing.hold_active || !existing.held_at || next.hold_active) return next;
  const { hold_active, blocked_reason, held_at, held_by } = existing;
  return { ...next, hold_active, blocked_reason, held_at, held_by };
}
function mergeImported(existing, imported) {
  const merged = [...existing], positions = new Map(existing.map((task, index) => [task.task_id.toLowerCase(), index]));
  let created = 0, updated = 0, preserved = 0;
  for (const task of imported) {
    const index = positions.get(task.task_id.toLowerCase());
    if (index === undefined) { positions.set(task.task_id.toLowerCase(), merged.length); merged.push(task); created++; }
    else if (isLocked(merged[index])) preserved++;
    else {
      const replacement = { ...keepHold(merged[index], task), requested_at: merged[index].requested_at || task.requested_at,
        imported_at: merged[index].imported_at || task.imported_at };
      replacement.priority = priority(replacement);
      merged[index] = replacement; updated++;
    }
  }
  return { tasks: merged, created, updated, preserved };
}
function withLock(action) {
  const lockFile = path.join(path.dirname(FILE), '.tasks.lock');
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  let handle;
  try { handle = fs.openSync(lockFile, 'wx'); }
  catch (error) { if (error.code === 'EEXIST') throw Object.assign(new Error('Dữ liệu nhiệm vụ đang được cập nhật. Hãy thử lại.'), { status: 409 }); throw error; }
  try { return action(); }
  finally { fs.closeSync(handle); fs.unlinkSync(lockFile); }
}
module.exports = { importRows, loadTasks, saveTasks, priority, parseDate, location, isLocked, keepHold, mergeImported, withLock };
