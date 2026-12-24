// Danh sách nhiệm vụ tự nhập của phần Mô phỏng và kết quả ghép AGV. Chỉ giữ trong bộ nhớ theo từng tài khoản:
// không đọc, không ghi nhiệm vụ / điều phối / hồ sơ của hệ thống đang vận hành thật.
const path = require('node:path');
const taskStore = require('./task-store');
const matchingService = require('./matching-service');
const simulationStore = require('./simulation-store');
const queuePlanner = require('./dispatch-queue');
const crypto = require('node:crypto');

const DEMO = path.resolve(__dirname, '../../data/agv/simulation-demo');

// Đội xe giả định: mọi AGV rảnh tại trạm sạc của mình, pin bằng mức đầu ca của dataset mô phỏng.
function fleet(map, agvs) {
  const first = simulationStore.loadDataset(map, agvs, DEMO, { acceptSameGeometry: true }).telemetry.filter(row => row.elapsed_s === 0);
  return agvs.map(agv => ({ agv_id: agv.agv_id, status: 'idle',
    current_node_id: (map.stations || []).find(station => station.id === agv.charging_station_id)?.node_id || '',
    battery_pct: first.find(row => row.agv_id === agv.agv_id)?.battery_soc_pct ?? 100 }));
}

function createPlanner() {
  const plans = new Map();
  const view = (owner, map, agvs) => {
    const plan = plans.get(owner);
    return { file_name: plan?.file_name || null, tasks: plan?.tasks || [], result: plan?.result || null,
      revision: plan?.revision || null, approved: Boolean(plan?.approved),
      imported_at: plan?.imported_at || null, fleet: fleet(map, agvs) };
  };
  function calculate(plan, map, agvs, flaggedAgvs = []) {
    const states = fleet(map, agvs);
    const first = matchingService.preview({ tasks: plan.tasks, agvs, map, states,
      source: 'simulation_import', now: plan.imported_at, flaggedAgvs });
    if (!first.ok) throw Object.assign(new Error('Không ghép được.'), { status: 400, errors: first.errors });
    const fixed = new Set(first.pairs.map(pair => pair.task_id));
    const snapshot = { run_id: 'IMPORT-PREVIEW', sample_elapsed_s: 0, interval_s: 2, speed: 1,
      agvs: states.map(state => {
        const agv = agvs.find(item => item.agv_id === state.agv_id), node = map.nodes.find(item => item.id === state.current_node_id);
        return { agv_id: agv.agv_id, operating_state: 'idle', current_node_id: node.id, current_edge_id: null,
          x_m: node.x_m, y_m: node.y_m, battery_soc_pct: state.battery_pct,
          battery_energy_wh: Number(agv.battery_capacity_wh) * state.battery_pct / 100 };
      }) };
    const queued = queuePlanner.buildPlan({ tasks: plan.tasks.filter(task => !fixed.has(task.task_id)), allTasks: plan.tasks,
      fixed: first.pairs, agvs, map, states, snapshot, records: [], flagged: flaggedAgvs, now: plan.imported_at });
    const assignments = [...first.pairs.map(pair => ({ ...pair, order: 1, after_task_id: null, reserved: false })),
      ...queued.queue.map(entry => ({ ...entry, order: entry.order + (first.pairs.some(pair => pair.agv_id === entry.agv_id) ? 1 : 0), reserved: true }))];
    const assigned = new Set(assignments.map(item => item.task_id));
    const waiting = plan.tasks.filter(task => !assigned.has(task.task_id)).map(task => ({ task_id: task.task_id,
      reason: queued.unplaced.find(item => item.task_id === task.task_id)?.reason || first.waiting.find(item => item.task_id === task.task_id)?.reason || 'Nhiệm vụ đang bị hoãn.' }));
    plan.result = { ...first, assignments, queue: queued.queue, waiting };
    plan.revision = crypto.randomUUID(); plan.approved = false;
  }
  return {
    view,
    // Cùng bộ kiểm tra file với trang Nhiệm vụ thật; file mới thay toàn bộ danh sách của phiên.
    load(owner, { rows, file_name }, map, agvs, now = Date.now()) {
      const { tasks, errors } = taskStore.importRows(rows, map, now);
      if (errors.length) throw Object.assign(new Error('File nhiệm vụ chưa hợp lệ.'), { status: 400, errors });
      const plan = { file_name: String(file_name || '').slice(0, 200) || null, tasks, imported_at: now, result: null };
      calculate(plan, map, agvs);
      plans.set(owner, plan);
      return view(owner, map, agvs);
    },
    match(owner, map, agvs, flaggedAgvs = []) {
      const plan = plans.get(owner);
      if (!plan) throw Object.assign(new Error('Chưa có danh sách nhiệm vụ để ghép.'), { status: 409 });
      calculate(plan, map, agvs, flaggedAgvs);
      return view(owner, map, agvs);
    },
    approve(owner, revision, map, agvs) {
      const plan = plans.get(owner);
      if (!plan || plan.revision !== revision) throw Object.assign(new Error('Kế hoạch đã đổi. Tải lại và duyệt kế hoạch mới.'), { status: 409 });
      plan.approved = true; return view(owner, map, agvs);
    },
    clear(owner, map, agvs) { plans.delete(owner); return view(owner, map, agvs); }
  };
}

module.exports = { createPlanner };
