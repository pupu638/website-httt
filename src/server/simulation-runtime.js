const { performance } = require('node:perf_hooks');
const fs = require('./persistent-fs');
const path = require('node:path');
const persistence = require('./cloud-persistence');
const simulationStore = require('./simulation-store');
const dynamic = require('./dynamic-simulation');
const telemetryFields = require('./telemetry-fields');

let mode = 'paused';
let speed = 1;
let elapsedBeforeRunMs = 0;
let startedAtMonoMs = 0;
let cachedBase = null;
let cachedDataset = null;
let cachedKey = '';
let cachedRevision = -1;
let selectedScenario = null;
let confirmedFault = false;
let faultStage = null;
let faultRevision = 0;
// Đồng hồ chung được ghi ra đĩa để khởi động lại server không làm mất tiến độ. Chỉ bật khi chạy server thật.
let clockFile = null;
let clockSavedAt = 0;
// Bản chạy trên máy ghi mỗi giây; bản cloud ghi thưa hơn để không đẩy dữ liệu liên tục.
const CLOCK_SAVE_GAP_MS = persistence.enabled ? 5000 : 900;
// Mốc sự cố lấy từ manifest của kịch bản (giây AGV-02 gặp sự cố).
const faultMs = () => (Number(cachedBase?.manifest?.fault_at_s) || 40) * 1000;

function dataset(map, agvs) {
  const key = `${map.map_id}:${map.version}:${agvs.map(agv =>
    [agv.agv_id, agv.enabled, agv.charging_station_id, agv.battery_capacity_wh].join(':')).join(',')}`;
  if (!cachedBase || cachedKey !== key) {
    // Đổi đội xe hoặc bản đồ chỉ thay dữ liệu nền; đồng hồ chung chạy tiếp để không mất tiến độ nhiệm vụ.
    cachedBase = selectedScenario ? simulationStore.loadDataset(map, agvs, selectedScenario, { acceptSameGeometry: true })
      : simulationStore.loadFleetDataset(map, agvs);
    cachedKey = key;
    cachedRevision = -1;
  }
  const dispatches = dynamic.load();
  if (!cachedDataset || cachedRevision !== dispatches.revision) {
    let base = selectedScenario ? { ...cachedBase, manifest: { ...cachedBase.manifest, dispatch_revision: 0 },
      telemetry: cachedBase.telemetry.map(row => ({ ...row })),
      route_steps: cachedBase.route_steps.map(step => ({ ...step })), events: cachedBase.events.map(event => ({ ...event })) }
      : dynamic.apply(cachedBase, map, dispatches);
    if (selectedScenario && faultStage === 'closed') {
      for (const row of base.telemetry) if (row.agv_id === 'AGV-02' && row.elapsed_s * 1000 >= faultMs()) {
        Object.assign(row, { operating_state: 'idle', fault_code: null, task_id: null, task_phase: null,
          load_state: 'empty', payload_kg: 0, x_m: 106.304, y_m: 39.33,
          current_node_id: 'N-D2-ENTRY-01', current_edge_id: null, edge_progress: null,
          next_node_id: null, route_id: null, destination_node_id: null,
          route_remaining_m: null, route_eta_s: null, estimated_free_in_s: 0, speed_mps: 0 });
      }
      const own = { revision: dispatches.revision,
        records: dispatches.records.filter(record => record.run_id === base.manifest.run_id) };
      base = dynamic.apply(base, map, own);
    }
    cachedDataset = telemetryFields.enrich(base, agvs);
    cachedRevision = dispatches.revision;
  }
  return cachedDataset;
}

function elapsedMs(manifest) {
  const durationMs = selectedScenario && faultStage !== 'closed' ? faultMs() : manifest.duration_s * 1000;
  if (mode !== 'running') return Math.min(elapsedBeforeRunMs, durationMs);
  const elapsed = Math.min(durationMs, elapsedBeforeRunMs + (performance.now() - startedAtMonoMs) * speed);
  if (elapsed >= durationMs) {
    mode = selectedScenario ? 'paused' : 'finished'; elapsedBeforeRunMs = durationMs; startedAtMonoMs = 0;
  }
  return elapsed;
}

function current(map, agvs) {
  const data = dataset(map, agvs);
  const elapsed = elapsedMs(data.manifest);
  const sampleIndex = Math.min(Math.floor(elapsed / (data.manifest.sample_interval_s * 1000)),
    data.manifest.duration_s / data.manifest.sample_interval_s);
  const rowsByAgv = new Map();
  for (const row of data.telemetry) {
    if (row.seq === sampleIndex + 1) rowsByAgv.set(row.agv_id, row);
  }
  if (faultStage && faultStage !== 'closed' && selectedScenario) {
    const original = rowsByAgv.get('AGV-02');
    if (original) {
      const row = { ...original };
      if (['repairing', 'repaired'].includes(faultStage)) row.operating_state = 'maintenance';
      rowsByAgv.set('AGV-02', row);
    }
  }
  return {
    run_id: data.manifest.run_id, map_id: data.manifest.map_id, map_version: data.manifest.map_version,
    mode, speed, elapsed_ms: Math.round(elapsed), sample_elapsed_s: sampleIndex * data.manifest.sample_interval_s,
    sampled_at: new Date().toISOString(), interval_s: data.manifest.sample_interval_s,
    duration_s: data.manifest.duration_s, dispatch_revision: (data.manifest.dispatch_revision || 0) + faultRevision,
    agvs: [...rowsByAgv.values()],
  };
}

function rawElapsedMs() {
  return mode === 'running' ? elapsedBeforeRunMs + (performance.now() - startedAtMonoMs) * speed : elapsedBeforeRunMs;
}
function saveClock() {
  if (!clockFile || selectedScenario) return;
  fs.mkdirSync(path.dirname(clockFile), { recursive: true });
  const temporary = `${clockFile}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ mode, speed, elapsed_ms: Math.round(rawElapsedMs()),
    saved_at: new Date().toISOString() }), 'utf8');
  fs.renameSync(temporary, clockFile);
  clockSavedAt = performance.now();
}
// Gọi định kỳ khi đang chạy: nếu server bị tắt đột ngột thì đồng hồ chỉ lùi tối đa vài giây.
function tickClock() {
  if (mode === 'running' && performance.now() - clockSavedAt >= CLOCK_SAVE_GAP_MS) saveClock();
}
// Mở lại đồng hồ của lần chạy trước. completedDispatchIds: các lệnh mà kho nhiệm vụ đã ghi là hoàn thành.
// Dữ liệu cũ chưa có file đồng hồ thì lấy mốc muộn nhất chắc chắn đã xảy ra trong các lệnh đã lưu.
function restoreClock({ file = dynamic.FILE.replace(/\.json$/i, '') + '-clock.json', completedDispatchIds = [] } = {}) {
  clockFile = file;
  const done = new Set(completedDispatchIds);
  const known = Math.max(0, ...dynamic.load().records.flatMap(record => [record.started_elapsed_s,
    record.cancelled_elapsed_s, record.fault_cleared_elapsed_s,
    done.has(record.dispatch_id) && record.cancelled_elapsed_s == null ? record.completed_elapsed_s : 0]
    .map(Number).filter(Number.isFinite))) * 1000;
  let saved = null;
  try { if (fs.existsSync(clockFile)) saved = JSON.parse(fs.readFileSync(clockFile, 'utf8')); }
  catch (error) { console.error('Không đọc được đồng hồ mô phỏng đã lưu:', error.message); }
  const elapsed = Number(saved?.elapsed_ms);
  elapsedBeforeRunMs = Math.max(known, Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0);
  if ([1, 2, 4, 8].includes(saved?.speed)) speed = saved.speed;
  mode = ['running', 'finished'].includes(saved?.mode) ? saved.mode : 'paused';
  startedAtMonoMs = mode === 'running' ? performance.now() : 0;
}

function control(action, map, agvs, value) {
  const data = dataset(map, agvs);
  const elapsed = elapsedMs(data.manifest);
  if (faultStage && (action === 'reset' || (action === 'start' && faultStage !== 'closed')))
    throw new Error('Sự cố đang xử lý hoặc đã đóng; không thể phát lại từ đầu trong phiên này.');
  if (action === 'start') {
    if (mode === 'finished' && elapsedBeforeRunMs >= data.manifest.duration_s * 1000) {
      elapsedBeforeRunMs = 0; mode = 'paused';
    }
    if (selectedScenario && faultStage !== 'closed' && elapsed >= faultMs()) { elapsedBeforeRunMs = 0; mode = 'paused'; }
    if (mode !== 'running') { startedAtMonoMs = performance.now(); mode = 'running'; }
  } else if (action === 'pause') {
    elapsedBeforeRunMs = elapsed; startedAtMonoMs = 0;
    if (mode !== 'finished') mode = 'paused';
  } else if (action === 'reset') {
    elapsedBeforeRunMs = 0; startedAtMonoMs = 0; mode = 'paused';
  } else if (action === 'speed') {
    const next = Number(value);
    if (![1, 2, 4, 8].includes(next)) throw new Error('speed phải là 1, 2, 4 hoặc 8.');
    if (mode === 'running') { elapsedBeforeRunMs = elapsed; startedAtMonoMs = performance.now(); }
    speed = next;
  } else {
    throw new Error('action phải là start, pause, reset hoặc speed.');
  }
  saveClock();
  return current(map, agvs);
}

function playbackData(map, agvs) { return dataset(map, agvs); }
function selectScenario(id, map, agvs) {
  if (confirmedFault) throw new Error('AGV đang có sự cố đã xác nhận; chưa thể đổi kịch bản.');
  const allowed = new Set(['shelf_collision']);
  if (!allowed.has(id)) throw new Error('Kịch bản hiện chưa sẵn sàng để chạy.');
  const dir = require('node:path').resolve(__dirname, '..', '..', 'data', 'agv', 'fault-scenarios', `${id}-runtime`);
  selectedScenario = dir;
  confirmedFault = false; faultStage = null; faultRevision++;
  cachedBase = null; cachedDataset = null; cachedKey = ''; cachedRevision = -1;
  mode = 'paused'; elapsedBeforeRunMs = 0; startedAtMonoMs = 0;
  return current(map, agvs);
}
function clearScenario() { if (confirmedFault) throw new Error('AGV đang có sự cố đã xác nhận.'); selectedScenario = null; confirmedFault = false; faultStage = null; faultRevision++; cachedBase = null; cachedDataset = null; cachedKey = ''; cachedRevision = -1; mode = 'paused'; elapsedBeforeRunMs = 0; startedAtMonoMs = 0; }
function setIncidentStage(stage, map, agvs) {
  selectedScenario ||= require('node:path').resolve(__dirname, '..', '..', 'data', 'agv', 'fault-scenarios', 'shelf_collision-runtime');
  dataset(map, agvs);
  faultStage = stage; confirmedFault = stage !== 'closed'; faultRevision++;
  cachedRevision = -1;
  elapsedBeforeRunMs = faultMs(); startedAtMonoMs = 0; mode = 'paused';
  return current(map, agvs);
}
function confirmFault(map, agvs) { return setIncidentStage('confirmed', map, agvs); }
function projectedTasks(tasks, map, agvs, snapshot = current(map, agvs)) {
  return dynamic.projectTasks(tasks, snapshot.sample_elapsed_s, dynamic.load());
}
function prepareDispatches(pairs, tasks, agvs, map, snapshot) {
  const byTask = new Map(tasks.map(task => [task.task_id, task]));
  const byAgv = new Map(agvs.map(agv => [agv.agv_id, agv]));
  const bySample = new Map(snapshot.agvs.map(row => [row.agv_id, row]));
  return pairs.map(pair => dynamic.buildRecord({ pair, task: byTask.get(pair.task_id),
    agv: byAgv.get(pair.agv_id), sample: bySample.get(pair.agv_id), map,
    elapsedS: snapshot.sample_elapsed_s, runId: snapshot.run_id }));
}
function acknowledgeDispatches(records, snapshot) {
  const byAgv = new Map(snapshot.agvs.map(row => [row.agv_id, row]));
  return records.map(record => {
    const row = byAgv.get(record.agv_id);
    const accepted = Boolean(row && row.operating_state === 'idle' && !row.task_id && row.link_status !== 'lost'
      && record.run_id === snapshot.run_id && record.started_elapsed_s === snapshot.sample_elapsed_s);
    return { task_id: record.task_id, agv_id: record.agv_id, accepted,
      reason: accepted ? null : 'AGV không xác nhận nhận nhiệm vụ ở trạng thái hiện tại.' };
  });
}
function appendDispatches(records) {
  const existing = dynamic.load();
  const next = { revision: existing.revision + 1, records: [...existing.records, ...records] };
  dynamic.save(next);
  cachedRevision = -1; saveClock();
  return { previous: existing, current: next };
}
// Ghi đồng hồ cùng lúc với lệnh: mốc trong lệnh không bao giờ nằm sau đồng hồ khi mở lại.
function restoreDispatches(previous) { dynamic.save(previous); cachedRevision = -1; saveClock(); }
function replaceDispatches(next) { dynamic.save(next); cachedRevision = -1; saveClock(); }

module.exports = { current, control, restoreClock, tickClock, saveClock, playbackData, projectedTasks, prepareDispatches, acknowledgeDispatches,
  appendDispatches, restoreDispatches, replaceDispatches, selectScenario, clearScenario, confirmFault, setIncidentStage };
