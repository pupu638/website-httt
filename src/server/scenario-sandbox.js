const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const simulationStore = require('./simulation-store');
const telemetryFields = require('./telemetry-fields');
const warehouseStore = require('./warehouse-store');
const alertSimulationTasks = require('./alert-simulation-tasks');
const { createAlertService } = require('./agv-alerts');
const { confirmedCargoDrop } = require('./simulation-fault-confirmation');
const { planDetour, detourRow, replanSecond, findRoute } = require('./sandbox-detour');
const TOW_S = 60; // thời gian kéo xe khi đường thông; va kệ có thể phải chờ tuyến an toàn
const BRING_S = 60; // hết pin: thời gian nhân viên mang pin từ trạm ra chỗ xe
const SERVICE_REMIND_S = 240; // giây mô phỏng sau khi pin tới nơi mà chưa ghi đã lắp thì nhắc
const NO_SWAP = { dispatched_s: null, arrives_s: null, services: [] };
const DRIFT_S = 10; // va kệ: số giây xe lệch dần khỏi tuyến trước khi chạm kệ
const { rematch, planMission, planResume, missionRow } = require('./sandbox-mission');
const basicScenario = require('./sandbox-basic');
const shelfScenario = require('./sandbox-shelf');
const trafficBoundary = require('./traffic-boundary');
const RECOVER_AFTER_S = 3; // rớt hàng: thời gian nhân viên xếp lại hàng sau khi gửi biên bản
// Rớt hàng, nhánh forklift: sau khi kéo xe về trạm, xe nâng từ Dock 2 ra lấy hàng rồi chở về điểm giao.
const FORKLIFT_OUT_S = 30, FORKLIFT_LOAD_S = 10, FORKLIFT_BACK_S = 30;
const RECOVERABLE = ['shelf_collision']; // xe phải được kéo về trạm; hết pin thì thay pin ngay tại chỗ
const REPORTABLE = ['shelf_collision', 'battery_depleted']; // chưa ai gửi biên bản thì nhắc
const REMIND_AFTER_S = 60, ESCALATE_AFTER_S = 180; // giây mô phỏng chờ biên bản trước khi nhắc / báo quản trị viên
// Rớt hàng: cũng 3 giây sau khi gửi sự cố, nhưng nhân viên kho xếp hàng lên lại ngay trên AGV và xe chạy tiếp.
const RESUMABLE = ['cargo_dropped'];
const REQUEUE_REASONS = { shelf_collision: 'AGV thực hiện gặp sự cố va kệ' };

const ROOT = path.resolve(__dirname, '../../data/agv');
const TYPES = { basic: path.join(ROOT, 'simulation-demo'),
  shelf_collision: path.join(ROOT, 'fault-scenarios', 'shelf_collision-runtime'),
  battery_depleted: path.join(ROOT, 'fault-scenarios', 'battery_depleted-runtime'),
  cargo_dropped: path.join(ROOT, 'fault-scenarios', 'cargo_dropped-runtime') };
const SCENARIO_NAMES = { basic: 'Vận chuyển cơ bản', shelf_collision: 'AGV va vào kệ',
  battery_depleted: 'AGV hết pin giữa chừng', cargo_dropped: 'AGV rớt hàng giữa đường' };
const ALERT_LABELS = { opened: 'Cảnh báo mới', acknowledged: 'Đã được xem', cleared: 'Hết cảnh báo',
  linked: 'Gắn với sự cố' };
const STOP_REASONS = { paused: 'Người dùng tạm dừng', reset: 'Đặt lại phiên', finished: 'Chạy hết dữ liệu',
  auto_paused: 'Tự dừng do sự cố' };
const rounded = value => Math.round(value * 1000) / 1000;

// history: nơi ghi lịch sử MÔ PHỎNG (tách khỏi lịch sử thực tế). Không truyền thì phiên không ghi gì.
function createSandbox({ map, agvs, owner, id = crypto.randomUUID(), now = () => performance.now(), history = null }) {
  let kind = 'basic', data, samples, routes, mode = 'paused', elapsedBeforeMs = 0,
    startedMono = 0, speed = 1, stage = null, zoneConfirmed = false, releaseOffsets = new Map(),
    firstBlockedEntry = new Map(), faultEdgeId = null, faultS = 40, lastAccess = Date.now();
  // Cảnh báo của riêng phiên: tính từ dữ liệu của phiên, không dùng kênh D5 và không ghi alerts.json thật.
  let simTasks = [], alertEpoch = 0, lastEvalMs = null, evalSampleS = 0, quiet = false,
    startedLogged = false, wasMode = 'paused', motorLogged = false;
  const routeSeen = new Map(), heldSeen = new Set(), assessedSeen = new Set();
  const eventSeen = new Set(), awaitingMovement = new Map();
  // Đường vòng của xe có tuyến đi qua đoạn phong tỏa: agv_id -> kế hoạch (ok=false nếu không có đường, xe phải chờ).
  const detours = new Map();
  function clearDetours() {
    for (const plan of detours.values()) if (plan.route_id) routes?.delete(plan.route_id);
    detours.clear();
  }
  let historyRunId = null, lastPositionSample = null;
  // Người dùng đã xóa nhiệm vụ của phiên: đội xe đứng tại trạm cho tới khi đặt lại hoặc nạp kịch bản khác.
  let tasksCleared = false;
  let importedPlan = null;
  const hasDispatchFrames = () => isShelf() || isSwap() || importedPlan !== null;
  // Hồ sơ đang chờ xử lý thì khóa đặt lại / đổi kịch bản; đã đóng hoặc báo cáo bị từ chối thì không.
  const incidentOpen = () => Boolean(stage) && !['closed', 'rejected'].includes(stage);
  let lastPositionStage = null, lastCheckpoint = null;
  let droppedCargo = null, cargoBeforeDrop = null, cargoRecovered = false, agvClearance = null;
  // Va kệ: recovery = { recorded_s, recover_s, logged }; reassignment = kết quả ghép lại + chuyến của AGV mới.
  let recovery = null, reassignment = null, resume = null;
  // Va kệ: giây quản trị viên mở lại đường (trước khi xe lỗi được sửa xong).
  let reopenedS = null;
  // Va kệ: giây mở khóa AGV lỗi; bản gốc của dataset, lần dựng hiện tại và các dòng lịch sử đã ghi.
  let releaseS = null, shelfBase = null, shelf = null, shelfKey = '';
  const shelfLogged = new Set();
  const isShelf = () => kind === 'shelf_collision';
  // Hết pin: giờ nhân viên mang pin ra, giờ tới nơi và các lần lắp pin; bản gốc dataset của kịch bản.
  let swapState = null, swapBase = null;
  const isSwap = () => kind === 'battery_depleted';
  // Vị trí từng mẫu 2 giây gần nhất, để giao diện trượt xe theo đúng tuyến khi tua nhanh.
  const trail = [], TRAIL_LIMIT = 64;
  function clearRecovery() {
    reopenedS = null; swapState = null; releaseS = null;
    for (const route of reassignment?.mission?.routes || []) routes?.delete(route.route_id);
    for (const route of resume?.mission?.routes || []) routes?.delete(route.route_id);
    recovery = null; reassignment = null; resume = null;
  }
  const activeMission = () => (reassignment?.mission?.ok ? reassignment.mission : null) || (resume?.mission?.ok ? resume.mission : null);
  function makeRecovery(recordedS, logged = false, { handling, assessment } = {}) {
    const interval = data.manifest.sample_interval_s;
    const forklift = kind === 'cargo_dropped' && handling === 'forklift';
    return { recorded_s: Math.round(recordedS * 1000) / 1000,
      recover_s: Math.ceil((recordedS + (RECOVERABLE.includes(kind) || forklift ? TOW_S : RECOVER_AFTER_S)) / interval) * interval, logged,
      cargo: kind === 'shelf_collision' ? 'intact' : forklift ? assessment || 'intact' : null, replacement_s: null, match_logged: logged,
      ...(forklift ? { handling: 'forklift' } : {}) };
  }
  // Rớt hàng, người báo chọn forklift: xe lỗi về trạm (không xếp hàng lại), đường mở khi xe nâng đã đưa hàng đi hết.
  const isForklift = () => kind === 'cargo_dropped' && recovery?.handling === 'forklift';
  function forkliftTimes() {
    const interval = data.manifest.sample_interval_s, up = value => Math.ceil(value / interval) * interval;
    const arrives_s = up(recovery.recover_s + FORKLIFT_OUT_S), pickup_s = up(arrives_s + FORKLIFT_LOAD_S);
    return { returned_s: recovery.recover_s, arrives_s, pickup_s, dock_s: up(pickup_s + FORKLIFT_BACK_S) };
  }
  // Giây ghép lại nhiệm vụ: ngay khi xe về trạm; hàng hư hỏng thì phải chờ có hàng thay.
  const dispatchSecond = () => (recovery.cargo !== 'damaged' ? recovery.recover_s
    : recovery.replacement_s === null ? null : Math.max(recovery.recover_s, recovery.replacement_s));
  const faultedAgvId = () => data.telemetry.find(row => row.fault_code)?.agv_id || 'AGV-02';
  function stationOf(agvId) {
    const vehicle = agvs.find(item => item.agv_id === agvId);
    const nodeId = (map.stations || []).find(station => station.id === vehicle?.charging_station_id)?.node_id;
    return map.nodes.find(node => node.id === nodeId) || null;
  }

  function record(entry) {
    if (quiet || !history) return;
    return history.record({ session_id: id, owner, actor: owner, actor_role: 'simulation', ...entry,
      details: { history_run_id: historyRunId, ...entry.details } });
  }
  const alertService = createAlertService({ file: null, onEvent(type, alert) {
    record({ category: 'alert', action: type, actor: type === 'acknowledged' ? alert.acknowledged_by : null,
      agv_id: alert.agv_ids?.[0] || null, task_id: alert.task_id || null,
      summary: `${ALERT_LABELS[type] || type}: ${alert.title}`,
      details: { ...alert.details, alert_id: alert.id, key: alert.key, started_at: alert.started_at,
        type: alert.type, severity: alert.severity,
        title: alert.title, agv_ids: alert.agv_ids, rack_id: alert.rack_id || null, scenario: kind,
        sample_elapsed_s: evalSampleS, incident_id: alert.incident_id || null,
        clear_reason: alert.clear_reason || null, acknowledged_by: alert.acknowledged_by || null,
        acknowledged_at: alert.acknowledged_at || null, cleared_at: alert.cleared_at || null } });
  } });

  // Kịch bản Cơ bản: bản gốc để dựng lại khi lỗi động cơ được xử lý, và giây xử lý.
  let basicBase = null, motorResolved = null;
  function indexData() {
    samples = new Map(); routes = new Map();
    for (const row of data.telemetry) { const at = samples.get(row.elapsed_s) || []; at.push(row); samples.set(row.elapsed_s, at); }
    for (const step of data.route_steps) { const steps = routes.get(step.route_id) || []; steps.push(step); routes.set(step.route_id, steps); }
  }
  function buildBasic(resolved) {
    motorResolved = resolved;
    if (importedPlan) {
      shelf = shelfScenario.build({ map, agvs, ...importedInput() });
      data = shelf.data;
    } else {
      data = basicScenario.build({ map, agvs, base: basicBase, resolvedS: resolved?.s ?? null });
    }
    simTasks = alertSimulationTasks.fromDataset(data);
    indexData();
  }
  // Danh sách tự nhập: đội xe đứng tại trạm, ghép đầu và việc giữ chỗ đúng như kế hoạch đã duyệt.
  function importedInput() {
    const first = basicBase.telemetry.filter(row => row.elapsed_s === 0).map(row => {
      const station = stationOf(row.agv_id);
      return { ...row, x_m: station.x_m, y_m: station.y_m, current_node_id: station.id,
        current_edge_id: null, edge_progress: null, next_node_id: null, heading_deg: 90,
        operating_state: 'idle', task_id: null, task_phase: null, fault_code: null, speed_mps: 0,
        payload_kg: 0, load_state: 'empty', route_id: null };
    });
    const queued = new Map((importedPlan.result.queue || []).map(entry => [entry.task_id, entry]));
    const tasks = importedPlan.tasks.map(task => queued.has(task.task_id) ? { ...task,
      queued_agv: queued.get(task.task_id).agv_id, queued_order: queued.get(task.task_id).order } : task);
    return { importedTasks: tasks, initialPairs: importedPlan.result.pairs,
      base: { ...basicBase, telemetry: first, events: [], route_steps: [], manifest: { ...basicBase.manifest,
        start_at: new Date(importedPlan.imported_at).toISOString(), duration_s: 0, link_loss: {},
        collision_rack_id: null, fault_at_s: null } } };
  }
  // Hết pin: cùng bộ điều phối với va kệ; xe đứng tại chỗ tới khi được thay pin và chạy thử đạt.
  function buildSwap() {
    const key = JSON.stringify([swapState, releaseS, importedPlan?.revision ?? null]);
    if (key === shelfKey) return;
    const source = importedPlan ? importedInput() : { base: { ...swapBase, events: [], route_steps: [],
      manifest: { ...swapBase.manifest, duration_s: 0, collision_rack_id: null, fault_at_s: null } } };
    shelf = shelfScenario.build({ map, agvs, inputs: { releaseS }, swap: swapState || NO_SWAP, ...source });
    shelfKey = key;
    faultS = shelf.faultS; faultEdgeId = shelf.faultEdgeId; towPath = null;
    data = shelf.data;
    simTasks = alertSimulationTasks.fromDataset(data);
    indexData();
  }
  // Va kệ: dựng lại cả phiên từ các mốc đã ghi nhận; thao tác ở giây s không làm đổi gì trước giây s.
  function buildShelf() {
    const inputs = { recordedS: recovery?.recorded_s ?? null,
      recoverS: recovery ? makeRecovery(recovery.recorded_s).recover_s : null,
      cargo: recovery?.cargo ?? 'intact', replacementS: recovery?.replacement_s ?? null, reopenS: reopenedS, releaseS };
    const key = JSON.stringify(inputs);
    if (key === shelfKey) return;
    shelfKey = key;
    shelf = shelfScenario.build({ map, agvs, base: shelfBase, faultS, faultEdgeId, inputs, towPose, towGeometry });
    if (recovery) recovery.recover_s = shelf.recoveredS;
    data = shelf.data;
    simTasks = alertSimulationTasks.fromDataset(data);
    indexData();
  }
  function resolveMotorFault(actor, note) {
    const snapshot = current(), fault = basicScenario.FAULT;
    if (kind !== 'basic' || importedPlan || motorResolved || snapshot.feed.sample_elapsed_s < fault.at_s)
      throw Object.assign(new Error('Không có lỗi động cơ đang chờ xử lý.'), { status: 409 });
    const interval = data.manifest.sample_interval_s;
    buildBasic({ s: snapshot.feed.sample_elapsed_s + interval, by: actor, note: String(note || '').slice(0, 500) });
    record({ category: 'incident', action: 'motor_fault_resolved', actor, agv_id: fault.agv_id,
      summary: `${actor} xác nhận đã xử lý lỗi động cơ ${fault.agv_id}; xe chạy tiếp`,
      details: { scenario: kind, sample_elapsed_s: snapshot.feed.sample_elapsed_s, fault_code: fault.code, note: motorResolved.note } });
    keepRunning();
    return current();
  }

  // Va kệ: các mẫu ngay trước va chạm lệch dần theo phương vuông góc với hướng đi, tới đúng điểm chạm.
  let drift = new Map();
  function addDrift() {
    const interval = data.manifest.sample_interval_s;
    const rows = data.telemetry.filter(row => row.agv_id === 'AGV-02' && row.elapsed_s <= faultS);
    const at = second => rows.find(row => row.elapsed_s === second);
    const hit = at(faultS), last = at(faultS - interval), before = at(faultS - 2 * interval);
    const length = Math.hypot(last.x_m - before.x_m, last.y_m - before.y_m) || 1;
    const nx = -(last.y_m - before.y_m) / length, ny = (last.x_m - before.x_m) / length;
    const side = (hit.x_m - last.x_m) * nx + (hit.y_m - last.y_m) * ny;
    for (const row of rows) {
      const share = (row.elapsed_s - (faultS - DRIFT_S)) / DRIFT_S;
      if (share <= 0 || row.elapsed_s >= faultS) continue;
      row.x_m = rounded(row.x_m + nx * side * share); row.y_m = rounded(row.y_m + ny * side * share);
      drift.set(row.elapsed_s, rounded(Math.abs(side * share)));
    }
  }
  // Va kệ: trong lúc kéo xe, AGV lỗi đi dần theo đường về trạm.
  let towPath = null;
  function towGeometry(from, station) {
    if (!towPath) {
      const edge = map.edges.find(item => item.id === from.current_edge_id);
      const open = { ...map, edges: map.edges.map(item => ({ ...item, direction: 'bidirectional' })) };
      const vehicle = agvs.find(item => item.agv_id === from.agv_id);
      const options = [edge?.from, edge?.to].filter(Boolean)
        .map(node => findRoute(open, { from: node, to: station.id, payload_kg: 0, blocked_edges: [] }, vehicle).plan)
        .filter(plan => plan.ok);
      const nodes = new Map(map.nodes.map(node => [node.id, node]));
      const line = plan => [from, ...plan.node_path.map(id => nodes.get(id))];
      const size = points => points.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x_m - points[i].x_m, p.y_m - points[i].y_m), 0);
      const points = options.map(line).sort((a, b) => size(a) - size(b))[0] || [from, station];
      towPath = { points, length: size(points) };
    }
    return towPath;
  }
  // Xe nâng (người lái) đi từ điểm giao tới chỗ hàng, được đi ngược chiều.
  let forkPath = null;
  function forkliftPose(share) {
    if (!forkPath) {
      const dock = map.nodes.find(node => node.id === interruptedTask()?.to) || map.nodes.find(node => node.id === 'D2-01');
      const edge = map.edges.find(item => item.id === droppedCargo.edge_id);
      const open = { ...map, edges: map.edges.map(item => ({ ...item, direction: 'bidirectional' })) };
      const nodes = new Map(map.nodes.map(node => [node.id, node]));
      const size = points => points.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x_m - points[i].x_m, p.y_m - points[i].y_m), 0);
      const options = [edge?.from, edge?.to].filter(Boolean).map(node => findRoute(open,
        { from: dock.id, to: node, payload_kg: 0, blocked_edges: [] }, agvs.find(item => item.agv_id === droppedCargo.agv_id)).plan)
        .filter(plan => plan.ok).map(plan => [...plan.node_path.map(id => nodes.get(id)), droppedCargo]);
      const points = options.sort((a, b) => size(a) - size(b))[0] || [dock, droppedCargo];
      forkPath = { points, length: size(points) };
    }
    return pointAlong(forkPath, share);
  }
  function towPose(from, station, share) {
    towGeometry(from, station);
    return pointAlong(towPath, share) || { x_m: station.x_m, y_m: station.y_m, speed_mps: 0 };
  }
  function pointAlong(path, share) {
    let left = path.length * share;
    const { points } = path;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], step = Math.hypot(b.x_m - a.x_m, b.y_m - a.y_m);
      if (left <= step || i === points.length - 1) {
        const ratio = step ? Math.min(1, left / step) : 1;
        return { x_m: rounded(a.x_m + (b.x_m - a.x_m) * ratio), y_m: rounded(a.y_m + (b.y_m - a.y_m) * ratio),
          heading_deg: (360 - Math.atan2(b.y_m - a.y_m, b.x_m - a.x_m) * 180 / Math.PI) % 360,
          speed_mps: rounded(path.length / TOW_S) };
      }
      left -= step;
    }
    return null;
  }

  function load(type) {
    if (!TYPES[type]) throw Object.assign(new Error('Kịch bản chưa được hỗ trợ.'), { status: 400 });
    kind = type; drift = new Map(); towPath = null; forkPath = null; tasksCleared = false; importedPlan = null;
    const base = simulationStore.loadDataset(map, agvs, TYPES[type], { acceptSameGeometry: true });
    // Mốc sự cố của AGV-02 nằm trong manifest của dataset (AGV xuất phát từ trạm nên không còn là giây 40).
    faultS = Number(base.manifest.fault_at_s) || 40;
    data = telemetryFields.enrich({ ...base,
      telemetry: base.telemetry.map(row => ({ ...row })),
      route_steps: base.route_steps.map(step => ({ ...step })),
      events: base.events.map(event => ({ ...event })) }, agvs);
    motorResolved = null;
    if (type === 'basic') { basicBase = data; buildBasic(null); }
    if (type === 'shelf_collision') addDrift();
    detours.clear(); samples = new Map(); routes = new Map(); releaseOffsets = new Map(); firstBlockedEntry = new Map();
    recovery = null; reassignment = null; resume = null; reopenedS = null; swapState = null;
    releaseS = null; shelf = null; shelfKey = ''; shelfLogged.clear();
    const fault = type === 'basic' ? null
      : data.telemetry.find(row => row.agv_id === 'AGV-02' && row.fault_code);
    faultEdgeId = fault?.current_edge_id ?? null;
    cargoBeforeDrop = type === 'cargo_dropped' && fault && data.telemetry.find(row =>
      row.agv_id === fault.agv_id && row.elapsed_s === fault.elapsed_s - data.manifest.sample_interval_s);
    droppedCargo = type === 'cargo_dropped' && fault ? { agv_id: fault.agv_id, task_id: fault.task_id,
      elapsed_s: fault.elapsed_s, edge_id: faultEdgeId, x_m: fault.x_m, y_m: fault.y_m,
      weight_kg: cargoBeforeDrop?.payload_kg ?? null } : null;
    // Va kệ tự điều phối quanh đoạn phong tỏa (sandbox-shelf), không dùng cơ chế chặn/đi vòng theo dữ liệu tĩnh.
    if (type === 'shelf_collision') { shelfBase = data; buildShelf(); }
    else if (type === 'battery_depleted') { swapBase = data; buildSwap(); }
    else {
      for (const row of data.telemetry) {
        const at = samples.get(row.elapsed_s) || [];
        at.push(row); samples.set(row.elapsed_s, at);
        if (faultEdgeId && row.agv_id !== fault.agv_id && row.elapsed_s >= fault.elapsed_s && row.current_edge_id === faultEdgeId &&
          !firstBlockedEntry.has(row.agv_id)) firstBlockedEntry.set(row.agv_id, row.elapsed_s);
      }
      for (const step of data.route_steps) {
        const steps = routes.get(step.route_id) || [];
        steps.push(step); routes.set(step.route_id, steps);
      }
      simTasks = alertSimulationTasks.fromDataset(data);
    }
    mode = 'paused'; elapsedBeforeMs = 0; startedMono = 0; stage = null; zoneConfirmed = false;
    cargoRecovered = false; agvClearance = null;
    restartAlerts();
    startedLogged = false; wasMode = 'paused'; historyRunId = null; motorLogged = false;
    eventSeen.clear(); awaitingMovement.clear(); lastPositionSample = null; lastPositionStage = null; lastCheckpoint = null;
  }
  // Mỗi lần phát lại từ đầu là một ngữ cảnh cảnh báo mới: cảnh báo cũ tự đóng, không lẫn sang lần chạy sau.
  function restartAlerts() { alertEpoch++; lastEvalMs = null; trail.length = 0; routeSeen.clear(); heldSeen.clear(); assessedSeen.clear(); }
  function endCargoAlertContext() {
    if (kind !== 'cargo_dropped' || !historyRunId) return;
    restartAlerts();
    alertService.evaluate({ map, agvs, snapshot: { epoch: alertEpoch, agvs: [] } });
  }

  function durationMs() {
    if (hasDispatchFrames()) return data.manifest.duration_s * 1000;
    // Xe đi vòng tới đích muộn hơn dữ liệu gốc: kéo dài phiên đủ để xe làm xong việc.
    const overrun = Math.max(0, ...[...detours.values()].map(plan => (plan.ok ? plan.overrun_s || 0 : 0) * 1000));
    const mission = activeMission() ? Math.max(0, activeMission().end_s - data.manifest.duration_s) * 1000 : 0;
    const planned = data.manifest.duration_s * 1000 + Math.max(0, ...releaseOffsets.values(), overrun, mission);
    // Còn việc đang chờ sau sự cố (đưa xe về, ghép lại) thì phiên chạy tới đó, kể cả khi đã quá dữ liệu gốc.
    const waiting = recovery
      ? (Math.max(recovery.recover_s, recovery.replacement_s ?? 0, isForklift() ? forkliftTimes().dock_s : 0)
        + data.manifest.sample_interval_s) * 1000 : 0;
    return Math.max(planned, waiting);
  }
  // Dữ liệu hiện trường tự đính kèm biên bản: lấy đúng mẫu lúc hết pin, không phụ thuộc xe hiện đang ở đâu.
  function batteryEvidence() {
    const at = second => samples.get(second).find(row => row.agv_id === faultedAgvId());
    const fault = at(faultS);
    return { occurred_s: faultS, occurred_at: fault.timestamp, x_m: fault.x_m, y_m: fault.y_m,
      edge_id: fault.current_edge_id, task_id: fault.task_id, destination_node_id: interruptedTask()?.to || null,
      payload_kg: fault.payload_kg, soc_series: [60, 50, 40, 30, 20, 10, 0]
        .map(before => ({ before_s: before, soc_pct: Math.round(at(faultS - before).battery_soc_pct * 10) / 10 })) };
  }
  // Lập chuyến đến hạn trước khi chốt giờ kết thúc, để tua nhanh không nhảy qua mất phần việc sau sự cố.
  function planDue(elapsed) {
    if (!recovery || planningRecovery || planningResume) return;
    if (isShelf()) return;
    if (isForklift()) {
      const at = forkliftTimes().dock_s * 1000;
      if (elapsed >= at) releaseWaiting(at);
      return;
    }
    const due = RESUMABLE.includes(kind) ? (resume ? null : recovery.recover_s)
      : RECOVERABLE.includes(kind) && !reassignment ? dispatchSecond() : null;
    if (due !== null && elapsed >= due * 1000) snapshotAt(due * 1000, 'running');
  }
  // Phiên đã chạy hết mà mới gửi biên bản (hoặc mới có hàng thay) thì chạy tiếp để hoàn tất phần việc đó.
  function keepRunning() {
    elapsedMs();
    if (quiet || mode !== 'finished') return;
    startedMono = now(); mode = 'running'; wasMode = mode;
    record({ category: 'session', action: 'resumed', summary: 'Phiên chạy tiếp để xử lý sau sự cố',
      details: { scenario: kind, sample_elapsed_s: Math.floor(elapsedBeforeMs / 2000) * 2, speed } });
  }
  // Phiên không tự dừng khi có sự cố: xe khác vẫn chạy (hoặc đi vòng) trong lúc xử lý biên bản.
  function elapsedMs() {
    if (mode === 'running') planDue(elapsedBeforeMs + (now() - startedMono) * speed);
    const end = durationMs();
    if (mode !== 'running') return Math.min(elapsedBeforeMs, end);
    const elapsed = Math.min(end, elapsedBeforeMs + (now() - startedMono) * speed);
    if (elapsed >= end) { elapsedBeforeMs = end; startedMono = 0; mode = 'finished'; }
    return elapsed;
  }
  // Cả trạng thái xe và sự kiện phải theo cùng đồng hồ riêng. Mẫu sau đoạn
  // phong tỏa vẫn chưa thể phát cho đến khi xe được phép đi qua đoạn đó.
  function localSample(agvId, elapsed, blocked) {
    const interval = data.manifest.sample_interval_s;
    const first = firstBlockedEntry.get(agvId);
    const detour = detours.get(agvId);
    if (detour?.ok && elapsed >= detour.hold_s * 1000) {
      const intoMs = elapsed - detour.hold_s * 1000;
      if (intoMs < detour.duration_s * 1000 || detour.rejoin_s === null)
        return { second: detour.hold_s, detour, detourS: Math.round(intoMs) / 1000 }; // làm tròn ms: khôi phục phiên cho đúng vị trí
      const after = Math.floor((intoMs - detour.duration_s * 1000) / (interval * 1000)) * interval;
      return { second: Math.min(data.manifest.duration_s, detour.rejoin_s + after), rejoined: detour };
    }
    if (blocked && first !== undefined && elapsed >= first * 1000)
      return { second: first - interval, held: true };
    const localMs = elapsed - (releaseOffsets.get(agvId) || 0);
    return { second: Math.min(data.manifest.duration_s, Math.max(0, Math.floor(localMs / (interval * 1000)) * interval)), held: false };
  }
  // Va kệ: đưa AGV lỗi về trạm, đưa hàng rời khỏi xe lỗi (về điểm lấy hoặc khu tạm giữ).
  let planningRecovery = false;
  const interruptedTask = () => (data.manifest.scenario_tasks || []).find(item =>
    isSwap() ? item.task_id === shelf.victimTaskId : item.agv_id === faultedAgvId()) || null;
  function logReturn() {
    if (recovery.logged) return;
    recovery.logged = true;
    if (isShelf()) return; // va kệ: lịch sử lấy từ nhật ký điều phối của phiên (logShelf)
    const faulted = faultedAgvId(), station = stationOf(faulted), task = interruptedTask(), s = recovery.recover_s;
    record({ category: 'incident', action: 'agv_returned', agv_id: faulted, task_id: task?.task_id || null,
      summary: `${faulted} được nhân viên đưa về trạm ${station?.id || '—'} (${TOW_S} giây sau khi gửi sự cố)`,
      details: { scenario: kind, sample_elapsed_s: s, recorded_s: recovery.recorded_s, node_id: station?.id || null,
        x_m: station?.x_m ?? null, y_m: station?.y_m ?? null } });
  }
  // Va kệ: ghi lịch sử ghép việc, giữ chỗ, đi vòng, chờ mở đường đúng lúc phiên chạy tới, mỗi dòng một lần.
  function logShelf(sampleS) {
    for (const entry of shelf.log) {
      if (entry.s > sampleS) break;
      if (shelfLogged.has(entry.id)) continue;
      shelfLogged.add(entry.id);
      const { id: logId, s, details, ...rest } = entry;
      record({ ...rest, details: { scenario: kind, ...details, log_id: logId } });
    }
  }
  // Đưa nhiệm vụ bị gián đoạn vào hàng đợi và ghép lại bằng matching-service.preview.
  let missionArgs = null;
  // Đường được mở khi xe nhận thay đang chạy: tính lại phần tuyến còn lại cho đúng chiều.
  function replanMission() {
    if (!reassignment?.mission?.ok || !missionArgs) return;
    const mission = planMission({ ...missionArgs, reopenS: Math.max(0, reopenedS - missionArgs.startS) });
    if (!mission.ok) return;
    for (const route of mission.routes) routes.set(route.route_id, route.steps);
    reassignment.mission = mission;
  }
  function planReassignment() {
    planningRecovery = true;
    try {
      const interval = data.manifest.sample_interval_s, s = dispatchSecond();
      const at = snapshotAt(s * 1000, 'running');
      const faulted = faultedAgvId(), station = stationOf(faulted), task = interruptedTask();
      const blocked = at.traffic.blocked_edges;
      // Xe vừa gặp sự cố không nhận lại nhiệm vụ này, dù hồ sơ đã đóng; nhờ vậy dựng lại phiên cho đúng kết quả cũ.
      const candidates = at.agvs.map(row => row.agv_id === faulted ? { ...row, operating_state: 'maintenance' } : row);
      const result = task ? rematch({ map, agvs, rows: candidates, task, blockedEdges: blocked,
        now: Date.parse(data.manifest.start_at) + s * 1000 }) : null;
      const pair = result?.pairs?.[0] || null;
      let mission = null;
      if (pair) {
        missionArgs = { map, agv: agvs.find(item => item.agv_id === pair.agv_id),
          startRow: at.agvs.find(row => row.agv_id === pair.agv_id), startS: s, task,
          blockedEdges: blocked, interval, runTag: id.slice(0, 8) };
        mission = planMission({ ...missionArgs, reopenS: reopenedS === null ? undefined : Math.max(0, reopenedS - s) });
        if (mission.ok) for (const route of mission.routes) routes.set(route.route_id, route.steps);
      }
      reassignment = { task, station: station?.id || null, pair, result, mission };
      if (recovery.match_logged || !task) return;
      recovery.match_logged = true;
      record({ category: 'matching', action: 'requeued', agv_id: faulted, task_id: task.task_id,
        summary: `${task.task_id} bị gián đoạn, đưa vào hàng đợi ghép lại: ${task.from} → ${task.to}, ${task.payload_kg} kg`,
        details: { scenario: kind, sample_elapsed_s: s, pickup: task.from, destination: task.to, payload_kg: task.payload_kg,
          reason: REQUEUE_REASONS[kind] } });
      if (pair && mission?.ok) record({ category: 'matching', action: 'matched', agv_id: pair.agv_id, task_id: task.task_id,
        summary: `${pair.agv_id} ↔ ${task.task_id} (ghép lại): ${task.from} → ${task.to}, ${task.payload_kg} kg`,
        details: { scenario: kind, sample_elapsed_s: s, source: 'Thuật toán ghép cặp (ghép lại sau sự cố)',
          pickup: task.from, destination: task.to, payload_kg: task.payload_kg, reason: pair.reason,
          empty_distance_m: pair.empty_distance_m, battery_pct: pair.battery_pct, soc_after_dropoff_pct: pair.soc_after_dropoff_pct,
          candidates: pair.candidates.map(item => item.ok ? `${item.agv_id}: ${item.cost_m} m${item.chosen ? ' (chọn)' : ''}` : `${item.agv_id}: ${item.reason}`),
          blocked_edges: blocked, reversed_edges: mission.reversed_edges, length_m: mission.length_m,
          duration_s: mission.duration_s } });
      else record({ category: 'matching', action: 'match_failed', status: 'failure', agv_id: faulted, task_id: task.task_id,
        summary: `${task.task_id} chưa ghép được AGV: ${result?.waiting?.[0]?.reason || mission?.reason || 'không rõ'}`,
        details: { scenario: kind, sample_elapsed_s: s, reason: result?.waiting?.[0]?.reason || mission?.reason || null } });
    } finally { planningRecovery = false; }
  }
  // Rớt hàng: 3 giây sau khi gửi sự cố, nhân viên kho xếp hàng lên lại AGV. AGV ghi nhận đủ tải, đường được
  // mở lại (xe đang chờ đi tiếp, xe đã đi vòng giữ lộ trình mới) và AGV chạy tiếp nhiệm vụ dang dở.
  let planningResume = false;
  function planCargoResume() {
    planningResume = true;
    try {
      const interval = data.manifest.sample_interval_s;
      const agvId = droppedCargo.agv_id, s = recovery.recover_s;
      const faultRow = samples.get(droppedCargo.elapsed_s).find(row => row.agv_id === agvId);
      const task = (data.manifest.scenario_tasks || []).find(item => item.agv_id === agvId) || null;
      const mission = task && cargoBeforeDrop
        ? planResume({ map, agv: agvs.find(item => item.agv_id === agvId), faultRow, beforeRow: cargoBeforeDrop,
          steps: routes.get(cargoBeforeDrop.route_id), task, startS: s, interval, runTag: id.slice(0, 8) })
        : { ok: false, reason: 'Không có nhiệm vụ để chạy tiếp.' };
      if (mission.ok) for (const route of mission.routes) routes.set(route.route_id, route.steps);
      resume = { task, mission, edge_id: droppedCargo.edge_id, weight_kg: droppedCargo.weight_kg };
      // Xe chưa có đường vòng mà đang chờ đoạn phong tỏa: đi tiếp ngay khi đường mở.
      for (const [other, firstS] of firstBlockedEntry) if (s >= firstS && !detours.get(other)?.ok && !releaseOffsets.has(other))
        releaseOffsets.set(other, s * 1000 - (firstS - interval) * 1000);
      if (recovery.logged) return;
      recovery.logged = true;
      record({ category: 'incident', action: 'cargo_reloaded', agv_id: agvId, task_id: task?.task_id || null,
        summary: `Nhân viên kho xếp lại ${droppedCargo.weight_kg} kg hàng lên ${agvId}; AGV ghi nhận đủ tải (${RECOVER_AFTER_S} giây sau khi gửi sự cố)`,
        details: { scenario: kind, sample_elapsed_s: s, recorded_s: recovery.recorded_s, weight_kg: droppedCargo.weight_kg,
          payload_before_kg: cargoBeforeDrop?.payload_kg ?? null, edge_id: droppedCargo.edge_id, x_m: droppedCargo.x_m, y_m: droppedCargo.y_m } });
      record({ category: 'route', action: 'unblocked', agv_id: agvId, task_id: task?.task_id || null,
        summary: `Giải phóng phong tỏa ${droppedCargo.edge_id} sau khi hàng được xếp lại`,
        details: { scenario: kind, sample_elapsed_s: s, edge_id: droppedCargo.edge_id } });
      if (task) record({ category: 'matching', action: mission.ok ? 'task_resumed' : 'resume_failed', status: mission.ok ? 'success' : 'failure',
        agv_id: agvId, task_id: task.task_id,
        summary: mission.ok ? `${agvId} tiếp tục ${task.task_id}: ${task.from} → ${task.to}, ${task.payload_kg} kg`
          : `${task.task_id} chưa chạy tiếp được: ${mission.reason}`,
        details: { scenario: kind, sample_elapsed_s: s, pickup: task.from, destination: task.to, payload_kg: task.payload_kg,
          ...(mission.ok ? { length_m: mission.length_m, duration_s: mission.duration_s, resumes_s: mission.resume_at_s } : { reason: mission.reason }) } });
    } finally { planningResume = false; }
  }
  function reassignmentView() {
    const { task, pair, result, mission, station } = reassignment;
    return { agv_id: faultedAgvId(), station, recorded_s: recovery.recorded_s, recover_s: dispatchSecond(),
      returned_s: recovery.recover_s, cargo: recovery.cargo,
      task_id: task?.task_id || null, from: task?.from || null, to: task?.to || null, payload_kg: task?.payload_kg ?? null,
      matched_agv_id: mission?.ok ? pair.agv_id : null, reason: pair?.reason || result?.waiting?.[0]?.reason || mission?.reason || null,
      candidates: pair?.candidates || [], reverse_allowed: Boolean(result?.reverse_allowed),
      reversed_edges: mission?.reversed_edges || [], length_m: mission?.length_m ?? null,
      ends_s: mission?.ok ? mission.end_s : null, available_agvs: result?.available_agvs || [] };
  }
  function shelfReassignment(frame) {
    if (!frame.rematch) return null;
    const task = interruptedTask(), view = frame.rematch;
    return { agv_id: faultedAgvId(), station: stationOf(faultedAgvId())?.id || null, recorded_s: recovery.recorded_s,
      recover_s: view.at_s, returned_s: recovery.recover_s, cargo: recovery.cargo, task_id: task.task_id, from: task.from,
      to: task.to, payload_kg: task.payload_kg, matched_agv_id: view.matched_agv_id, order: view.order,
      launched: view.launched, reason: view.reason, candidates: view.candidates, reverse_allowed: view.reverse_allowed,
      reversed_edges: view.reversed_edges, length_m: view.length_m, ends_s: view.ends_s,
      available_agvs: view.candidates.filter(item => item.ok).map(item => item.agv_id) };
  }
  // Bảng nhiệm vụ của phiên cho tab "Nhiệm vụ & ghép AGV": trạng thái suy ra từ dữ liệu đang phát.
  function taskView(rows, events, sampleS, dispatched, resumed, held) {
    const done = new Set(events.filter(event => event.event_type === 'task_completed').map(event => event.task_id));
    const assigned = new Set(events.filter(event => event.event_type === 'task_assigned').map(event => event.task_id));
    return (data.manifest.scenario_tasks || []).map(task => {
      const requeued = reassignment?.task?.task_id === task.task_id && dispatched;
      const resuming = resumed && resume?.task?.task_id === task.task_id && resume.mission?.ok;
      const agvId = requeued && reassignment.mission?.ok ? reassignment.pair.agv_id : task.agv_id;
      const row = rows.find(item => item.task_id === task.task_id && item.agv_id === agvId);
      const faultRow = rows.find(item => item.agv_id === task.agv_id && item.fault_code);
      // Nhánh forklift: nhiệm vụ của xe rớt hàng kết thúc khi xe nâng đưa hàng tới điểm giao (hàng hư thì không tính xong).
      const forked = isForklift() && task.agv_id === droppedCargo.agv_id;
      const delivered = forked && sampleS >= forkliftTimes().dock_s;
      let status = 'pending';
      if (delivered) status = recovery.cargo === 'damaged' ? 'damaged_at_dock' : 'completed';
      else if (forked && sampleS >= faultS) status = 'interrupted';
      else if (done.has(task.task_id)) status = 'completed';
      else if (resuming && row) status = 'resumed';
      else if (requeued) status = reassignment.mission?.ok ? 'reassigned' : 'queued';
      else if (held && task.agv_id === faultedAgvId()) status = 'held';
      else if (faultRow && kind !== 'basic' && sampleS >= faultS && faultRow.task_id === task.task_id) status = 'interrupted';
      else if (row) status = 'in_progress';
      else if (assigned.has(task.task_id)) status = 'assigned';
      return { task_id: task.task_id, from: task.from, to: task.to, payload_kg: task.payload_kg,
        agv_id: agvId, original_agv_id: task.agv_id, status, phase: row?.task_phase || null,
        match_reason: task.reason || null, match_s: task.at_s ?? 0,
        reassigned: Boolean(requeued && agvId !== task.agv_id), resumed: Boolean(resuming),
        ...(delivered ? { by_forklift: true } : {}) };
    });
  }
  function snapshotAt(elapsed, feedMode = mode) {
    const interval = data.manifest.sample_interval_s;
    const sampleS = Math.floor(elapsed / (interval * 1000)) * interval;
    // Rớt hàng: hàng đã được xếp lại lên AGV thì đường được giải phóng.
    const forklift = isForklift(), fork = forklift ? forkliftTimes() : null;
    const resumedNow = RESUMABLE.includes(kind) && !forklift && Boolean(recovery) && sampleS >= recovery.recover_s;
    // Nhánh forklift: chỉ mở đường khi xe lỗi đã về trạm VÀ xe nâng đã đưa hết hàng khỏi lối đi.
    const forkDone = forklift && sampleS >= fork.dock_s;
    if (resumedNow && !resume && !planningResume) planCargoResume();
    // Va kệ / hết pin: xe đã được đưa khỏi đường thì đường mở lại ngay, không chờ đóng hồ sơ.
    const carriedAway = RECOVERABLE.includes(kind) && Boolean(recovery) && recovery.recover_s !== null &&
      sampleS >= recovery.recover_s;
    // Va kệ tự điều phối trong sandbox-shelf, không cần dời mẫu của xe đang chờ.
    if (carriedAway && !isShelf()) releaseWaiting(recovery.recover_s * 1000);
    if (forkDone) releaseWaiting(fork.dock_s * 1000);
    const closed = isShelf() || isSwap() ? releaseS !== null && sampleS >= releaseS : stage === 'closed';
    const blockedEdges = sampleS >= (isSwap() ? shelf.stopS : droppedCargo?.elapsed_s ?? faultS) && !closed && !resumedNow && !carriedAway && !forkDone &&
      !(reopenedS !== null && sampleS >= reopenedS) && faultEdgeId ? [faultEdgeId] : [];
    const frame = hasDispatchFrames() ? shelf.frames.get(Math.min(sampleS, data.manifest.duration_s)) : null;
    const waitingAgvs = [], routeAssessments = [];
    const localTimes = new Map();
    // Xe có tuyến đi qua đoạn phong tỏa: tính lại đường một lần, ngay khi phong tỏa (hoặc khi xe bắt đầu tuyến đó).
    const blockFromS = droppedCargo?.elapsed_s ?? faultS;
    if (blockedEdges.length) for (const [agvId, first] of firstBlockedEntry) {
      if (detours.has(agvId) || releaseOffsets.has(agvId)) continue;
      const samplesAt = second => samples.get(second);
      const replanS = replanSecond({ agvId, firstBlockedS: first, fromS: blockFromS, interval, samplesAt });
      if (elapsed < replanS * 1000) continue;
      const plan = planDetour({ map, agv: agvs.find(item => item.agv_id === agvId), agvId, firstBlockedS: first, fromS: blockFromS,
        interval, blockedEdges, samplesAt: second => samples.get(second), routeSteps: routeId => routes.get(routeId),
        durationS: data.manifest.duration_s, runTag: id.slice(0, 8) }) || { ok: false, agv_id: agvId, reason: 'Không xác định được tuyến gốc.' };
      detours.set(agvId, plan);
      if (plan.ok) routes.set(plan.route_id, plan.steps);
      record({ category: 'route', action: plan.ok ? 'rerouted' : 'reroute_failed', agv_id: agvId,
        status: plan.ok ? 'success' : 'failure',
        summary: plan.ok ? `${agvId} đi vòng tránh ${blockedEdges.join(', ')}: ${plan.gate} → ${plan.destination}, ${plan.length_m} m${plan.reversed_edges.length ? ` (đi ngược chiều ${plan.reversed_edges.join(', ')})` : ''}`
          : `${agvId} không có đường tránh, dừng chờ mở đường`,
        details: { scenario: kind, sample_elapsed_s: plan.hold_s ?? replanS, blocked_edges: blockedEdges,
          ...(plan.ok ? { route_id: plan.route_id, edge_path: plan.edge_path, reversed_edges: plan.reversed_edges,
            length_m: plan.length_m, duration_s: plan.duration_s } : { reason: plan.reason }) } });
    }
    // Va kệ: mốc về trạm lấy từ chuyển động thực tế, gồm cả thời gian chờ giao thông.
    const towable = RECOVERABLE.includes(kind) || forklift;
    const recovered = towable && recovery && recovery.recover_s !== null && sampleS >= recovery.recover_s;
    // Nhánh forklift không ghép lại nhiệm vụ: hàng được xe nâng đưa thẳng tới điểm giao.
    const dispatchAt = recovered && !forklift ? dispatchSecond() : null;
    const dispatched = dispatchAt !== null && sampleS >= dispatchAt;
    const held = Boolean(recovered) && recovery.cargo === 'damaged' && !dispatched;
    if (recovered && !planningRecovery) logReturn();
    if (dispatched && !reassignment && !planningRecovery && !isShelf()) planReassignment();
    const mission = activeMission();
    const faulted = recovered ? faultedAgvId() : null, station = faulted ? stationOf(faulted) : null;
    // Va kệ: dữ liệu đã dựng sẵn mọi diễn biến (kéo xe, về trạm, nhận việc), chỉ việc phát lại.
    const shelfRow = agvId => {
      const second = Math.min(sampleS, data.manifest.duration_s);
      localTimes.set(agvId, second);
      const original = samples.get(second).find(item => item.agv_id === agvId);
      const row = { ...original, elapsed_s: sampleS, connection: original.link_status === 'lost'
        ? { status: 'offline', age_s: interval, last_seen_at: original.timestamp, feed_frozen: feedMode !== 'running' }
        : { status: 'online', feed_frozen: feedMode !== 'running' } };
      if (agvId === faultedAgvId() && sampleS >= faultS) {
        // Hồ sơ đã đóng thì xe không còn mang mã lỗi (cảnh báo va chạm tự đóng), kể cả khi còn đang được kéo về.
        if (stage === 'closed') row.fault_code = null;
        else if (['repairing', 'repaired'].includes(stage)) row.operating_state = 'maintenance';
      }
      return row;
    };
    const rows = samples.get(0).map(({ agv_id }) => {
      if (hasDispatchFrames()) return shelfRow(agv_id);
      if (mission && agv_id === mission.agv_id && elapsed >= mission.start_s * 1000) {
        localTimes.set(agv_id, mission.start_s);
        return { ...missionRow(mission, Math.round(elapsed - mission.start_s * 1000) / 1000),
          connection: { status: 'online', feed_frozen: feedMode !== 'running' } };
      }
      const { second, held, detour, detourS, rejoined } = localSample(agv_id, elapsed, blockedEdges.length > 0);
      localTimes.set(agv_id, second);
      const original = samples.get(second).find(item => item.agv_id === agv_id);
      const row = detour ? { ...detourRow(detour, detourS), connection: { status: 'online', feed_frozen: feedMode !== 'running' } }
        : { ...original, connection: original.link_status === 'lost'
          ? { status: 'offline', age_s: interval, last_seen_at: original.timestamp, feed_frozen: feedMode !== 'running' }
          : { status: 'online', feed_frozen: feedMode !== 'running' } };
      if (rejoined?.distance_offset_m && Number.isFinite(Number(row.distance_traveled_m)))
        row.distance_traveled_m = Math.round((Number(row.distance_traveled_m) + rejoined.distance_offset_m) * 1000) / 1000;
      if (held) {
        Object.assign(row, { operating_state: 'paused', speed_mps: 0, estimated_free_in_s: null,
          route_id: null, route_eta_s: null, traffic_hold: 'blocked_edge',
          connection: { status: 'online', feed_frozen: true } });
        waitingAgvs.push(agv_id);
        if (zoneConfirmed && row.next_node_id && row.destination_node_id) {
          const agv = agvs.find(item => item.agv_id === agv_id);
          const plan = warehouseStore.estimateRoute(map, { from: row.next_node_id,
            to: row.destination_node_id, payload_kg: row.payload_kg, blocked_edges: blockedEdges }, agv);
          routeAssessments.push({ agv_id, from: row.next_node_id,
            to: row.destination_node_id, ok: plan.ok, edge_path: plan.ok ? plan.edge_path : [],
            reason: plan.ok ? 'Đã tính đường tránh; xe chờ lệnh điều khiển thực tế.' : plan.error });
        }
      }
      if (faulted && row.agv_id === faulted && station && stage !== 'closed') Object.assign(row, {
        x_m: station.x_m, y_m: station.y_m, heading_deg: 90, current_node_id: station.id, current_edge_id: null, edge_progress: null,
        next_node_id: null, speed_mps: 0, operating_state: 'maintenance', task_id: null, task_phase: null,
        load_state: 'empty', payload_kg: 0, route_id: null, destination_node_id: null, route_remaining_m: null,
        route_eta_s: null, estimated_free_in_s: null, returned_to_station: true });
      if (towable && recovery && !recovered && stage !== 'closed' && row.agv_id === faultedAgvId() &&
        sampleS > recovery.recorded_s) {
        const share = Math.max(0, Math.min(1, (elapsed / 1000 - recovery.recorded_s) / (recovery.recover_s - recovery.recorded_s)));
        Object.assign(row, towPose(samples.get(faultS).find(item => item.agv_id === row.agv_id), stationOf(row.agv_id), share),
          { operating_state: 'maintenance', being_towed: true, current_node_id: null, current_edge_id: null,
            edge_progress: null, next_node_id: null, route_id: null, destination_node_id: null });
      }
      if (faulted && row.agv_id === faulted && station) row.elapsed_s = sampleS;
      // Hàng đã được xe nâng đưa đi hết thì cảnh báo rớt hàng tự đóng, xe còn ở trạm chờ sửa.
      if (forkDone && row.agv_id === droppedCargo.agv_id) row.fault_code = null;
      if (row.agv_id === 'AGV-02' && sampleS >= faultS && stage) {
        if (['repairing', 'repaired'].includes(stage)) row.operating_state = 'maintenance';
        if (stage === 'closed') Object.assign(row, { operating_state: 'idle', fault_code: null,
          task_id: null, task_phase: null, load_state: 'empty', payload_kg: 0,
          current_node_id: agvClearance?.node_id ?? station?.id ?? 'N-D2-ENTRY-01', current_edge_id: null, edge_progress: null,
          next_node_id: null, x_m: agvClearance?.x_m ?? station?.x_m ?? 106.304, y_m: agvClearance?.y_m ?? station?.y_m ?? 39.33, route_id: null,
          destination_node_id: null, route_remaining_m: null, route_eta_s: null, speed_mps: 0 });
      }
      return row;
    });
    const activeRoutes = rows.filter(row => row.route_id && routes.has(row.route_id)).map(row => {
      // Va kệ: chỉ tuyến của xe gặp nạn bị cắt tại đoạn phong tỏa; tuyến xe khác đã được tính tránh đoạn đó.
      // Hết pin: xe đứng ngay trên đoạn phong tỏa và sẽ đi tiếp đúng tuyến đó, nên không cắt tuyến.
      const planned = routes.get(row.route_id), blockedIndex = isSwap() || (isShelf() && row.agv_id !== faultedAgvId()) ? -1
        : planned.findIndex(step => blockedEdges.includes(step.edge_id));
      return { agv_id: row.agv_id, route_id: row.route_id,
        steps: (blockedIndex < 0 ? planned : planned.slice(0, blockedIndex))
          .map(step => ({ ...step, agv_id: row.agv_id })) };
    });
    // Sự kiện của xe đi vòng: bỏ đoạn tuyến gốc không đi, dời các sự kiện sau khi nhập lại dữ liệu gốc.
    const detourEvents = [];
    for (const plan of detours.values()) if (plan.ok) {
      const base = data.events.find(event => event.agv_id === plan.agv_id) || {};
      const make = (type, s, reason) => ({ ...base, event_id: `${plan.route_id}-${type}`, agv_id: plan.agv_id,
        task_id: plan.hold.task_id ?? null, route_id: plan.route_id, event_type: type, reason_code: reason, elapsed_s: s,
        timestamp: new Date(Date.parse(data.manifest.start_at) + s * 1000).toISOString() });
      if (sampleS >= plan.hold_s) detourEvents.push(make('reroute_started', plan.hold_s, plan.reversed_edges.length ? 'reverse_direction' : 'blocked_edge'));
      if (sampleS >= plan.hold_s + plan.duration_s) detourEvents.push(make('reroute_completed', plan.hold_s + plan.duration_s, null));
    }
    if (!isShelf() && (recovered || (resumedNow && mission))) {
      const baseOf = agvId => data.events.find(event => event.agv_id === agvId) || {};
      const make = (agvId, type, s, extra = {}) => ({ ...baseOf(agvId), event_id: `RECOVERY-${agvId}-${type}-${s}`, agv_id: agvId,
        event_type: type, reason_code: null, elapsed_s: s, route_id: null, task_id: null,
        timestamp: new Date(Date.parse(data.manifest.start_at) + s * 1000).toISOString(), ...extra });
      if (recovered) {
        detourEvents.push(make(faulted, 'returned_to_station', recovery.recover_s, { reason_code: 'carried_by_staff' }));
        const task = interruptedTask();
        if (task && held) detourEvents.push(make(faulted, 'task_held', recovery.recover_s, { task_id: task.task_id, reason_code: 'cargo_damaged' }));
        if (task && dispatched) detourEvents.push(make(faulted, 'task_requeued', dispatchAt, { task_id: task.task_id }));
        if (forklift) {
          const extra = { task_id: task?.task_id || null };
          if (sampleS >= fork.returned_s) detourEvents.push(make(faulted, 'forklift_dispatched', fork.returned_s, extra));
          if (sampleS >= fork.pickup_s) detourEvents.push(make(faulted, 'cargo_picked_up', fork.pickup_s, extra));
          if (forkDone) detourEvents.push(make(faulted, recovery.cargo === 'damaged' ? 'damaged_cargo_at_dock' : 'task_completed_by_forklift',
            fork.dock_s, extra));
        }
      }
      if (mission) for (const event of mission.events) {
        const s = Math.round((mission.start_s + event.at) * 10) / 10;
        if (s * 1000 <= elapsed) detourEvents.push(make(mission.agv_id, event.type, s, { task_id: mission.task_id,
          route_id: event.route_id || null, reason_code: event.reason || null }));
      }
    }
    const shifted = event => {
      const plan = detours.get(event.agv_id);
      if (!plan?.ok || event.elapsed_s <= plan.hold_s) return event;
      if (plan.rejoin_s === null || event.elapsed_s < plan.rejoin_s) return null;
      const delay = (plan.hold_s + plan.duration_s - plan.rejoin_s) * 1000;
      return { ...event, elapsed_s: event.elapsed_s + delay / 1000, timestamp: new Date(Date.parse(event.timestamp) + delay).toISOString() };
    };
    const events = [...data.events.filter(event => event.elapsed_s <= (localTimes.get(event.agv_id) ?? sampleS))
      .map(shifted).filter(Boolean), ...detourEvents]
      .map(event => {
        const delay = releaseOffsets.get(event.agv_id);
        if (!delay || event.elapsed_s < firstBlockedEntry.get(event.agv_id)) return event;
        return { ...event, elapsed_s: event.elapsed_s + delay / 1000,
          timestamp: new Date(Date.parse(event.timestamp) + delay).toISOString() };
      }).sort((a, b) => a.elapsed_s - b.elapsed_s);
    const snapshot = { session_id: id, owner, scenario: kind, incident_stage: stage, run_id: `${data.manifest.run_id}:${id}`,
      history_run_id: historyRunId,
      generated_at: new Date().toISOString(), agvs: rows, routes: activeRoutes,
      traffic: { blocked_edges: blockedEdges, zone_confirmed: zoneConfirmed, waiting_agvs: waitingAgvs,
        route_assessments: routeAssessments,
        reassignment: frame ? shelfReassignment(frame) : dispatched && reassignment ? reassignmentView() : null,
        detours: frame ? frame.detours : [...detours.values()].map(plan => plan.ok ? { agv_id: plan.agv_id, route_id: plan.route_id, ok: true,
          from: plan.gate, to: plan.destination, edge_path: plan.edge_path, reversed_edges: plan.reversed_edges,
          length_m: plan.length_m, started_s: plan.hold_s, arrives_s: plan.hold_s + plan.duration_s }
          : { agv_id: plan.agv_id, ok: false, reason: plan.reason }) },
      events: events.slice(-12).reverse(),
      feed: { mode: feedMode, sample_elapsed_s: sampleS, elapsed_ms: Math.round(elapsed),
        interval_s: interval, duration_s: durationMs() / 1000, fault_at_s: kind === 'basic' ? null : faultS,
        speed, source: 'isolated_simulation', scenario: kind, session_id: id } };
    if (droppedCargo && sampleS >= droppedCargo.elapsed_s && stage !== 'closed') {
      // Phiên không dừng ở mốc rớt hàng, nên luôn xác minh bằng đúng mẫu tại thời điểm rớt.
      const evidenceSnapshot = { ...snapshot, agvs: samples.get(droppedCargo.elapsed_s).map(row =>
        ({ ...row, connection: { status: 'online' } })) };
      const confirmed = confirmedCargoDrop(evidenceSnapshot, map, agvs, cargoBeforeDrop);
      snapshot.cargo_drop_confirmation = confirmed ? {
        ...droppedCargo, payload_before_kg: cargoBeforeDrop.payload_kg, payload_after_kg: confirmed.payload_kg,
        before_elapsed_s: cargoBeforeDrop.elapsed_s, timestamp: confirmed.timestamp
      } : null;
      snapshot.dropped_cargo = !cargoRecovered && !resumedNow && !(forklift && sampleS >= fork.pickup_s) && (confirmed || stage)
        ? droppedCargo : null;
    } else {
      snapshot.dropped_cargo = null;
    }
    // Hàng đã được nhân viên kho xếp lại lên AGV: AGV ghi nhận đủ tải, đường được mở, xe chạy tiếp nhiệm vụ dang dở.
    snapshot.cargo_reload = resumedNow && resume?.mission?.ok ? { agv_id: droppedCargo.agv_id,
      task_id: resume.task.task_id, weight_kg: resume.weight_kg, edge_id: resume.edge_id, recorded_s: recovery.recorded_s,
      reloaded_s: recovery.recover_s, resumes_s: resume.mission.resume_at_s, ends_s: resume.mission.end_s,
      payload_kg: rows.find(row => row.agv_id === droppedCargo.agv_id)?.payload_kg ?? null } : null;
    snapshot.cargo_forklift = forklift && sampleS >= Math.floor(recovery.recorded_s / interval) * interval
      ? forkliftView(sampleS, fork) : null;
    snapshot.shelf_recovery = kind === 'shelf_collision' && recovered ? { agv_id: faulted, station: station?.id || null,
      task_id: interruptedTask()?.task_id || null, from: interruptedTask()?.from || null,
      payload_kg: interruptedTask()?.payload_kg ?? null, returned_s: recovery.recover_s, cargo: recovery.cargo,
      replacement_s: recovery.replacement_s, edge_id: faultEdgeId, held } : null;
    snapshot.battery_swap = isSwap() && sampleS >= shelf.stopS ? swapView(rows, sampleS) : null;
    snapshot.battery_evidence = kind === 'battery_depleted' && sampleS >= faultS ? batteryEvidence() : null;
    // Hết pin mà chưa ai gửi biên bản: nhắc người vận hành, quá lâu thì báo quản trị viên.
    const waited = sampleS - faultS;
    snapshot.report_overdue = REPORTABLE.includes(kind) && waited >= REMIND_AFTER_S && (!stage || stage === 'rejected')
      ? { agv_id: faultedAgvId(), waited_s: waited, escalated: waited >= ESCALATE_AFTER_S } : null;
    snapshot.imported_plan = importedPlan ? { file_name: importedPlan.file_name, task_count: importedPlan.tasks.length,
      revision: importedPlan.revision, approval_pending: Boolean(importedPlan.requiresApproval && !importedPlan.approved) } : null;
    snapshot.motor_fault = kind === 'basic' && !importedPlan && sampleS >= basicScenario.FAULT.at_s
      ? { agv_id: basicScenario.FAULT.agv_id, since_s: basicScenario.FAULT.at_s, resolved_s: motorResolved?.s ?? null,
        resolved_by: motorResolved?.by || null, note: motorResolved?.note || '' } : null;
    const unserviced = isSwap() && swapState && !swapState.services.length && stage !== 'closed' && stage !== 'rejected'
      ? sampleS - swapState.arrives_s : 0;
    snapshot.service_overdue = unserviced >= SERVICE_REMIND_S ? { agv_id: faultedAgvId(), waited_s: unserviced } : null;
    snapshot.sim_tasks = frame ? frame.tasks.map(task => ({ ...task, resumed: false }))
      : taskView(rows, events, sampleS, dispatched, resumedNow, held);
    Object.defineProperty(snapshot, 'allEvents', { value: events });
    return snapshot;
  }

  // Rớt hàng, nhánh forklift: tiến độ kéo xe và xe nâng, kèm vị trí xe nâng để vẽ trên bản đồ.
  function forkliftView(sampleS, times) {
    const task = interruptedTask(), { returned_s, arrives_s, pickup_s, dock_s } = times;
    let marker = null;
    if (sampleS >= returned_s && sampleS < dock_s) {
      const share = sampleS < arrives_s ? (sampleS - returned_s) / (arrives_s - returned_s)
        : sampleS < pickup_s ? 1 : (dock_s - sampleS) / (dock_s - pickup_s);
      const pose = forkliftPose(share) || droppedCargo;
      marker = { x_m: pose.x_m, y_m: pose.y_m, kind: 'forklift', label: sampleS < arrives_s ? 'Forklift ra lấy hàng'
        : sampleS < pickup_s ? 'Forklift đang xúc hàng' : 'Forklift chở hàng về dock' };
    }
    return { agv_id: droppedCargo.agv_id, task_id: droppedCargo.task_id, edge_id: droppedCargo.edge_id,
      weight_kg: droppedCargo.weight_kg, condition: recovery.cargo, station: stationOf(droppedCargo.agv_id)?.id || null,
      dock_node_id: task?.to || 'D2-01', recorded_s: recovery.recorded_s, ...times,
      returned: sampleS >= returned_s, picked_up: sampleS >= pickup_s, delivered: sampleS >= dock_s, marker };
  }

  // Hết pin: vị trí xe nằm chờ, việc đang dở và nhân viên đang mang pin ra (đi ngược đường về trạm của xe).
  function swapView(rows, sampleS) {
    const at = samples.get(faultS).find(item => item.agv_id === faultedAgvId());
    const row = rows.find(item => item.agv_id === at.agv_id), station = stationOf(at.agv_id), task = interruptedTask();
    const released = releaseS !== null && sampleS >= releaseS;
    const dispatched = swapState && sampleS >= swapState.dispatched_s ? swapState.dispatched_s : null;
    const arrived = dispatched !== null && sampleS >= swapState.arrives_s;
    const serviced = swapState?.services.filter(item => item.s <= sampleS).at(-1) || null;
    let staff = null;
    if (dispatched !== null && !released) {
      const pose = arrived ? at : towPose(at, station, 1 - (sampleS - dispatched) / (swapState.arrives_s - dispatched));
      staff = { x_m: pose.x_m, y_m: pose.y_m, arrived, installed: Boolean(serviced) };
    }
    return { agv_id: at.agv_id, edge_id: faultEdgeId, x_m: at.x_m, y_m: at.y_m, station: station?.id || null,
      task_id: task?.task_id || null, from: task?.from || null, to: task?.to || null, payload_kg: at.payload_kg,
      stopped_s: shelf.stopS, fault_s: faultS, dispatched_s: dispatched, arrives_s: dispatched === null ? null : swapState.arrives_s,
      arrived, serviced_s: serviced?.s ?? null, released_s: released ? releaseS : null, soc_pct: row.battery_soc_pct, staff,
      completed_s: data.events.find(event => event.event_type === 'task_completed' && event.task_id === task?.task_id &&
        event.elapsed_s <= sampleS)?.elapsed_s ?? null };
  }

  // ---- Ghi lịch sử mô phỏng: lộ trình, quãng đường, ghép AGV–nhiệm vụ ----
  function logStarted(replayedFrom) {
    startedLogged = true;
    historyRunId = crypto.randomUUID();
    eventSeen.clear(); awaitingMovement.clear(); lastPositionSample = null; lastPositionStage = null; lastCheckpoint = null;
    shelfLogged.clear();
    const first = samples.get(0) || [];
    const matches = (data.manifest.scenario_tasks || []).map(task => ({ task_id: task.task_id,
      agv_id: task.agv_id, order: task.order ?? null, from: task.from, to: task.to, payload_kg: task.payload_kg }));
    record({ category: 'session', action: 'started',
      summary: `Bắt đầu phiên "${SCENARIO_NAMES[kind] || kind}": ${first.length} AGV, ${matches.length} nhiệm vụ`,
      details: { scenario: kind, scenario_name: SCENARIO_NAMES[kind] || kind, run_id: data.manifest.run_id, history_run_id: historyRunId,
        ...(replayedFrom ? { replayed_from_run_id: replayedFrom } : {}),
        // Phiên hết pin chạy bằng danh sách tự nhập: lưu kế hoạch để dựng lại đúng phiên sau khi khởi động lại.
        ...(isSwap() && importedPlan ? { plan: { file_name: importedPlan.file_name, revision: importedPlan.revision,
          imported_at: importedPlan.imported_at, tasks: importedPlan.tasks,
          result: { pairs: importedPlan.result.pairs, queue: importedPlan.result.queue } } } : {}),
        duration_s: data.manifest.duration_s,
        agvs: first.map(row => ({ agv_id: row.agv_id, battery_soc_pct: row.battery_soc_pct,
          operating_state: row.operating_state, task_id: row.task_id })),
        tasks: matches.map(item => item.task_id), matches: matches.map(item =>
          `${item.agv_id} ↔ ${item.task_id}${item.order ? ` (giữ chỗ, việc kế thứ ${item.order})` : ''}`) } });
    lateMatched.clear();
    // Nhiệm vụ đến sau (kịch bản Cơ bản) chỉ ghi ghép đúng lúc nó đến; va kệ ghi theo nhật ký điều phối.
    for (const item of matches.filter(entry => !hasDispatchFrames() && !arrivesLater(entry.task_id))) record({ category: 'matching', action: 'matched', agv_id: item.agv_id,
      task_id: item.task_id, summary: `${item.agv_id} ↔ ${item.task_id}: ${item.from} → ${item.to}, ${item.payload_kg} kg`,
      details: { scenario: kind, pickup: item.from, destination: item.to, payload_kg: item.payload_kg,
        source: kind === 'basic' ? 'Thuật toán ghép cặp' : 'Dataset kịch bản' } });
  }
  const arrivesLater = taskId => (data.manifest.scenario_tasks || []).some(task => task.task_id === taskId && task.at_s > 0);
  const lateMatched = new Set();
  function logDistances(snapshot, trigger) {
    for (const row of snapshot.agvs) record({ category: 'route', action: 'distance', agv_id: row.agv_id,
      task_id: row.task_id || null,
      summary: `${row.agv_id} đã đi ${rounded(row.distance_traveled_m || 0)} m đến giây ${snapshot.feed.sample_elapsed_s}`,
      details: { scenario: kind, reason: STOP_REASONS[trigger] || trigger, sample_elapsed_s: snapshot.feed.sample_elapsed_s,
        distance_traveled_m: row.distance_traveled_m ?? null, battery_soc_pct: row.battery_soc_pct ?? null,
        operating_state: row.operating_state, route_id: row.route_id || null } });
  }
  function trackRoutes(snapshot) {
    const s = snapshot.feed.sample_elapsed_s;
    for (const row of snapshot.agvs) {
      const previous = routeSeen.get(row.agv_id) || null;
      if (row.route_id && row.route_id !== previous) {
        const steps = routes.get(row.route_id) || [];
        record({ category: 'route', action: 'started', agv_id: row.agv_id, task_id: row.task_id || null,
          summary: `${row.agv_id} chạy lộ trình ${row.route_id} (${steps.length} đoạn)`,
          details: { scenario: kind, route_id: row.route_id, sample_elapsed_s: s,
            destination_node_id: row.destination_node_id || null, edge_path: steps.map(step => step.edge_id),
            length_m: rounded(steps.reduce((sum, step) => sum + Number(step.length_m || 0), 0)) } });
      }
      routeSeen.set(row.agv_id, row.route_id || null);
    }
    const waiting = new Set(snapshot.traffic.waiting_agvs);
    for (const agvId of waiting) if (!heldSeen.has(agvId)) {
      heldSeen.add(agvId);
      awaitingMovement.set(agvId, s);
      record({ category: 'route', action: 'held', agv_id: agvId,
        summary: `${agvId} dừng chờ vì đường ${snapshot.traffic.blocked_edges.join(', ')} bị phong tỏa`,
        details: { scenario: kind, sample_elapsed_s: s, blocked_edges: snapshot.traffic.blocked_edges } });
    }
    for (const agvId of [...heldSeen]) if (!waiting.has(agvId)) heldSeen.delete(agvId);
    if (snapshot.feed.mode === 'running') for (const [agvId, heldAt] of awaitingMovement) {
      const row = snapshot.agvs.find(item => item.agv_id === agvId);
      if (row && !waiting.has(agvId) && row.speed_mps > 0 &&
          row.elapsed_s >= firstBlockedEntry.get(agvId)) {
        record({ category: 'route', action: 'released', agv_id: agvId, task_id: row.task_id || null,
          summary: `${agvId} tiếp tục di chuyển sau khi chờ đường`,
          details: { scenario: kind, history_run_id: historyRunId, sample_elapsed_s: s,
            held_at_s: heldAt, waited_s: s - heldAt, current_edge_id: row.current_edge_id } });
        awaitingMovement.delete(agvId);
      }
    }
    for (const plan of snapshot.traffic.route_assessments) {
      const key = `${plan.agv_id}:${plan.ok}`;
      if (assessedSeen.has(key)) continue;
      assessedSeen.add(key);
      record({ category: 'route', action: 'reroute_checked', agv_id: plan.agv_id,
        status: plan.ok ? 'success' : 'failure',
        summary: `${plan.agv_id}: ${plan.ok ? 'có đường tránh' : 'không có đường tránh'} (${plan.from} → ${plan.to})`,
        details: { scenario: kind, sample_elapsed_s: s, from: plan.from, to: plan.to,
          edge_path: plan.edge_path, reason: plan.reason } });
    }
  }
  function evaluate(snapshot) {
    evalSampleS = snapshot.feed.sample_elapsed_s;
    const sampleS = evalSampleS;
    alertService.evaluate({ map, agvs, tasks: simTasks, snapshot: { epoch: alertEpoch,
      feed: { run_id: snapshot.run_id, source: 'simulation', mode: snapshot.feed.mode, sample_elapsed_s: sampleS,
        collision_rack_id: data.manifest.collision_rack_id, cargo_drop: snapshot.cargo_drop_confirmation,
        report_overdue: snapshot.report_overdue, service_overdue: snapshot.service_overdue,
        drift: kind === 'shelf_collision' && drift.has(sampleS) && sampleS < faultS ? { agv_id: 'AGV-02', offset_m: drift.get(sampleS) } : null },
      agvs: snapshot.agvs.map(row => ({ ...row, elapsed_s: sampleS, source: 'simulation' })) } });
    trackRoutes(snapshot);
    if (snapshot.motor_fault && motorResolved === null && !motorLogged && !quiet) {
      motorLogged = true;
      record({ category: 'incident', action: 'motor_fault_opened', agv_id: snapshot.motor_fault.agv_id,
        summary: `Lập hồ sơ: ${snapshot.motor_fault.agv_id} lỗi động cơ, chờ xử lý`,
        details: { scenario: kind, sample_elapsed_s: sampleS, fault_code: basicScenario.FAULT.code } });
    }
    if (startedLogged && historyRunId && !quiet) {
      if (hasDispatchFrames()) logShelf(sampleS);
      for (const task of data.manifest.scenario_tasks || []) if (task.at_s > 0 && sampleS >= task.at_s && !lateMatched.has(task.task_id)) {
        lateMatched.add(task.task_id);
        record({ category: 'matching', action: 'matched', agv_id: task.agv_id, task_id: task.task_id,
          summary: `${task.agv_id} ↔ ${task.task_id}: ${task.from} → ${task.to}, ${task.payload_kg} kg`,
          details: { scenario: kind, sample_elapsed_s: sampleS, pickup: task.from, destination: task.to, payload_kg: task.payload_kg,
            source: 'Thuật toán ghép cặp' } });
      }
      for (const event of snapshot.allEvents) if (!eventSeen.has(event.event_id)) {
        eventSeen.add(event.event_id);
        record({ category: 'event', action: 'event', agv_id: event.agv_id, task_id: event.task_id,
          summary: `${event.agv_id} · ${event.event_type} · giây ${event.elapsed_s}`,
          details: { ...event, scenario: kind, history_run_id: historyRunId, sample_elapsed_s: event.elapsed_s } });
      }
      const positionStage = stage === 'closed' ? 'cleared' : ['repairing', 'repaired'].includes(stage) ? 'maintenance' : null;
      const newSample = lastPositionSample !== sampleS;
      if (newSample || (kind === 'cargo_dropped' && lastPositionStage !== positionStage)) {
        const rows = newSample ? snapshot.agvs : snapshot.agvs.filter(row => row.agv_id === droppedCargo?.agv_id);
        for (const row of rows) record({ category: 'position', action: 'position', agv_id: row.agv_id,
          task_id: row.task_id || null, summary: `${row.agv_id} tại (${row.x_m}, ${row.y_m}) m · giây ${sampleS}`,
          details: { scenario: kind, history_run_id: historyRunId, sample_elapsed_s: sampleS,
            source_elapsed_s: row.elapsed_s, x_m: row.x_m, y_m: row.y_m, heading_deg: row.heading_deg,
            speed_mps: row.speed_mps, current_edge_id: row.current_edge_id, current_node_id: row.current_node_id,
            operating_state: row.operating_state, task_phase: row.task_phase, fault_code: row.fault_code,
            load_state: row.load_state, payload_kg: row.payload_kg, distance_traveled_m: row.distance_traveled_m,
            traffic_hold: row.traffic_hold || null } });
        lastPositionSample = sampleS;
        lastPositionStage = positionStage;
      }
    }
  }

  function remember(snapshot) {
    const t = snapshot.feed.sample_elapsed_s;
    while (trail.length && trail.at(-1).t >= t) trail.pop();
    if (hasDispatchFrames() && t > 0) {
      const motions = shelf.frames.get(t)?.motion || [], interval = data.manifest.sample_interval_s;
      const times = [...new Set(motions.flatMap(motion => motion.path.map(point => point.u)))].filter(u => u > 0 && u < 1).sort((a, b) => a - b);
      for (const u of times) {
        const second = t - interval + u * interval;
        if (trail.length && trail.at(-1).t >= second) continue;
        trail.push({ t: second, p: motions.map(motion => {
          const row = trafficBoundary.at(motion.path, u);
          return [motion.id, row.x_m, row.y_m, row.heading_deg];
        }) });
      }
    }
    trail.push({ t, p: snapshot.agvs.map(row => [row.agv_id, row.x_m, row.y_m, row.heading_deg]) });
    while (trail.length > (hasDispatchFrames() ? TRAIL_LIMIT * 8 : TRAIL_LIMIT)) trail.shift();
  }
  function current({ touch = true } = {}) {
    if (touch) lastAccess = Date.now();
    if (tasksCleared) {
      const snapshot = snapshotAt(0, 'paused');
      return { ...snapshot, tasks_cleared: true, routes: [], events: [], sim_tasks: [], trail: [], alerts: [], alerts_recent: [],
        agvs: snapshot.agvs.map(row => ({ ...row, operating_state: 'idle', task_id: null, task_phase: null,
          route_id: null, destination_node_id: null })) };
    }
    const before = wasMode;
    const elapsed = elapsedMs();
    // Khi chạy nhanh, các mốc 2 giây ở giữa hai lần hỏi vẫn phải được đánh giá để không bỏ sót cảnh báo.
    if (lastEvalMs !== null && elapsed < lastEvalMs) restartAlerts();
    else if (lastEvalMs !== null) {
      const last = Math.floor(lastEvalMs / 2000), target = Math.floor(elapsed / 2000);
      for (let step = last + 1; step < target; step++) {
        const between = snapshotAt(step * 2000, 'running');
        evaluate(between); remember(between);
      }
    }
    remember(snapshotAt(Math.floor(elapsed / 2000) * 2000, 'running'));
    const snapshot = snapshotAt(elapsed);
    evaluate(snapshot); lastEvalMs = elapsed;
    if (before === 'running' && mode !== 'running') {
      const finished = mode === 'finished';
      record({ category: 'session', action: finished ? 'finished' : 'auto_paused',
        summary: finished ? `Phiên đã chạy hết dữ liệu (${snapshot.feed.duration_s} giây)`
          : `Phiên tự dừng ở giây ${snapshot.feed.sample_elapsed_s}: AGV-02 dừng do sự cố`,
        details: { scenario: kind, sample_elapsed_s: snapshot.feed.sample_elapsed_s } });
      logDistances(snapshot, finished ? 'finished' : 'auto_paused');
    }
    wasMode = mode;
    if (historyRunId && !quiet) {
      const checkpoint = { scenario: kind, elapsed_ms: Math.round(elapsed), speed, stage, zone_confirmed: zoneConfirmed,
        release_offsets: [...releaseOffsets], awaiting_movement: [...awaitingMovement],
        held_agvs: [...heldSeen], event_ids: [...eventSeen], sample_elapsed_s: snapshot.feed.sample_elapsed_s,
        recovery: recovery ? { recorded_s: recovery.recorded_s, logged: recovery.logged, cargo: recovery.cargo,
          replacement_s: recovery.replacement_s, match_logged: recovery.match_logged,
          ...(recovery.handling ? { handling: recovery.handling } : {}) } : null,
        reopened_s: reopenedS, swap: swapState, released_s: releaseS,
        ...(kind === 'cargo_dropped' ? { mode, cargo_recovered: cargoRecovered, agv_clearance: agvClearance } : {}) };
      const signature = JSON.stringify(checkpoint);
      if (signature !== lastCheckpoint) {
        const saved = record({ category: 'session', action: 'checkpoint',
          summary: `Lưu tiến độ mô phỏng tại giây ${snapshot.feed.sample_elapsed_s}`, details: checkpoint });
        if (saved !== null) lastCheckpoint = signature;
      }
    }
    return { ...snapshot, trail: trail.slice(), alerts: alertService.list({ activeOnly: true }),
      alerts_recent: alertService.list({ limit: 20, currentContextOnly: kind === 'cargo_dropped' }) };
  }
  function control(action, value, replayedFrom) {
    if (action === 'start' && importedPlan?.requiresApproval && !importedPlan.approved)
      throw Object.assign(new Error('Quản trị viên cần duyệt kế hoạch trước khi chạy.'), { status: 409 });
    if (action === 'replay') {
      if (kind !== 'cargo_dropped' || stage !== 'closed' || !historyRunId)
        throw Object.assign(new Error('Cần đóng sự cố rớt hàng trước khi phát lại.'), { status: 409 });
      const priorRun = historyRunId;
      control('reset');
      return control('start', undefined, priorRun);
    }
    if (action === 'clear_tasks') {
      if (incidentOpen())
        throw Object.assign(new Error('Sự cố đang xử lý; cần đóng sự cố trước khi xóa nhiệm vụ.'), { status: 409 });
      control('reset');
      tasksCleared = true;
      record({ category: 'session', action: 'tasks_cleared', summary: 'Xóa danh sách nhiệm vụ của phiên mô phỏng',
        details: { scenario: kind } });
      return current();
    }
    if (tasksCleared && action === 'start')
      throw Object.assign(new Error('Danh sách nhiệm vụ đã xóa. Bấm Khôi phục danh sách hoặc Đặt lại trước khi chạy.'), { status: 409 });
    let elapsed = elapsedMs();
    // Phiên vừa tự dừng/hết dữ liệu: ghi nhận trước khi xử lý lệnh mới của người dùng.
    if (wasMode === 'running' && mode !== 'running') { current(); elapsed = elapsedMs(); }
    // Khi có sự cố, phiên vẫn chạy/tạm dừng/tiếp tục được; chỉ không đặt lại khi hồ sơ chưa đóng.
    if (action === 'reset' && incidentOpen())
      throw Object.assign(new Error('Sự cố đang xử lý; cần đóng sự cố trước khi đặt lại.'), { status: 409 });
    if (action === 'start') {
      if (mode === 'running') return current();
      if (mode === 'finished') {
        if (incidentOpen()) throw Object.assign(new Error('Cần đóng sự cố trước khi phát lại.'), { status: 409 });
        if (kind === 'cargo_dropped') replayedFrom = historyRunId;
        endCargoAlertContext();
        elapsedBeforeMs = 0; startedLogged = false; releaseOffsets.clear(); clearDetours(); clearRecovery(); stage = null; zoneConfirmed = false;
        motorLogged = false; if (kind === 'basic') buildBasic(null);
        if (isShelf()) buildShelf();
        if (isSwap()) buildSwap();
        cargoRecovered = false; agvClearance = null;
        restartAlerts();
      }
      if (!startedLogged) logStarted(replayedFrom);
      else record({ category: 'session', action: 'resumed', summary: `Tiếp tục phiên ở giây ${Math.floor(elapsed / 2000) * 2}`,
        details: { scenario: kind, sample_elapsed_s: Math.floor(elapsed / 2000) * 2, speed } });
      if (!historyRunId) historyRunId = crypto.randomUUID();
      startedMono = now(); mode = 'running';
    } else if (action === 'pause') {
      const snapshot = snapshotAt(elapsed, 'running');
      elapsedBeforeMs = elapsed; startedMono = 0; mode = 'paused';
      record({ category: 'session', action: 'paused', summary: `Tạm dừng phiên ở giây ${snapshot.feed.sample_elapsed_s}`,
        details: { scenario: kind, sample_elapsed_s: snapshot.feed.sample_elapsed_s } });
      logDistances(snapshot, 'paused');
    } else if (action === 'reset') {
      const snapshot = snapshotAt(elapsed);
      if (elapsed > 0) { record({ category: 'session', action: 'reset',
        summary: `Đặt lại phiên (đang ở giây ${snapshot.feed.sample_elapsed_s})`,
        details: { scenario: kind, sample_elapsed_s: snapshot.feed.sample_elapsed_s } });
        logDistances(snapshot, 'reset'); }
      endCargoAlertContext();
      elapsedBeforeMs = 0; startedMono = 0; mode = 'paused'; startedLogged = false;
      releaseOffsets.clear(); clearDetours(); clearRecovery(); stage = null; zoneConfirmed = false; historyRunId = null;
      cargoRecovered = false; agvClearance = null; tasksCleared = false;
      motorLogged = false; if (kind === 'basic') buildBasic(null);
      if (isShelf()) buildShelf();
      if (isSwap()) buildSwap();
    } else if (action === 'speed') { if (![1, 2, 4, 8, 16, 32].includes(Number(value))) throw Object.assign(new Error('Tốc độ không hợp lệ.'), { status: 400 });
      if (mode === 'running') { elapsedBeforeMs = elapsed; startedMono = now(); }
      speed = Number(value);
      record({ category: 'session', action: 'speed_changed', summary: `Đổi tốc độ mô phỏng sang ${speed}×`,
        details: { scenario: kind, speed } }); }
    else throw Object.assign(new Error('Lệnh mô phỏng không hợp lệ.'), { status: 400 });
    wasMode = mode;
    return current();
  }
  function select(type) {
    if (incidentOpen()) throw Object.assign(new Error('Phiên đang có sự cố cần xử lý.'), { status: 409 });
    if (mode === 'running') current();
    if (!TYPES[type]) throw Object.assign(new Error('Kịch bản chưa được hỗ trợ.'), { status: 400 });
    endCargoAlertContext();
    // Danh sách tự nhập dùng được cho kịch bản Cơ bản và Hết pin: đổi qua lại không làm mất kế hoạch.
    const plan = ['basic', 'battery_depleted'].includes(type) ? importedPlan : null;
    load(type);
    if (plan) applyPlan(plan);
    record({ category: 'session', action: 'scenario_loaded', summary: `Nạp kịch bản "${SCENARIO_NAMES[type] || type}"`,
      details: { scenario: type, scenario_name: SCENARIO_NAMES[type] || type } });
    return current();
  }
  function releaseWaiting(elapsed) {
    for (const [agvId, firstS] of firstBlockedEntry) if (elapsed >= firstS * 1000 && !detours.get(agvId)?.ok && !releaseOffsets.has(agvId))
      releaseOffsets.set(agvId, elapsed - (firstS - data.manifest.sample_interval_s) * 1000);
  }
  // Va kệ, hàng hư hỏng: đã có hàng thay ở điểm lấy thì đưa nhiệm vụ vào ghép lại.
  function replacementReady() {
    if (kind !== 'shelf_collision' || recovery?.cargo !== 'damaged')
      throw Object.assign(new Error('Phiên này không có nhiệm vụ đang chờ hàng thay.'), { status: 409 });
    if (recovery.replacement_s !== null) throw Object.assign(new Error('Đã ghi nhận hàng thay.'), { status: 409 });
    if (wasMode === 'running') current();
    const interval = data.manifest.sample_interval_s;
    recovery.replacement_s = Math.max(recovery.recover_s, Math.floor(elapsedMs() / (interval * 1000)) * interval);
    buildShelf();
    keepRunning();
    return current();
  }
  function setStage(next, zone = false, service = null, cargoStatus = {}) {
    if (kind === 'basic') load('shelf_collision');
    const faultMs = (droppedCargo?.elapsed_s ?? faultS) * 1000;
    if (!quiet && wasMode === 'running') current();
    const elapsed = Math.max(elapsedMs(), faultMs);
    if (isSwap()) {
      const interval = data.manifest.sample_interval_s, s = Math.floor(elapsed / (interval * 1000)) * interval;
      if (cargoStatus.dispatched && !swapState) swapState = { dispatched_s: s,
        arrives_s: s + Math.ceil(BRING_S / interval) * interval, services: [] };
      // Mỗi lần nhân viên ghi đã lắp pin (kể cả lắp lại sau khi chạy thử không đạt) là một mốc mới.
      if (service && swapState && (cargoStatus.service_count ?? 1) > swapState.services.length)
        swapState.services.push({ s, soc: service.battery_soc_pct });
    }
    // Ghi mốc báo cáo để lập chuyển động phục hồi; va kệ cập nhật giờ về trạm sau khi điều phối giao thông.
    let recorded = false;
    // Báo cáo trước bị từ chối mà hàng chưa được xếp lại thì báo cáo mới quyết định lại cách xử lý.
    if ((RECOVERABLE.includes(kind) || RESUMABLE.includes(kind)) && (!recovery || (RESUMABLE.includes(kind) && stage === 'rejected' && !resume))
      && next && !['closed', 'rejected'].includes(next)) {
      recovery = makeRecovery(elapsed / 1000, quiet, cargoStatus); recorded = true;
    }
    if (recovery && kind === 'shelf_collision') {
      if (cargoStatus.assessment && !recovery.logged) recovery.cargo = cargoStatus.assessment;
      if (cargoStatus.replacement_s != null && recovery.replacement_s === null) recovery.replacement_s = cargoStatus.replacement_s;
    }
    // Quản trị viên xác nhận an toàn: mở lại đường ngay, xe đang chờ đi tiếp.
    // Xe đã về trạm thì đường đã tự mở (hồ sơ cũng ghi vậy), không tính là một lần mở mới.
    const returned = Boolean(recovery) && recovery.recover_s !== null && elapsed >= recovery.recover_s * 1000;
    if (kind === 'shelf_collision' && cargoStatus.reopened && reopenedS === null && !returned) {
      const interval = data.manifest.sample_interval_s;
      reopenedS = Math.floor(elapsed / (interval * 1000)) * interval;
      releaseWaiting(elapsed);
      replanMission();
      record({ category: 'route', action: 'unblocked', agv_id: faultedAgvId(),
        summary: `Mở lại ${faultEdgeId} sau khi xác nhận hiện trường an toàn`,
        details: { scenario: kind, sample_elapsed_s: reopenedS, edge_id: faultEdgeId } });
    }
    if (cargoStatus.recovered) cargoRecovered = true;
    if (cargoStatus.clearance) agvClearance = cargoStatus.clearance;
    if (next === 'closed' && stage !== 'closed' && !(RESUMABLE.includes(kind) && recovery)) {
      // Xe đang chờ (không có đường vòng) được đi tiếp; xe đã đi vòng giữ nguyên lộ trình mới.
      // Rớt hàng đã tự mở đường lúc xếp lại hàng (planCargoResume) nên không tính lại ở đây.
      releaseWaiting(elapsed);
    }
    if ((isShelf() || isSwap()) && next === 'closed' && stage !== 'closed' && releaseS === null) {
      const interval = data.manifest.sample_interval_s;
      releaseS = Math.floor(elapsed / (interval * 1000)) * interval;
    }
    stage = next; zoneConfirmed = Boolean(zone);
    if (isShelf()) buildShelf();
    if (isSwap()) buildSwap();
    // Mở đường hoặc mở khóa AGV làm việc đang chờ chạy được, nên phiên đã chạy hết thì chạy tiếp.
    if (recorded || ((isShelf() || isSwap()) && !quiet && durationMs() > elapsedBeforeMs)) keepRunning();
    // Đổi bước xử lý sự cố không làm dừng phiên: trạng thái AGV tiếp tục cập nhật.
    if (mode === 'running') return current();
    if (mode !== 'finished') elapsedBeforeMs = Math.max(faultMs, elapsedBeforeMs);
    startedMono = 0; wasMode = mode; return current(); }
  // Dựng lại phiên từ hồ sơ sự cố đã lưu (sau khi máy chủ khởi động lại): không ghi trùng lịch sử.
  function restore({ status, zoneConfirmed: zone = false, incident_id = null, agv_id = null, alerts = [], history_run_id = null,
    scenario = 'shelf_collision', battery_service = null, cargoStatus = {} }) {
    quiet = true;
    try {
      load(scenario); startedLogged = true;
      const entries = history?.entriesOf?.(row => row.session_id === id) || [];
      const relevant = history_run_id ? entries.filter(row => row.details?.history_run_id === history_run_id) : entries;
      const checkpoint = relevant.filter(row => row.category === 'session' && row.action === 'checkpoint').at(-1);
      const latestStart = relevant.filter(row => row.category === 'session' && row.action === 'started').at(-1);
      historyRunId = history_run_id || checkpoint?.details?.history_run_id || latestStart?.details?.history_run_id || null;
      const saved = new Map(alerts.map(alert => [alert.id, { ...alert, incident_id }]));
      // Biên bản là ảnh chụp lúc báo cáo. Người vận hành có thể đánh dấu
      // đã xem sau đó, nên áp dụng các cập nhật đã ghi theo đúng ID của phiên.
      for (const entry of relevant.filter(row => row.category === 'alert')) {
        if (scenario === 'cargo_dropped' && entry.action === 'opened' && !saved.has(entry.details.alert_id)) {
          const d = entry.details;
          saved.set(d.alert_id, { id: d.alert_id, key: d.key, type: d.type, severity: d.severity,
            title: d.title, status: 'active', agv_ids: d.agv_ids, task_id: entry.task_id,
            started_at: d.started_at || entry.at, details: d });
        }
        const alert = saved.get(entry.details.alert_id);
        if (!alert) continue;
        if (entry.action === 'acknowledged') {
          alert.acknowledged_by = entry.details.acknowledged_by || entry.actor;
          alert.acknowledged_at = entry.details.acknowledged_at || alert.acknowledged_at || entry.at;
        } else if (entry.action === 'cleared') {
          alert.status = 'cleared';
          alert.cleared_at = entry.details.cleared_at || alert.cleared_at || entry.at;
          alert.clear_reason = entry.details.clear_reason;
        } else if (entry.action === 'linked') {
          alert.incident_id = entry.details.incident_id;
        }
      }
      alertService.restoreSavedAlerts([...saved.values()]);
      if (checkpoint && checkpoint.details.scenario === scenario) {
        elapsedBeforeMs = checkpoint.details.elapsed_ms;
        speed = checkpoint.details.speed || 1;
        releaseOffsets = new Map(checkpoint.details.release_offsets || []);
        awaitingMovement.clear();
        for (const [agv, since] of checkpoint.details.awaiting_movement || []) awaitingMovement.set(agv, since);
        heldSeen.clear();
        for (const agv of checkpoint.details.held_agvs || []) heldSeen.add(agv);
        lastPositionSample = checkpoint.details.sample_elapsed_s;
        const saved_recovery = checkpoint.details.recovery;
        if (saved_recovery) {
          recovery = makeRecovery(saved_recovery.recorded_s, saved_recovery.logged,
            { handling: saved_recovery.handling, assessment: saved_recovery.cargo });
          recovery.cargo = saved_recovery.cargo ?? recovery.cargo;
          recovery.replacement_s = saved_recovery.replacement_s ?? null;
          recovery.match_logged = saved_recovery.match_logged ?? saved_recovery.logged;
        }
        reopenedS = checkpoint.details.reopened_s ?? null;
        swapState = checkpoint.details.swap ? structuredClone(checkpoint.details.swap) : null;
        releaseS = checkpoint.details.released_s ?? null;
        if (scenario === 'cargo_dropped' && checkpoint.details.mode === 'finished') mode = 'finished';
      }
      if (scenario === 'shelf_collision' || scenario === 'battery_depleted') {
        for (const entry of relevant) if (entry.details?.log_id) shelfLogged.add(entry.details.log_id);
        if (scenario === 'shelf_collision') buildShelf();
        else {
          if (latestStart?.details.plan) importedPlan = { ...structuredClone(latestStart.details.plan), requiresApproval: false };
          buildSwap();
        }
      }
      if (scenario === 'cargo_dropped') {
        stage = status || null;
        zoneConfirmed = Boolean(zone);
        cargoRecovered = Boolean(cargoStatus.recovered);
        agvClearance = cargoStatus.clearance || null;
        if (stage) elapsedBeforeMs = Math.max((droppedCargo?.elapsed_s ?? faultS) * 1000, elapsedBeforeMs);
        // Có hồ sơ nhưng thiếu mốc ghi nhận trong checkpoint: coi sự cố được ghi nhận ở thời điểm khôi phục.
        if (stage && stage !== 'closed' && !recovery) recovery = makeRecovery(elapsedBeforeMs / 1000, true, cargoStatus);
        if (stage === 'closed' && checkpoint?.details.stage !== 'closed' && !recovery) {
          for (const [agvId, firstS] of firstBlockedEntry) if (elapsedBeforeMs >= firstS * 1000 && !detours.get(agvId)?.ok)
            releaseOffsets.set(agvId, elapsedBeforeMs - (firstS - data.manifest.sample_interval_s) * 1000);
        }
        lastPositionStage = checkpoint?.details.stage === 'closed' ? 'cleared'
          : ['repairing', 'repaired'].includes(checkpoint?.details.stage) ? 'maintenance' : null;
      } else {
        const savedElapsed = elapsedBeforeMs;
        setStage(status, zone, battery_service, cargoStatus);
        if (incident_id && agv_id) alertService.linkIncident({ agv_id, incident_id });
        if (checkpoint) elapsedBeforeMs = savedElapsed;
      }
      lastEvalMs = elapsedBeforeMs;
      if (historyRunId) {
        for (const entry of entries) {
          if (entry.details?.history_run_id === historyRunId && entry.action === 'event')
            eventSeen.add(entry.details.event_id);
        }
        if (!checkpoint && scenario !== 'cargo_dropped') lastPositionSample = faultS;
      }
    } finally { quiet = false; }
    return current();
  }
  function clearDroppedCargo() {
    current();
    cargoRecovered = true;
    return current();
  }
  function acknowledgeAlert(alertId, actor) { current(); return alertService.acknowledge(alertId, actor); }
  function linkIncident(agvId, incidentId) { current(); return alertService.linkIncident({ agv_id: agvId, incident_id: incidentId }); }

  // Mẫu của AGV lỗi đúng tại mốc sự cố: hồ sơ lập lại sau khi xe đã về trạm vẫn ghi đúng hiện trường.
  const faultSample = () => ({ ...samples.get(faultS).find(row => row.agv_id === faultedAgvId()) });

  load('basic');
  function checkPlanChange() {
    elapsedMs();
    if (incidentOpen() || mode === 'running')
      throw Object.assign(new Error('Tạm dừng phiên và đóng sự cố trước khi đổi danh sách nhiệm vụ.'), { status: 409 });
  }
  // Đang ở kịch bản Hết pin thì danh sách tự nhập chạy trong kịch bản đó, không thì chạy Vận chuyển cơ bản.
  const planScenario = () => (isSwap() ? kind : 'basic');
  function applyPlan(plan) {
    importedPlan = plan; tasksCleared = false;
    if (isSwap()) buildSwap(); else buildBasic(null);
  }
  function preparePlan() {
    checkPlanChange(); load(planScenario()); tasksCleared = true;
    return current();
  }
  function usePlan(plan, { requiresApproval = false } = {}) {
    checkPlanChange();
    if (!plan.tasks?.length || !plan.result?.pairs?.length)
      throw Object.assign(new Error('Chưa có cặp AGV–nhiệm vụ hợp lệ để chạy.'), { status: 409 });
    const scenario = planScenario();
    load(scenario);
    // Danh sách không dựng được (ví dụ xe gặp nạn không có việc đầu) thì phiên trở lại bản gốc của kịch bản.
    try { applyPlan({ ...structuredClone(plan), requiresApproval }); } catch (error) { load(scenario); throw error; }
    return current();
  }
  function approvePlan(revision) {
    if (!importedPlan || importedPlan.revision !== revision)
      throw Object.assign(new Error('Kế hoạch đã đổi. Tải lại và duyệt kế hoạch mới.'), { status: 409 });
    if (importedPlan.approved) return current();
    importedPlan.approved = true;
    return control('start');
  }
  return { id, owner, current, control, select, setStage, restore, replacementReady, clearDroppedCargo, acknowledgeAlert, linkIncident,
    faultSample, resolveMotorFault, checkPlanChange, preparePlan, usePlan, approvePlan,
    get hasImportedPlan() { return importedPlan !== null; },
    get scenario() { return kind; }, get historyRunId() { return historyRunId; }, get lastAccess() { return lastAccess; } };
}
module.exports = { createSandbox };
