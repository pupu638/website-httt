// Tạo file Excel 10 nhiệm vụ mẫu để thử luồng: upload -> ưu tiên -> ghép cặp theo đợt (5 xe, 10 nhiệm vụ).
// Thời điểm tạo/hạn chót tính theo giờ hiện tại nên mức ưu tiên luôn đa dạng. Chạy: node tools/make_demo_tasks.js
const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('xlsx');

const OUTPUT = path.join(__dirname, '..', 'uploads', 'tasks', 'demo-10-nhiem-vu.xlsx');
const minute = Math.floor(Date.now() / 60000) * 60000;
const pad = value => String(value).padStart(2, '0');
const local = instant => {
  const d = new Date(instant + 7 * 3600000);
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};
const tasks = [
  ['DEMO-01', 'A-01', 'D1-01', 100, 10, 'normal', 'Linh kiện khẩn'],
  ['DEMO-02', 'B-04', 'D2-01', 120, 1440, 'critical', 'Vật tư dây chuyền'],
  ['DEMO-03', 'C-02', 'D1-02', 80, 25, 'normal', 'Thùng phụ tùng'],
  ['DEMO-04', 'D-03', 'D2-02', 150, 1440, 'high', 'Bán thành phẩm'],
  ['DEMO-05', 'E-01', 'D1-03', 50, 180, 'normal', 'Bao bì'],
  ['DEMO-06', 'A-05', 'D2-03', 60, 2880, 'normal', 'Vật tư tiêu hao'],
  ['DEMO-07', 'E-05', 'D2-01', 90, 60, 'high', 'Linh kiện'],
  ['DEMO-08', 'B-02', 'D1-01', 70, 240, 'normal', 'Phụ kiện'],
  ['DEMO-09', 'C-06', 'D2-02', 110, 2880, 'normal', 'Nguyên liệu'],
  ['DEMO-10', 'D-06', 'D1-02', 130, 120, 'high', 'Thành phẩm'],
];
const headers = ['task_id', 'start_point', 'destination', 'requested_at', 'deadline_at', 'business_impact', 'cargo_type', 'weight_kg', 'handling_minutes'];
const rows = tasks.map(([id, from, to, weight, deadline, impact, cargo]) =>
  [id, from, to, local(minute - 15 * 60000), local(minute + deadline * 60000), impact, cargo, weight, 5]);
const sheet = XLSX.utils.aoa_to_sheet([headers, ...rows]);
sheet['!cols'] = headers.map(name => ({ wch: Math.max(14, name.length + 2) }));
const book = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(book, sheet, 'Tasks');
fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
XLSX.writeFile(book, OUTPUT);
console.log(`Đã tạo ${OUTPUT} (${rows.length} nhiệm vụ)`);
