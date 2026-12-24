// Quy đổi 2 dataset AGV public trong uploads/ sang file nhiệm vụ mà website import được.
// Chạy: node tools/convert_public_datasets.js [--date=2027-01-31] [--robot-day=2025-10-20]
//   --date       ngày đặt hạn hoàn thành (phải ở tương lai, nếu không mọi nhiệm vụ thành "Khẩn cấp")
//   --robot-day  ngày lấy nhiệm vụ của dataset robot fleet (mặc định: ngày nhiều nhiệm vụ nhất)
// Chỉ đọc thư mục goc/, chỉ ghi thư mục convert/.
const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('xlsx');

const UPLOADS = path.join(__dirname, '..', 'uploads');
const map = require('../data/warehouse/maps/warehouse-01.json');
const option = (name, fallback) => process.argv.find(arg => arg.startsWith(`--${name}=`))?.split('=')[1] || fallback;
const TARGET_DAY = option('date', '2027-01-31');
const ROBOT_DAY = option('robot-day', '2025-10-20');
for (const day of [TARGET_DAY, ROBOT_DAY]) if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`Ngày không hợp lệ: ${day}`);
const SLACK_MINUTES = 60;
const DAY = 86400000;

const HEADERS = ['task_id', 'start_point', 'start_node_id', 'start_x_m', 'start_y_m', 'destination', 'destination_node_id',
  'destination_x_m', 'destination_y_m', 'deadline_at', 'business_impact', 'cargo_type', 'weight_kg',
  'source_mission_id', 'source_vehicle', 'source_from', 'source_to', 'source_started_at'];

function readCsv(file) {
  const book = XLSX.read(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), { type: 'string', raw: true });
  return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { defval: '', raw: true });
}
const byKey = (rows, name) => new Map(rows.map(row => [row[name], row]));
const nodes = byKey(map.nodes, 'id');
const point = id => {
  const service = map.service_points.find(item => item.id === id);
  return { id, ...(({ x_m, y_m }) => ({ x_m, y_m }))(nodes.get(service.approach_node)), node: service.approach_node };
};
const SHELVES = map.service_points.filter(item => item.rack_id).map(item => point(item.id));
const DROPS = map.service_points.filter(item => /^D[12]-/.test(item.id) && !item.rack_id).map(item => point(item.id));
// Giờ trong dataset được hiểu là giờ địa phương; tính trên trục UTC để không phụ thuộc múi giờ của máy.
const instant = text => Date.parse(`${text.replace(' ', 'T')}Z`);
const pad = value => String(value).padStart(2, '0');
const local = ms => { const d = new Date(ms); return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
const shiftFrom = day => Date.parse(`${TARGET_DAY}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`);

function task({ id, from, to, started, planned = 0, shift, impact, cargo, weight, mission, vehicle, sourceFrom, sourceTo }) {
  return [id, from.id, from.node, from.x_m, from.y_m, to.id, to.node, to.x_m, to.y_m,
    local(instant(started) + shift + (planned + SLACK_MINUTES) * 60000), impact, cargo, weight,
    mission, vehicle, sourceFrom, sourceTo, started];
}
function writeCsv(file, rows) {
  const cell = value => /[",\r\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value);
  fs.writeFileSync(file, `\uFEFF${rows.map(row => row.map(cell).join(',')).join('\r\n')}\r\n`, 'utf8');
}
function writeBook(file, sheets) {
  const book = XLSX.utils.book_new();
  for (const [name, rows] of sheets) {
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    sheet['!cols'] = rows[0].map((_, column) => ({ wch: Math.min(60, Math.max(...rows.slice(0, 200).map(row => String(row[column] ?? '').length)) + 2) }));
    XLSX.utils.book_append_sheet(book, sheet, name);
  }
  XLSX.writeFile(book, file);
}
const nearest = (points, x, y) => points.reduce((best, item) =>
  Math.hypot(item.x_m - x, item.y_m - y) < Math.hypot(best.x_m - x, best.y_m - y) ? item : best);

function convertMissionLogs() {
  const root = path.join(UPLOADS, 'dataset_agv_path_mission_logs'), out = path.join(root, 'convert');
  const read = name => readCsv(path.join(root, 'goc', `${name}.csv`));
  const pickups = read('pickup_stations'), dropoffs = read('dropoff_stations');
  const vehicles = byKey(read('vehicles'), 'id'), missions = read('missions'), events = read('path_events');
  // Khối lượng và loại hàng KHÔNG có trong dataset gốc: giả định theo loại xe.
  const cargo = { 'tote carrier': ['Thùng tote', 30], 'pallet mover': ['Pallet', 200], tugger: ['Hàng kéo', 300] };

  // Trạm lấy hàng -> box kệ gần nhất còn trống, sau khi co giãn tọa độ gốc vào vùng kệ của D3.
  const all = [...pickups, ...dropoffs];
  const scaleX = 106.304 / Math.max(...all.map(row => +row.grid_x_m)), scaleY = 69.445 / Math.max(...all.map(row => +row.grid_y_m));
  const free = [...SHELVES], fromPoint = new Map(), toPoint = new Map();
  for (const row of pickups) {
    const chosen = nearest(free, row.grid_x_m * scaleX, row.grid_y_m * scaleY);
    free.splice(free.indexOf(chosen), 1); fromPoint.set(row.id, chosen);
  }
  // Sáu cửa xuất <-> sáu điểm giao theo thứ tự từ trên xuống; bàn đóng gói / khu trả hàng vào điểm giao gần nhất theo trục y.
  const drops = [...DROPS].sort((a, b) => b.y_m - a.y_m);
  dropoffs.filter(row => row.station_type === 'outbound dock door').sort((a, b) => b.grid_y_m - a.grid_y_m)
    .forEach((row, index) => toPoint.set(row.id, drops[index % drops.length]));
  for (const row of dropoffs) if (!toPoint.has(row.id) && row.station_type !== 'charging bay')
    toPoint.set(row.id, nearest(drops, drops[0].x_m, row.grid_y_m * scaleY));

  const pickupById = byKey(pickups, 'id'), dropById = byKey(dropoffs, 'id');
  const used = missions.filter(row => toPoint.has(row.dropoff_station_id)).sort((a, b) => a.started_at.localeCompare(b.started_at));
  const taskId = row => `WH-${String(row.id).padStart(3, '0')}`;
  const rows = used.map(row => {
    const vehicle = vehicles.get(row.vehicle_id), [cargoType, weight] = cargo[vehicle.model];
    return task({ id: taskId(row), from: fromPoint.get(row.pickup_station_id), to: toPoint.get(row.dropoff_station_id),
      started: row.started_at, shift: shiftFrom('2026-09-15'), impact: row.destination_type === 'outbound dock door' ? 'high' : 'normal',
      cargo: cargoType, weight, mission: row.id, vehicle: `${vehicle.vehicle_code} (${vehicle.model})`,
      sourceFrom: pickupById.get(row.pickup_station_id).station_code, sourceTo: dropById.get(row.dropoff_station_id).station_code });
  });
  const usedIds = new Set(used.map(row => row.id));
  const mapping = [['source_point', 'source_type', 'website_point', 'x_m', 'y_m'],
    ...pickups.map(row => [row, fromPoint.get(row.id)]).concat(dropoffs.map(row => [row, toPoint.get(row.id)]))
      .map(([row, to]) => [row.station_code, row.station_type, to?.id || '(bỏ qua: trạm sạc)', to?.x_m ?? '', to?.y_m ?? ''])];
  const incidents = [['task_id', 'source_event_type', 'source_occurred_at', 'wait_s'],
    ...events.filter(row => usedIds.has(row.mission_id)).sort((a, b) => a.occurred_at.localeCompare(b.occurred_at))
      .map(row => [`WH-${String(row.mission_id).padStart(3, '0')}`, row.event_type, row.occurred_at, +row.wait_s])];
  const notes = [['Mục', 'Nội dung'],
    ['Nguồn', 'https://databasesample.com/datasets/autonomous-warehouse-agv-path-and-mission-logs (CC0 1.0)'],
    ['Số nhiệm vụ', `${rows.length}/${missions.length}; bỏ ${missions.length - rows.length} chuyến đi sạc vì không phải giao hàng`],
    ['GIẢ ĐỊNH: weight_kg, cargo_type', 'Dataset gốc không có khối lượng. Gán theo loại xe: tote carrier 30 kg, pallet mover 200 kg, tugger 300 kg'],
    ['GIẢ ĐỊNH: business_impact', 'Hàng ra cửa xuất (outbound) = high, còn lại = normal'],
    ['GIẢ ĐỊNH: deadline_at', `Giờ bắt đầu gốc + ${SLACK_MINUTES} phút, dời sang ngày ${TARGET_DAY}`],
    ['requested_at', 'Để trống có chủ ý: website tự lấy thời điểm import'],
    ['Vị trí', 'Trạm gốc được ánh xạ sang điểm trên bản đồ D3, xem sheet Anh_xa_diem'],
    ['AGV', 'source_vehicle chỉ để truy vết; website tự ghép nhiệm vụ cho 5 AGV hiện có']];
  fs.mkdirSync(out, { recursive: true });
  writeCsv(path.join(out, 'agv_mission_logs_convert.csv'), [HEADERS, ...rows]);
  writeBook(path.join(out, 'agv_mission_logs_convert.xlsx'), [['Tasks', [HEADERS, ...rows]], ['Anh_xa_diem', mapping], ['Su_kien_goc', incidents], ['Ghi_chu', notes]]);
  console.log(`Mission logs: ${rows.length} nhiệm vụ`);
}

function convertRobotFleet() {
  const root = path.join(UPLOADS, 'dataset_synthetic_robot_fleet'), out = path.join(root, 'convert');
  const read = name => readCsv(path.join(root, 'goc', 'synthetic-robot-fleet-dataset', 'data', 'raw', `${name}.csv`));
  const routes = byKey(read('ROTAS'), 'rota_id'), robots = byKey(read('ROBOS'), 'robo_id'), models = byKey(read('MODELOS_ROBO'), 'modelo_id');
  const missions = read('MISSOES');
  // Dataset không có tọa độ, chỉ có 14 khu. Mỗi khu có một box kệ cố định (khi lấy hàng) và một điểm giao cố định (khi giao).
  const sectors = {
    S01: ['Khu nhận hàng', 'A-01', 'D1-01'], S02: ['Phân loại A', 'A-04', 'D1-02'], S03: ['Phân loại B', 'A-07', 'D1-03'],
    S04: ['Kho hàng nhẹ', 'B-02', 'D2-01'], S05: ['Kho hàng nặng', 'B-05', 'D2-02'], S06: ['Lấy hàng A', 'C-01', 'D2-03'],
    S07: ['Lấy hàng B', 'C-04', 'D1-01'], S08: ['Đóng gói', 'C-07', 'D1-02'], S09: ['Kiểm tra chất lượng', 'D-02', 'D1-03'],
    S10: ['Xuất hàng', 'D-05', 'D2-01'], S12: ['Bảo trì', 'E-01', 'D2-02'], S13: ['Hành lang ngoài', 'E-04', 'D2-03'],
    S14: ['Hàng trả về', 'E-07', 'D1-01'] };
  const usable = missions.filter(row => {
    const route = routes.get(row.rota_id);
    return sectors[route.setor_origem_id] && sectors[route.setor_destino_id] && Number(row.carga_kg) > 0;
  }).sort((a, b) => a.data_hora_inicio.localeCompare(b.data_hora_inicio));
  const toRows = (list, shift) => list.map(row => {
    const route = routes.get(row.rota_id), from = sectors[route.setor_origem_id], to = sectors[route.setor_destino_id];
    return task({ id: `RF-${row.missao_id}`, from: point(from[1]), to: point(to[2]), started: row.data_hora_inicio,
      planned: Number(row.tempo_previsto_min), shift, impact: route.setor_destino_id === 'S10' ? 'high' : 'normal',
      cargo: `Hàng từ ${from[0]}`, weight: Number(row.carga_kg), mission: row.missao_id,
      vehicle: `${row.robo_id} (${models.get(robots.get(row.robo_id).modelo_id).nome_modelo})`,
      sourceFrom: route.setor_origem_id, sourceTo: route.setor_destino_id });
  });
  const picked = usable.filter(row => row.data_hora_inicio.startsWith(ROBOT_DAY));
  if (!picked.length) throw new Error(`Không có nhiệm vụ nào trong ngày ${ROBOT_DAY}.`);
  const rows = toRows(picked, shiftFrom(ROBOT_DAY));
  const mapping = [['source_sector', 'ten_khu', 'diem_lay_hang', 'diem_giao_hang'],
    ...Object.entries(sectors).map(([id, values]) => [id, ...values]), ['S11', 'Khu sạc', '(bỏ qua)', '(bỏ qua)']];
  const notes = [['Mục', 'Nội dung'],
    ['Nguồn', 'https://github.com/SisouDev/synthetic-robot-fleet-dataset'],
    ['Tác giả và giấy phép', 'Maria Karolina Silva de Souza, Synthetic Mobile Robot Fleet Dataset for Logistics Operations v1.0.0. CC BY-NC 4.0 (https://creativecommons.org/licenses/by-nc/4.0/): phi thương mại, phải ghi nguồn. Dữ liệu ở đây đã được chỉnh sửa.'],
    ['File này', `${rows.length} nhiệm vụ của ngày ${ROBOT_DAY}. Website chỉ nhận tối đa 1000 nhiệm vụ mỗi lần`],
    ['File đầy đủ', `robot_fleet_convert_day_du.csv: ${usable.length}/${missions.length} nhiệm vụ, giữ ngày gốc nên chỉ để tham khảo. Đã bỏ chuyến đi/đến khu sạc và chuyến 0 kg`],
    ['weight_kg', 'Lấy nguyên từ carga_kg của dataset gốc'],
    ['GIẢ ĐỊNH: business_impact', 'Hàng đến khu xuất hàng (S10) = high, còn lại = normal'],
    ['GIẢ ĐỊNH: deadline_at', `Giờ bắt đầu gốc + thời gian dự kiến gốc + ${SLACK_MINUTES} phút, dời sang ngày ${TARGET_DAY}`],
    ['GIẢ ĐỊNH: vị trí', 'Dataset gốc không có tọa độ. Mỗi khu được gán một điểm trên bản đồ D3, xem sheet Anh_xa_diem'],
    ['requested_at', 'Để trống có chủ ý: website tự lấy thời điểm import'],
    ['AGV', 'source_vehicle chỉ để truy vết; website tự ghép nhiệm vụ cho 5 AGV hiện có']];
  fs.mkdirSync(out, { recursive: true });
  writeCsv(path.join(out, 'robot_fleet_convert.csv'), [HEADERS, ...rows]);
  writeCsv(path.join(out, 'robot_fleet_convert_day_du.csv'), [HEADERS, ...toRows(usable, 0)]);
  writeBook(path.join(out, 'robot_fleet_convert.xlsx'), [['Tasks', [HEADERS, ...rows]], ['Anh_xa_diem', mapping], ['Ghi_chu', notes]]);
  console.log(`Robot fleet: ${rows.length} nhiệm vụ để import, ${usable.length} nhiệm vụ đầy đủ`);
}

convertMissionLogs();
convertRobotFleet();
