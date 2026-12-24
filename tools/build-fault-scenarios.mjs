import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import XLSX from 'xlsx';
import geometry from '../src/server/alert-geometry.js';
import warehouseStore from '../src/server/warehouse-store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const inputDir = path.join(root, 'data', 'agv', 'simulation-demo');
const outputDir = path.join(root, 'data', 'agv', 'fault-scenarios');
const readJsonl = async name => (await fs.readFile(path.join(inputDir, name), 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
const manifest = JSON.parse(await fs.readFile(path.join(inputDir, 'manifest.json'), 'utf8'));
const telemetryBase = await readJsonl('telemetry.jsonl');
const eventsBase = await readJsonl('events.jsonl');
const routesBase = await readJsonl('route_steps.jsonl');
// Sự cố xảy ra 30 giây sau khi AGV-02 lấy xong hàng tại D-03 (luôn trên E-015, sát kệ D).
const loaded = eventsBase.find(row => row.agv_id === 'AGV-02' && row.event_type === 'loading_completed');
const FAULT_S = loaded ? loaded.elapsed_s + 30 : NaN;
const faultAt = telemetryBase.find(row => row.agv_id === 'AGV-02' && row.elapsed_s === FAULT_S);
const parked = telemetryBase.find(row => row.agv_id === 'AGV-04' && row.elapsed_s === 0);
if (telemetryBase.length !== 1505 || !faultAt || faultAt.load_state !== 'loaded' || faultAt.task_phase !== 'to_dropoff') {
  throw new Error(`Dữ liệu mẫu không còn đúng mốc AGV-02 đã lấy hàng ở giây ${FAULT_S}.`);
}

const scenarios = [
  { id: 'shelf_collision', label: 'AGV va vào kệ', code: 'SHELF_COLLISION', severity: 'high',
    description: 'AGV-02 va vào kệ khi đang chở 120 kg; dừng khẩn cấp tại E-015, giữ nguyên hàng để kiểm tra.' },
  { id: 'battery_depleted', label: 'AGV hết pin giữa chừng', code: 'BATTERY_DEPLETED', severity: 'high',
    description: 'AGV-02 hết pin giữa tuyến giao hàng; dừng tại E-015 và chờ cứu hộ hoặc thay pin.' },
  { id: 'cargo_dropped', label: 'Hàng bị rớt, AGV dừng', code: 'CARGO_DROPPED', severity: 'high',
    description: 'Hàng 120 kg rơi khỏi AGV-02; xe dừng tại E-015, hàng cần được kiểm tra và thu hồi.' },
  { id: 'person_collision', label: 'AGV va vào người', code: 'PERSON_COLLISION', severity: 'critical',
    description: 'Phát hiện va chạm với người tại E-015; AGV-02 dừng khẩn cấp và chờ nhân viên xác minh an toàn.' }
];

function excelColumn(index) {
  let value = index + 1, name = '';
  while (value) { value--; name = String.fromCharCode(65 + value % 26) + name; value = Math.floor(value / 26); }
  return name;
}

// Không có @oai/artifact-tool (máy thường không cài) thì xuất Excel bằng SheetJS, không định dạng màu.
const artifactTool = await import('@oai/artifact-tool').catch(() => null);
function createWorkbook() {
  if (artifactTool) return artifactTool.Workbook.create();
  const book = XLSX.utils.book_new();
  return { sheetjs: book, recalculate() {} };
}
async function saveWorkbook(workbook, output) {
  if (!workbook.sheetjs) return (await artifactTool.SpreadsheetFile.exportXlsx(workbook)).save(output);
  XLSX.writeFile(workbook.sheetjs, output);
}

function writeSheet(workbook, name, headers, rows) {
  if (workbook.sheetjs) {
    const aoa = [headers, ...rows.map(row => headers.map(key => {
      const value = row[key] ?? null;
      return value !== null && ['timestamp', 'received_at', 'planned_at'].includes(key)
        ? Date.parse(value) / 86400000 + 25569 : value;
    }))];
    XLSX.utils.book_append_sheet(workbook.sheetjs, XLSX.utils.aoa_to_sheet(aoa), name);
    return null;
  }
  const sheet = workbook.worksheets.add(name);
  sheet.showGridLines = false;
  const end = excelColumn(headers.length - 1);
  const width = `${end}${rows.length + 1}`;
  sheet.getRange(`A1:${end}1`).values = [headers];
  // Smaller writes keep the authoring runtime bounded for 1,505 × 39 cells.
  for (let start = 0; start < rows.length; start += 100) {
    const batch = rows.slice(start, start + 100).map(row => headers.map(key => {
      const value = row[key] ?? null;
      return value !== null && ['timestamp', 'received_at', 'planned_at'].includes(key)
        ? Date.parse(value) / 86400000 + 25569 : value;
    }));
    sheet.getRange(`A${start + 2}:${end}${start + batch.length + 1}`).values = batch;
  }
  sheet.getRange(`A1:${width}`).format.font = { name: 'Helvetica Neue', size: 10 };
  sheet.getRange(`A1:${end}1`).format.fill = '#24415C';
  sheet.getRange(`A1:${end}1`).format.font = { name: 'Helvetica Neue', size: 10, bold: true, color: '#FFFFFF' };
  sheet.getRange(`A1:${end}1`).format.rowHeight = 28;
  sheet.getRange(`A:${end}`).format.columnWidth = 18;
  for (const [index, header] of headers.entries()) {
    if (['timestamp', 'received_at', 'planned_at'].includes(header)) {
      const letter = excelColumn(index);
      sheet.getRange(`${letter}2:${letter}${rows.length + 1}`).format.numberFormat = 'yyyy-mm-dd hh:mm:ss';
      sheet.getRange(`${letter}:${letter}`).format.columnWidth = 23;
    }
  }
  sheet.freezePanes.freezeRows(1);
  return sheet;
}

const selected = process.argv[2];
if (selected && !scenarios.some(item => item.id === selected)) throw new Error('Kịch bản không hợp lệ.');
await fs.mkdir(outputDir, { recursive: true });
for (const scenario of scenarios) {
  if (selected && scenario.id !== selected) continue;
  const runId = `SIM-FAULT-${scenario.id.toUpperCase()}`;
  const rackId = scenario.id === 'shelf_collision' ? 'RACK-D' : null;
  let impact = faultAt;
  if (rackId) {
    const map = warehouseStore.loadCurrentMap();
    if (map.map_id !== manifest.map_id || map.version !== manifest.map_version)
      throw new Error('Bản đồ hiện tại không khớp với dữ liệu mô phỏng.');
    const book = XLSX.readFile(path.join(root, 'data', 'agv', 'agvs.xlsx'));
    const agv = XLSX.utils.sheet_to_json(book.Sheets.AGVs).find(item => item.agv_id === faultAt.agv_id);
    impact = geometry.eastRackContact(faultAt, agv, map.racks.find(item => item.id === rackId));
  }
  const { x_m: faultX, y_m: faultY } = impact;
  const previous = telemetryBase.find(row => row.agv_id === faultAt.agv_id &&
    row.elapsed_s === faultAt.elapsed_s - manifest.sample_interval_s);
  const distance = rackId ? Number((previous.distance_traveled_m +
    Math.hypot(faultX - previous.x_m, faultY - previous.y_m)).toFixed(3)) : faultAt.distance_traveled_m;
  const telemetry = telemetryBase.map(original => {
    const row = { ...original, run_id: runId };
    if (row.agv_id === 'AGV-01' && row.link_status !== 'ok') {
      row.link_status = 'ok';
      row.received_at = new Date(Date.parse(row.timestamp) + row.latency_ms).toISOString();
    }
    if (row.agv_id === 'AGV-04') {
      Object.assign(row, {
        x_m: parked.x_m, y_m: parked.y_m, heading_deg: parked.heading_deg,
        current_node_id: parked.current_node_id, current_edge_id: null, edge_progress: null,
        next_node_id: null, speed_mps: 0, distance_traveled_m: 0,
        battery_soc_pct: parked.battery_soc_pct, battery_energy_wh: parked.battery_energy_wh,
        battery_voltage_v: parked.battery_voltage_v, battery_current_a: 0,
        battery_temp_c: parked.battery_temp_c, operating_state: 'idle', fault_code: null,
        task_id: null, task_phase: null, load_state: 'empty', payload_kg: 0,
        estimated_free_in_s: 0, route_id: null, route_version: 0,
        destination_node_id: null, route_remaining_m: null, route_eta_s: null
      });
    }
    if (row.agv_id === 'AGV-02' && row.elapsed_s >= FAULT_S) {
      Object.assign(row, {
        x_m: faultX, y_m: faultY, heading_deg: faultAt.heading_deg,
        current_node_id: faultAt.current_node_id, current_edge_id: faultAt.current_edge_id,
        edge_progress: faultAt.edge_progress, next_node_id: faultAt.next_node_id,
        speed_mps: 0, distance_traveled_m: distance,
        battery_soc_pct: scenario.id === 'battery_depleted' ? 0 : faultAt.battery_soc_pct,
        battery_energy_wh: scenario.id === 'battery_depleted' ? 0 : faultAt.battery_energy_wh,
        battery_voltage_v: scenario.id === 'battery_depleted' ? 0 : faultAt.battery_voltage_v,
        battery_current_a: 0, battery_temp_c: faultAt.battery_temp_c,
        operating_state: 'fault', fault_code: scenario.code, task_id: faultAt.task_id,
        task_phase: 'to_dropoff', load_state: scenario.id === 'cargo_dropped' ? 'empty' : 'loaded',
        payload_kg: scenario.id === 'cargo_dropped' ? 0 : faultAt.payload_kg,
        estimated_free_in_s: null, route_id: null, destination_node_id: null,
        route_remaining_m: null, route_eta_s: null
      });
    }
    return row;
  });
  const events = eventsBase.filter(row => row.agv_id !== 'AGV-04'
    && !(row.agv_id === 'AGV-02' && row.elapsed_s >= FAULT_S)
    && !['link_lost', 'link_restored'].includes(row.event_type))
    .map(row => ({ ...row, run_id: runId }));
  events.push({ event_id: `${runId}-001`, run_id: runId, timestamp: faultAt.timestamp,
    elapsed_s: FAULT_S, agv_id: 'AGV-02', task_id: faultAt.task_id,
    route_id: faultAt.route_id, event_type: 'fault_detected', reason_code: scenario.code });
  events.push({ event_id: `${runId}-002`, run_id: runId, timestamp: faultAt.timestamp,
    elapsed_s: FAULT_S, agv_id: 'AGV-02', task_id: faultAt.task_id,
    route_id: faultAt.route_id, event_type: 'task_interrupted', reason_code: scenario.code });
  events.sort((a, b) => a.elapsed_s - b.elapsed_s || a.event_id.localeCompare(b.event_id));
  // AGV-02 dừng vì sự cố nên không còn tuyến nào được lập sau thời điểm đó.
  const routes = routesBase.filter(row => row.agv_id !== 'AGV-04' &&
    !(row.agv_id === 'AGV-02' && Date.parse(row.planned_at) > Date.parse(faultAt.timestamp)))
    .map(row => ({ ...row, run_id: runId }));
  const runtimeDir = path.join(outputDir, `${scenario.id}-runtime`);
  await fs.mkdir(runtimeDir, { recursive: true });
  await fs.writeFile(path.join(runtimeDir, 'manifest.json'), JSON.stringify({ ...manifest, run_id: runId,
    fault_at_s: FAULT_S, fault_agv_id: 'AGV-02', fault_edge_id: faultAt.current_edge_id,
    ...(rackId ? { collision_rack_id: rackId } : {}),
    telemetry_rows: telemetry.length, event_rows: events.length, route_step_rows: routes.length,
    scenario_tasks: manifest.scenario_tasks.filter(task => task.agv_id !== 'AGV-04') }, null, 2));
  for (const [name, rows] of [['telemetry.jsonl', telemetry], ['events.jsonl', events], ['route_steps.jsonl', routes]])
    await fs.writeFile(path.join(runtimeDir, name), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const workbook = createWorkbook();
  writeSheet(workbook, 'Scenario', ['field', 'value'], [
    { field: 'scenario_id', value: scenario.id }, { field: 'name', value: scenario.label },
    { field: 'description', value: scenario.description }, { field: 'run_id', value: runId },
    { field: 'source', value: 'data/agv/simulation-demo' }, { field: 'agv_id', value: 'AGV-02' },
    { field: 'task_id', value: 'SIM-TASK-102' }, { field: 'fault_at_s', value: FAULT_S },
    { field: 'fault_edge_id', value: faultAt.current_edge_id },
    { field: 'fault_x_m', value: faultX }, { field: 'fault_y_m', value: faultY },
    { field: 'fault_code', value: scenario.code }, { field: 'severity', value: scenario.severity },
    { field: 'telemetry_data_rows', value: telemetry.length },
    { field: 'status', value: 'dataset_only_not_executable' }
  ]);
  writeSheet(workbook, 'Telemetry', manifest.telemetry_columns, telemetry);
  writeSheet(workbook, 'Events', Object.keys(events[0]), events);
  writeSheet(workbook, 'Route_steps', Object.keys(routes[0]), routes);
  writeSheet(workbook, 'Incident', ['run_id', 'agv_id', 'task_id', 'elapsed_s', 'timestamp', 'fault_code',
    'severity', 'edge_id', 'x_m', 'y_m', 'payload_kg_before', 'payload_kg_after', 'status', 'task_status'], [{
    run_id: runId, agv_id: 'AGV-02', task_id: 'SIM-TASK-102', elapsed_s: FAULT_S,
    timestamp: faultAt.timestamp, fault_code: scenario.code, severity: scenario.severity,
    edge_id: faultAt.current_edge_id, x_m: faultX, y_m: faultY,
    payload_kg_before: 120, payload_kg_after: scenario.id === 'cargo_dropped' ? 0 : 120,
    status: 'pending_factory_confirmation', task_status: 'interrupted_awaiting_reassignment'
  }]);
  workbook.recalculate();
  const output = path.join(outputDir, `${scenario.id}.xlsx`);
  await saveWorkbook(workbook, output);
  await fs.rm(`${output}.inspect.ndjson`, { force: true });
  console.log(`${scenario.id}: ${telemetry.length} telemetry, ${events.length} events, ${routes.length} route steps`);
}
