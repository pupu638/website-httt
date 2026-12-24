// Nhật ký hoạt động của hệ thống (append-only, mỗi dòng một bản ghi JSON).
// Nguồn ghi: đăng nhập/tài khoản, nhiệm vụ, di chuyển AGV (từ kênh D5) và ghép cặp.
// Chỉ phục vụ tra cứu: không module nghiệp vụ nào đọc lại nhật ký để ra quyết định.
const fs = require('./persistent-fs');
const path = require('node:path');

const FILE = process.env.AGV_ACTIVITY_FILE || path.resolve(__dirname, '../../data/history/activity.jsonl');

const CATEGORIES = {
  auth: 'Đăng nhập & tài khoản',
  task: 'Nhiệm vụ',
  movement: 'Di chuyển AGV',
  matching: 'Ghép cặp',
  incident: 'Sự cố AGV',
  agv: 'Quản lý AGV',
  alert: 'Cảnh báo an toàn'
};
// Giờ Việt Nam (UTC+7) để "theo ngày" và "theo ca" khớp với giờ làm việc thực tế, không phụ thuộc múi giờ máy chủ.
const UTC_OFFSET_MS = 7 * 3600000;
// Ca sáng 06:00–14:00, ca chiều 14:00–22:00. Phần còn lại (22:00–06:00) gọi là "ngoài ca" để không mất bản ghi.
const SHIFTS = {
  morning: { label: 'Ca sáng', from: 6, to: 14 },
  afternoon: { label: 'Ca chiều', from: 14, to: 22 },
  off: { label: 'Ngoài ca', from: 22, to: 6 }
};
const MAX_PAGE_SIZE = 5000;

function localParts(iso) {
  const shifted = new Date(Date.parse(iso) + UTC_OFFSET_MS);
  return { date: shifted.toISOString().slice(0, 10), hour: shifted.getUTCHours() };
}
function shiftOf(hour) {
  if (hour >= SHIFTS.morning.from && hour < SHIFTS.morning.to) return 'morning';
  if (hour >= SHIFTS.afternoon.from && hour < SHIFTS.afternoon.to) return 'afternoon';
  return 'off';
}

function createActivityLog({ file = FILE, now = () => new Date(), categories = CATEGORIES } = {}) {
  let entries = null;
  let counter = 0;

  function load() {
    if (entries) return entries;
    entries = [];
    if (!fs.existsSync(file)) return entries;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch { /* bỏ qua dòng hỏng, không làm mất phần còn lại */ }
    }
    return entries;
  }

  // Ghi nhật ký không bao giờ được làm hỏng thao tác nghiệp vụ, nên mọi lỗi đều bị nuốt (chỉ báo ra console).
  function record({ category, action, actor = null, actor_role = null, status = 'success', summary = '',
    agv_id = null, task_id = null, details = {}, session_id = null, owner = null }) {
    try {
      if (!categories[category]) throw new Error(`Dạng lịch sử không hợp lệ: ${category}`);
      const at = now().toISOString();
      const entry = { id: `${Date.parse(at).toString(36)}-${(counter++).toString(36)}`, at, category, action,
        status, actor, actor_role, agv_id, task_id, summary, details };
      // Chỉ nhật ký mô phỏng mới có phiên/chủ phiên; nhật ký thực tế giữ nguyên dạng bản ghi cũ.
      if (session_id) { entry.session_id = session_id; entry.owner = owner; }
      const cachedEntries = load();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
      cachedEntries.push(entry);
      return entry;
    } catch (error) {
      console.error('Không ghi được nhật ký hoạt động:', error.message);
      return null;
    }
  }

  // allowedCategories: giới hạn theo quyền người xem (member không được xem lịch sử tài khoản).
  function query({ category, from, to, shift, agv_id, status, q, session_id, history_run_id, owner, page = 1, pageSize = 50,
    allowedCategories = Object.keys(categories) } = {}) {
    const needle = String(q || '').trim().toLowerCase();
    const base = load().filter(entry => {
      if (!allowedCategories.includes(entry.category)) return false;
      const { date, hour } = localParts(entry.at);
      if (from && date < from) return false;
      if (to && date > to) return false;
      if (shift && shiftOf(hour) !== shift) return false;
      if (agv_id && String(entry.agv_id || '').toLowerCase() !== String(agv_id).toLowerCase()) return false;
      if (status && entry.status !== status) return false;
      if (session_id && entry.session_id !== session_id) return false;
      if (history_run_id && entry.details?.history_run_id !== history_run_id) return false;
      if (owner && entry.owner !== owner) return false;
      if (needle) {
        const haystack = [entry.summary, entry.actor, entry.agv_id, entry.task_id, entry.action, entry.session_id].join(' ').toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      return true;
    });
    const counts = Object.fromEntries(allowedCategories.map(name => [name, 0]));
    for (const entry of base) counts[entry.category]++;
    const filtered = category ? base.filter(entry => entry.category === category) : base;
    const actions = {}, hourly = Array(24).fill(0), shifts = { morning: 0, afternoon: 0, off: 0 };
    let failures = 0;
    for (const entry of filtered) {
      const key = `${entry.category}:${entry.action}${entry.status === 'failure' ? ':failure' : ''}`;
      actions[key] = (actions[key] || 0) + 1;
      const { hour } = localParts(entry.at);
      hourly[hour]++; shifts[shiftOf(hour)]++;
      if (entry.status === 'failure') failures++;
    }
    const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(pageSize)) || 50));
    const pages = Math.max(1, Math.ceil(filtered.length / size));
    const current = Math.min(pages, Math.max(1, Math.floor(Number(page)) || 1));
    // Bản ghi được thêm theo thời gian nên chỉ cần đảo ngược để mới nhất đứng đầu.
    const start = filtered.length - (current - 1) * size;
    const items = filtered.slice(Math.max(0, start - size), start).reverse();
    return { total: filtered.length, page: current, pages, page_size: size, items,
      summary: { counts, actions, hourly, shifts, failures } };
  }

  // Danh sách AGV từng xuất hiện trong nhật ký để dựng bộ lọc.
  function agvIds({ owner } = {}) {
    return [...new Set(load().filter(entry => !owner || entry.owner === owner)
      .map(entry => entry.agv_id).filter(Boolean))].sort();
  }
  // Bản ghi thô của một phiên (mới nhất đứng cuối), dùng để dựng tóm tắt phiên mô phỏng.
  function entriesOf(filter = () => true) { return load().filter(filter); }

  return { record, query, agvIds, entriesOf, categories, get file() { return file; } };
}

module.exports = { createActivityLog, CATEGORIES, SHIFTS, localParts, shiftOf, log: createActivityLog() };
