// Điều phối: biến đề xuất ghép cặp (3.0) thành phân công thật, theo từng "đợt" (round).
// Mỗi đợt lấy trạng thái AGV hiện tại từ kênh D5, ghép các nhiệm vụ đang chờ với các xe đang rảnh, rồi giao việc.
// Nhiệm vụ còn lại được giữ chỗ nối tiếp cho từng xe (dispatch-queue): dỡ hàng xong là xe chạy thẳng từ dock
// sang việc kế tiếp, hết việc mới về trạm. Chế độ tự động: ghép và giữ chỗ ngay khi có nhiệm vụ chờ mới.
const { localParts, shiftOf } = require('./activity-log');
const { fingerprint } = require('./matching-preview-version');
const queuePlan = require('./dispatch-queue');
const { uniqueRecord, shiftRecord } = require('./dynamic-simulation');
function createDispatcher({ taskStore, warehouseStore, simulationRuntime, matchingService, dynamic, hub, feeder, loadAgvs, now = () => new Date(), audit = null,
  flaggedAgvs = () => [] }) {
  let auto = false;
  let lastEvaluation = null;
  let lastAutoKey = '';
  let autoPaused = false;
  let lastPlanKey = '';

  function httpError(message, status, details = {}) { return Object.assign(new Error(message), { status, ...details }); }
  // Gồm cả lệnh của các lần chạy trước khi đặt lại.
  function allRecords() { return [...(dynamic.loadArchive?.() || []), ...dynamic.load().records]; }
  function nextRound(tasks = []) {
    return Math.max(0, ...allRecords().map(record => Number(record.round_no || 0)),
      ...tasks.filter(queuePlan.isQueued).map(task => Number(task.queued_round || 0))) + 1;
  }

  // Đề xuất đầy đủ: cặp giao ngay cho xe rảnh (chưa giữ chỗ) + hàng đợi nối tiếp cho các nhiệm vụ còn lại.
  function propose({ map, agvs, tasks, states, snapshot, prefer }) {
    const booked = new Set(tasks.filter(queuePlan.isQueued).map(task => task.queued_agv));
    const flagged = flaggedAgvs();
    const result = matchingService.preview({ tasks: tasks.filter(task => !queuePlan.isQueued(task)), agvs, map,
      states: states.map(state => booked.has(state.agv_id) && state.status === 'idle' ? { ...state, status: 'busy' } : state),
      source: 'simulation', flaggedAgvs: flagged });
    if (!result.ok) return result;
    const paired = new Set(result.pairs.map(pair => pair.task_id));
    const plan = queuePlan.buildPlan({ tasks: tasks.filter(task => !paired.has(task.task_id)), allTasks: tasks, agvs, map,
      records: dynamic.load().records, snapshot, states, flagged, fixed: result.pairs, prefer, now: now().getTime() });
    const usable = plan.vehicles.some(vehicle => vehicle.level === 'ok');
    const before = new Map(result.waiting.map(task => [task.task_id, task.reason]));
    return { ...result, queue: plan.queue,
      waiting: plan.unplaced.map(task => usable ? task : { ...task, reason: before.get(task.task_id) || task.reason }) };
  }

  function staleConflicts(pairs, proposal, tasks, agvs, states) {
    const proposed = new Map(proposal.pairs.map(pair => [pair.task_id, pair]));
    const waiting = new Map(proposal.waiting.map(task => [task.task_id, task.reason]));
    const byTask = new Map(tasks.map(task => [task.task_id, task]));
    const byAgv = new Map(agvs.map(agv => [agv.agv_id, agv]));
    const byState = new Map(states.map(state => [state.agv_id, state]));
    return pairs.map(pair => {
      const task = byTask.get(pair.task_id), agv = byAgv.get(pair.agv_id), state = byState.get(pair.agv_id);
      let reason;
      if (!task) reason = 'Nhiệm vụ đã bị xóa.';
      else if (task.assigned_agv) reason = `Nhiệm vụ đã được giao cho ${task.assigned_agv}.`;
      else if (task.hold_active) reason = 'Nhiệm vụ đang tạm hoãn.';
      else if (!matchingService.eligibleTask(task)) reason = `Trạng thái nhiệm vụ đã đổi: ${task.status}.`;
      else if (!agv) reason = 'AGV đã bị xóa.';
      else if (!agv.enabled) reason = 'AGV đã bị vô hiệu.';
      else if (flaggedAgvs().includes(agv.agv_id)) reason = 'AGV đang bị gắn cờ pin nghi lỗi.';
      else if (state?.status !== 'idle') reason = `AGV không còn rảnh (${state?.status || 'chưa có dữ liệu'}).`;
      else if (waiting.has(pair.task_id)) reason = waiting.get(pair.task_id);
      else if (proposed.get(pair.task_id)?.agv_id !== pair.agv_id) reason = 'Đề xuất mới đã chọn AGV khác.';
      else reason = 'Dữ liệu nhiệm vụ, AGV, bản đồ hoặc thời điểm mô phỏng đã thay đổi.';
      return { task_id: pair.task_id, agv_id: pair.agv_id, reason };
    });
  }

  const queuedFields = (task, entry, { at, roundNo, trigger }) => ({ ...task, queued_agv: entry.agv_id,
    queued_order: entry.order, queued_at: task.queued_at || at, queued_round: task.queued_round || roundNo,
    queued_trigger: task.queued_trigger || trigger, queued_eta_at: entry.eta_at || null, queued_late: Boolean(entry.late) });

  function auditQueue(summary, task, entry, actor, extra = {}) {
    audit?.({ category: 'matching', action: 'queue', actor: actor?.username ?? 'Hệ thống (tự động)',
      actor_role: actor?.role ?? 'system', agv_id: entry?.agv_id ?? task.queued_agv, task_id: task.task_id, summary,
      details: { order: entry?.order ?? null, after_task_id: entry?.after_task_id ?? null, eta_at: entry?.eta_at ?? null,
        late: entry?.late ?? null, ...extra } });
  }

  function matchDetails(pair, snapshot) {
    return { sample_elapsed_s: snapshot.sample_elapsed_s, soc_at_match_pct: pair.battery_pct,
      estimated_energy_wh: pair.estimated_energy_wh, energy_to_dropoff_wh: pair.energy_to_dropoff_wh,
      predicted_soc_after_dropoff_pct: pair.soc_after_dropoff_pct, reason: pair.reason, priority: pair.priority,
      candidates: pair.candidates };
  }

  function auditAssign({ pair, record, roundNo, trigger, actor, snapshot }) {
    audit?.({ category: 'matching', action: 'assign', actor: actor?.username ?? 'Hệ thống (tự động)',
      actor_role: actor?.role ?? 'system', agv_id: pair.agv_id, task_id: pair.task_id,
      summary: `Đợt ${roundNo}: ${pair.agv_id} ↔ ${pair.task_id}${record.chained_from ? ' (nối từ dock)' : trigger === 'auto' ? ' (tự động)' : ''}`,
      details: { round_no: roundNo, trigger, priority: pair.priority ?? null,
        pickup_node_id: record.pickup_node_id, destination_node_id: record.destination_node_id,
        empty_distance_m: pair.empty_distance_m, delivery_distance_m: pair.delivery_distance_m,
        battery_pct: pair.battery_pct, soc_after_dropoff_pct: pair.soc_after_dropoff_pct,
        estimated_energy_wh: pair.estimated_energy_wh, reason: pair.reason,
        candidates_considered: pair.candidates?.length ?? null, run_id: snapshot.run_id,
        sim_elapsed_s: snapshot.sample_elapsed_s, chained_from: record.chained_from ?? null } });
  }

  // pairs === null: nhận toàn bộ đề xuất (tự động). Ngược lại chỉ nhận các cặp/chỗ người dùng đã xem và chọn.
  function commit({ pairs = null, queue = null, expect = null, trigger = 'manual', actor = null } = {}) {
    return taskStore.withLock(() => {
      const map = warehouseStore.loadCurrentMap(), agvs = loadAgvs();
      const snapshot = simulationRuntime.current(map, agvs);
      feeder.sync(snapshot);
      const states = hub.matchingStates();
      const tasks = simulationRuntime.projectedTasks(taskStore.loadTasks(), map, agvs, snapshot);
      const prefer = new Map((queue || []).map(item => [item.task_id, item.agv_id]));
      const proposal = propose({ map, agvs, tasks, states, snapshot, prefer });
      if (!proposal.ok) throw httpError(proposal.errors[0], 409);
      const revision = fingerprint({ map, agvs, tasks, states, snapshot });
      // Chỉ giữ chỗ (không giao ngay) thì không cần đúng từng mẫu telemetry: xe đang chạy nên mẫu đổi liên tục.
      const strict = pairs === null || pairs.length > 0;
      if (expect && (expect.run_id !== snapshot.run_id || (strict &&
        (expect.dispatch_revision !== snapshot.dispatch_revision || expect.preview_revision !== revision)))) {
        throw httpError('Dữ liệu đề xuất ghép đã thay đổi. Hãy xem đề xuất mới và xác nhận lại.', 409,
          { refresh_required: true, conflicts: staleConflicts(pairs || [], proposal, tasks, agvs, states) });
      }
      lastEvaluation = { at: now().toISOString(), sample_elapsed_s: snapshot.sample_elapsed_s, trigger,
        proposed: proposal.pairs.length, waiting: proposal.waiting, available_agvs: proposal.available_agvs };
      const proposed = new Map(proposal.pairs.map(pair => [pair.task_id, pair]));
      let requested;
      if (pairs === null) requested = proposal.pairs;
      else {
        const ids = pairs.map(pair => pair.task_id), vehicles = pairs.map(pair => pair.agv_id);
        requested = pairs.map(pair => proposed.get(pair.task_id));
        if (new Set(ids).size !== ids.length || new Set(vehicles).size !== vehicles.length ||
          requested.some((pair, index) => !pair || pair.agv_id !== vehicles[index])) {
          throw httpError('Cặp ghép đã cũ hoặc không còn hợp lệ. Hãy tính lại.', 409,
            { refresh_required: true, conflicts: staleConflicts(pairs, proposal, tasks, agvs, states) });
        }
      }
      const planned = new Map(proposal.queue.map(entry => [entry.task_id, entry]));
      const chosen = pairs === null ? proposal.queue.filter(entry => !entry.reserved) : (queue || []).map(item => planned.get(item.task_id));
      if (chosen.some((entry, index) => !entry || (pairs !== null && entry.agv_id !== queue[index].agv_id))) {
        throw httpError('Chỗ giữ nối tiếp đã cũ hoặc không còn hợp lệ. Hãy tính lại.', 409, { refresh_required: true,
          conflicts: (queue || []).map(item => ({ ...item, reason: planned.get(item.task_id)
            ? `Đề xuất mới chọn ${planned.get(item.task_id).agv_id}.` : 'Không còn giữ chỗ được cho nhiệm vụ này.' })) });
      }
      const reservations = new Map(chosen.map(entry => [entry.task_id, entry]));
      // Chỗ đã giữ từ trước: cập nhật theo kế hoạch mới (xe, thứ tự, giờ dự kiến).
      for (const entry of proposal.queue) if (entry.reserved || tasks.find(task => task.task_id === entry.task_id)?.queued_agv)
        reservations.set(entry.task_id, entry);
      const added = [...reservations.values()].filter(entry => !tasks.find(task => task.task_id === entry.task_id)?.queued_agv);
      if (!requested.length && !added.length) return { ok: true, assigned: [], queued: [], round_no: null, tasks, simulation: snapshot };
      const roundNo = nextRound(tasks), matchedAt = now().toISOString();
      const existing = allRecords();
      const records = !requested.length ? [] : simulationRuntime.prepareDispatches(requested, tasks, agvs, map, snapshot).map((record, index) => {
        const pair = requested[index];
        return { ...uniqueRecord(record, existing), round_no: roundNo, matched_at: matchedAt, trigger,
          controller_ack: 'accepted', accepted_at: matchedAt, match: matchDetails(pair, snapshot) };
      });
      const acknowledgements = records.length ? simulationRuntime.acknowledgeDispatches(records, snapshot) : [];
      const rejected = acknowledgements.find(item => !item.accepted);
      if (rejected) throw httpError(`${rejected.agv_id} từ chối nhiệm vụ ${rejected.task_id}: ${rejected.reason}`, 409,
        { refresh_required: true, conflicts: [{ task_id: rejected.task_id, agv_id: rejected.agv_id, reason: rejected.reason }] });
      const byId = new Map(requested.map(pair => [pair.task_id, pair]));
      const assigned = tasks.map(task => {
        const pair = byId.get(task.task_id);
        if (pair) return { ...queuePlan.withoutQueue(task), assigned_agv: pair.agv_id, status: 'Đã phân công', progress_percent: 0,
          distance_m: Number((pair.empty_distance_m + pair.delivery_distance_m).toFixed(3)),
          assigned_at: matchedAt, dispatch_id: records.find(record => record.task_id === task.task_id).dispatch_id,
          match_round: roundNo, controller_ack: 'accepted' };
        const entry = reservations.get(task.task_id);
        return entry ? queuedFields(task, entry, { at: matchedAt, roundNo, trigger }) : task;
      });
      const saved = records.length ? simulationRuntime.appendDispatches(records) : null;
      try { taskStore.saveTasks(assigned); }
      catch (error) { if (saved) simulationRuntime.restoreDispatches(saved.previous); throw error; }
      lastPlanKey = '';
      if (records.length && snapshot.mode !== 'running') simulationRuntime.control('start', map, agvs);
      for (let index = 0; index < requested.length; index++)
        auditAssign({ pair: requested[index], record: records[index], roundNo, trigger, actor, snapshot });
      for (const entry of added) auditQueue(`Đợt ${roundNo}: giữ chỗ ${entry.task_id} cho ${entry.agv_id} (việc kế thứ ${entry.order})`,
        { task_id: entry.task_id }, entry, actor, { round_no: roundNo, trigger });
      return { ok: true, round_no: roundNo, assigned: requested.map(pair => ({ task_id: pair.task_id, agv_id: pair.agv_id, controller_ack: 'accepted' })),
        queued: added.map(entry => ({ task_id: entry.task_id, agv_id: entry.agv_id, order: entry.order })),
        tasks: simulationRuntime.projectedTasks(assigned, map, agvs), simulation: simulationRuntime.current(map, agvs) };
    });
  }

  // Gọi mỗi giây, trước khi phát telemetry: tính lại chỗ giữ khi có thay đổi (xe hỏng, việc khẩn, hủy...),
  // rồi giao việc đầu hàng đợi cho xe vừa dỡ hàng xong (chạy thẳng từ dock) hoặc đang rảnh.
  function advanceQueues() {
    if (autoPaused || !taskStore.loadTasks().some(queuePlan.isQueued)) return null;
    const map = warehouseStore.loadCurrentMap(), agvs = loadAgvs();
    if (simulationRuntime.current(map, agvs).mode === 'paused') return null;
    return taskStore.withLock(() => {
      const snapshot = simulationRuntime.current(map, agvs);
      let tasks = simulationRuntime.projectedTasks(taskStore.loadTasks(), map, agvs, snapshot);
      const states = hub.matchingStates(), flagged = flaggedAgvs(), dispatches = dynamic.load();
      const context = { agvs, map, records: dispatches.records, snapshot, states, flagged };
      const vehicles = queuePlan.vehiclesOf(context);
      const planKey = () => JSON.stringify([snapshot.run_id, dispatches.revision, map.version,
        vehicles.map(vehicle => [vehicle.agv_id, vehicle.level, vehicle.ready, Boolean(vehicle.chain_from), vehicle.agv.max_payload_kg]),
        tasks.filter(queuePlan.isQueued).map(task => [task.task_id, task.queued_agv, task.priority?.level, task.weight_kg,
          task.start_node_id, task.destination_node_id])]);
      let changed = false;
      if (planKey() !== lastPlanKey) {
        const plan = queuePlan.buildPlan({ ...context, tasks: tasks.filter(queuePlan.isQueued), now: now().getTime() });
        const entries = new Map(plan.queue.map(entry => [entry.task_id, entry]));
        tasks = tasks.map(task => {
          if (!queuePlan.isQueued(task)) return task;
          const entry = entries.get(task.task_id);
          if (!entry) {
            const reason = plan.unplaced.find(item => item.task_id === task.task_id)?.reason;
            auditQueue(`${task.task_id} trả về hàng chờ, không còn giữ chỗ cho ${task.queued_agv}`, task, null, null, { reason });
            changed = true;
            return queuePlan.withoutQueue(task);
          }
          if (entry.agv_id !== task.queued_agv) auditQueue(`${task.task_id}: chuyển chỗ giữ từ ${task.queued_agv} sang ${entry.agv_id}`,
            task, entry, null);
          const next = queuedFields(task, entry, { at: task.queued_at, roundNo: task.queued_round, trigger: task.queued_trigger });
          if (next.queued_agv !== task.queued_agv || next.queued_order !== task.queued_order ||
            Math.abs(Date.parse(next.queued_eta_at) - Date.parse(task.queued_eta_at)) > 15000) changed = true;
          return next;
        });
      }

      const at = now().toISOString(), launched = [];
      let records = dispatches.records;
      for (const vehicle of vehicles) {
        if (!vehicle.ready) continue;
        const task = tasks.filter(item => queuePlan.isQueued(item) && item.queued_agv === vehicle.agv_id)
          .sort((a, b) => a.queued_order - b.queued_order)[0];
        if (!task) continue;
        // Xe đã đứng yên thì bắt đầu từ bây giờ; xe vừa dỡ xong thì bắt đầu đúng giây dỡ xong tại dock.
        const prev = vehicle.chain_from;
        const trial = queuePlan.simulate(vehicle, task, { map, snapshot, now: now().getTime() });
        if (!trial.record) continue;
        const record = { ...uniqueRecord(trial.record, [...allRecords(), ...records]), round_no: task.queued_round, matched_at: at, trigger: task.queued_trigger || 'auto',
          controller_ack: 'accepted', accepted_at: at, chained_from: prev?.dispatch_id ?? null,
          match: matchDetails(trial.pair, snapshot) };
        if (prev) records = records.map(item => item === prev ? { ...prev, legs: prev.legs.filter(leg => leg.phase !== 'to_charger'),
          finish_elapsed_s: prev.completed_elapsed_s, parking_node_id: prev.destination_node_id, return_distance_m: 0,
          chained_to: record.dispatch_id } : item);
        records = [...records, record];
        tasks = tasks.map(item => item === task ? { ...queuePlan.withoutQueue(task), assigned_agv: vehicle.agv_id,
          status: 'Đã phân công', progress_percent: 0,
          distance_m: Number((trial.pair.empty_distance_m + trial.pair.delivery_distance_m).toFixed(3)),
          assigned_at: at, dispatch_id: record.dispatch_id, match_round: task.queued_round, controller_ack: 'accepted' } : item);
        launched.push({ pair: trial.pair, record, task });
      }
      // Việc đầu hàng đợi vừa được giao thì các việc sau dồn lên.
      if (launched.length) for (const vehicle of vehicles) tasks.filter(item => queuePlan.isQueued(item) && item.queued_agv === vehicle.agv_id)
        .sort((a, b) => a.queued_order - b.queued_order).forEach((item, index) => { item.queued_order = index + 1; });

      if (launched.length) {
        simulationRuntime.replaceDispatches({ revision: dispatches.revision + 1, records });
        try { taskStore.saveTasks(tasks); }
        catch (error) { simulationRuntime.restoreDispatches(dispatches); throw error; }
        lastPlanKey = '';
        if (snapshot.mode !== 'running') simulationRuntime.control('start', map, agvs);
        for (const { pair, record } of launched)
          auditAssign({ pair, record, roundNo: record.round_no, trigger: record.trigger, actor: null, snapshot });
      } else {
        if (changed) taskStore.saveTasks(tasks);
        lastPlanKey = planKey();
      }
      return launched.length ? { ok: true, assigned: launched.map(({ pair }) => ({ task_id: pair.task_id, agv_id: pair.agv_id })), queued: [] } : null;
    });
  }
  function cancelTask(id, actor = null) {
    return taskStore.withLock(() => {
      const map = warehouseStore.loadCurrentMap(), agvs = loadAgvs();
      const snapshot = simulationRuntime.current(map, agvs);
      feeder.sync(snapshot);
      const tasks = taskStore.loadTasks(), task = tasks.find(item => item.task_id.toLowerCase() === String(id).toLowerCase());
      if (!task) throw httpError('Không tìm thấy nhiệm vụ.', 404);
      if (task.status === 'Hoàn thành' || task.status === 'Đã hủy') throw httpError('Nhiệm vụ đã kết thúc.', 409);
      let cancelledDispatch = null;
      if (task.assigned_agv) {
        const dispatches = dynamic.load(), record = dispatches.records.find(item => item.dispatch_id === task.dispatch_id);
        if (!record) throw httpError('Không tìm thấy lệnh phân công của nhiệm vụ.', 409);
        const state = hub.matchingStates().find(item => item.agv_id === task.assigned_agv);
        if (!state || state.connection !== 'online') throw httpError('AGV mất liên lạc; không thể xác nhận hủy.', 409);
        if (state.task_id !== task.task_id) throw httpError('AGV không còn xác nhận đang giữ nhiệm vụ này.', 409);
        if (snapshot.sample_elapsed_s >= record.loading_at_s) throw httpError('AGV đã tới bước bốc hàng; không thể hủy trực tiếp.', 409);
        const updated = { ...record, cancelled_elapsed_s: snapshot.sample_elapsed_s, cancelled_at: now().toISOString(),
          controller_ack: 'cancelled' };
        const next = { revision: dispatches.revision + 1, records: dispatches.records.map(item => item === record ? updated : item) };
        simulationRuntime.replaceDispatches(next);
        cancelledDispatch = { before: dispatches, after: updated };
      }
      for (const field of queuePlan.QUEUE_FIELDS) delete task[field];
      if (!task.incident_id) task.hold_active = false;
      task.status = 'Đã hủy'; task.cancelled_at = now().toISOString();
      task.cancelled_by = actor?.username ?? null;
      task.controller_ack = cancelledDispatch ? 'cancelled' : null;
      try { taskStore.saveTasks(tasks); }
      catch (error) { if (cancelledDispatch) simulationRuntime.restoreDispatches(cancelledDispatch.before); throw error; }
      // Refresh the cached route and publish the simulator's cancellation acknowledgement.
      if (cancelledDispatch) feeder.sync(simulationRuntime.current(map, agvs));
      audit?.({ category: 'task', action: 'cancel', actor: actor?.username ?? null, actor_role: actor?.role ?? null,
        task_id: task.task_id, agv_id: task.assigned_agv ?? null,
        summary: `${actor?.username ?? 'Hệ thống'} hủy nhiệm vụ ${task.task_id}`,
        details: { dispatch_id: task.dispatch_id ?? null, controller_ack: task.controller_ack,
          cancelled_at: task.cancelled_at } });
      return task;
    });
  }

  // Hoãn: giữ nhiệm vụ chưa giao lại, không ghép cho xe nào. Chỗ đã giữ nối tiếp (nếu có) được trả lại.
  // Nhiệm vụ bị giữ do sự cố không đi đường này: phải xác nhận hàng trước.
  function setHold(id, held, { reason = '', actor = null } = {}) {
    return taskStore.withLock(() => {
      const tasks = taskStore.loadTasks(), task = tasks.find(item => item.task_id.toLowerCase() === String(id).toLowerCase());
      if (!task) throw httpError('Không tìm thấy nhiệm vụ.', 404);
      if (['Hoàn thành', 'Đã hủy'].includes(task.status)) throw httpError('Nhiệm vụ đã kết thúc.', 409);
      if (task.incident_id) throw httpError('Nhiệm vụ đang bị giữ do sự cố. Hãy xử lý sự cố và xác nhận hàng trước.', 409);
      if (task.assigned_agv) throw httpError(`Nhiệm vụ đã giao cho ${task.assigned_agv}; không thể hoãn.`, 409);
      if (held === Boolean(task.hold_active)) throw httpError(held ? 'Nhiệm vụ đang được hoãn rồi.' : 'Nhiệm vụ không ở trạng thái hoãn.', 409);
      const queuedAgv = task.queued_agv || null, previousReason = task.blocked_reason || null;
      if (held) {
        for (const field of queuePlan.QUEUE_FIELDS) delete task[field];
        Object.assign(task, { hold_active: true, blocked_reason: reason, held_at: now().toISOString(), held_by: actor?.username ?? null });
      } else {
        Object.assign(task, { hold_active: false, blocked_reason: '' });
        delete task.held_at; delete task.held_by;
      }
      task.priority = taskStore.priority(task, now().getTime());
      taskStore.saveTasks(tasks);
      lastAutoKey = '';
      audit?.({ category: 'task', action: held ? 'hold' : 'release', actor: actor?.username ?? null, actor_role: actor?.role ?? null,
        task_id: task.task_id, agv_id: queuedAgv,
        summary: held ? `${actor?.username ?? 'Hệ thống'} hoãn nhiệm vụ ${task.task_id}: ${reason}`
          : `${actor?.username ?? 'Hệ thống'} bỏ hoãn nhiệm vụ ${task.task_id}`,
        details: { reason: held ? reason : previousReason, queued_agv: queuedAgv } });
      return task;
    });
  }

  // Gọi định kỳ (mỗi giây). Việc đã giữ chỗ luôn được chạy; ghép/giữ chỗ việc mới chỉ khi bật tự động.
  function autoTick() {
    if (autoPaused) return null;
    const advanced = advanceQueues();
    if (!auto) return advanced;
    const map = warehouseStore.loadCurrentMap(), snapshot = simulationRuntime.current(map, loadAgvs());
    if (snapshot.mode === 'finished') return advanced;
    const waiting = taskStore.loadTasks().some(task => matchingService.eligibleTask(task) && !task.queued_agv);
    if (!waiting) return advanced;
    const key = `${snapshot.run_id}:${snapshot.sample_elapsed_s}:${snapshot.dispatch_revision}`;
    if (snapshot.mode === 'running' && key === lastAutoKey) return advanced; // mẫu này đã xét xong, chờ mẫu mới
    lastAutoKey = key;
    const result = commit({ trigger: 'auto' });
    return result.assigned.length || result.queued.length ? result : advanced;
  }

  // Ghi kết quả một lần khi đồng hồ đi qua mốc dỡ hàng xong. File task là nguồn
  // trạng thái sau khi server khởi động lại; nhật ký chỉ dùng để tra cứu.
  function completeDueTasks() {
    const map = warehouseStore.loadCurrentMap(), agvs = loadAgvs();
    const snapshot = simulationRuntime.current(map, agvs);
    const due = dynamic.load().records.filter(record => record.cancelled_elapsed_s == null && record.run_id === snapshot.run_id &&
      record.map_id === map.map_id && record.map_version === map.version &&
      snapshot.sample_elapsed_s >= record.completed_elapsed_s);
    if (!due.length) return 0;
    return taskStore.withLock(() => {
      const tasks = taskStore.loadTasks();
      const completed = [];
      for (const record of due) {
        const task = tasks.find(item => item.task_id === record.task_id &&
          item.dispatch_id === record.dispatch_id && item.assigned_agv === record.agv_id);
        if (!task || ['Hoàn thành', 'Đã hủy'].includes(task.status) || task.incident_id) continue;
        task.status = 'Hoàn thành'; task.progress_percent = 100;
        task.completed_at = now().toISOString();
        task.completed_sim_elapsed_s = record.completed_elapsed_s;
        if (task.assigned_at) {
          const start = localParts(task.assigned_at);
          task.started_date = start.date;
          task.started_shift = shiftOf(start.hour);
        }
        const finish = localParts(task.completed_at);
        task.completed_date = finish.date;
        task.completed_shift = shiftOf(finish.hour);
        completed.push({ task, record });
      }
      if (!completed.length) return 0;
      taskStore.saveTasks(tasks);
      for (const { task, record } of completed) audit?.({ category: 'task', action: 'complete',
        actor: record.agv_id, actor_role: 'agv', agv_id: record.agv_id, task_id: task.task_id,
        summary: `${record.agv_id} hoàn thành nhiệm vụ ${task.task_id}`,
        details: { dispatch_id: record.dispatch_id, round_no: record.round_no,
          run_id: record.run_id, assigned_at: task.assigned_at, completed_at: task.completed_at,
          started_date: task.started_date, started_shift: task.started_shift,
          completed_date: task.completed_date, completed_shift: task.completed_shift,
          completed_sim_elapsed_s: record.completed_elapsed_s,
          pickup_node_id: record.pickup_node_id, destination_node_id: record.destination_node_id,
          distance_m: task.distance_m } });
      return completed.length;
    });
  }

  function onSimulationControl(action) {
    if (action === 'pause' || action === 'reset') autoPaused = true;
    if (action === 'start') autoPaused = false;
  }

  // Đặt lại: xe về trạm, đồng hồ về 0 để bắt đầu lần chạy mới. Việc đã xong/đã hủy giữ nguyên và không chạy lại;
  // việc đang dở trả về hàng chờ ghép. Xe đang giữ sự cố chưa được mở lại thì vẫn đứng yên tại chỗ.
  function resetSimulation(actor = null) {
    completeDueTasks();
    const result = taskStore.withLock(() => {
      const map = warehouseStore.loadCurrentMap(), agvs = loadAgvs();
      const elapsed = simulationRuntime.current(map, agvs).sample_elapsed_s;
      const dispatches = dynamic.load(), archive = dynamic.loadArchive(), before = taskStore.loadTasks();
      const held = record => record.faulted && record.fault_cleared_elapsed_s == null;
      const released = [];
      const tasks = before.map(task => {
        const active = task.assigned_agv && !['Hoàn thành', 'Đã hủy'].includes(task.status);
        if (!active && !queuePlan.isQueued(task)) return task;
        const next = queuePlan.withoutQueue(task);
        if (active) {
          for (const field of ['assigned_agv', 'dispatch_id', 'assigned_at', 'match_round', 'controller_ack', 'distance_m']) delete next[field];
          Object.assign(next, { status: 'Chờ ghép', progress_percent: 0 });
        }
        released.push(task);
        return next;
      });
      const state = simulationRuntime.control('reset', map, agvs);
      if (!dispatches.records.length && !released.length) return { state, released };
      simulationRuntime.replaceDispatches({ revision: dispatches.revision + 1,
        records: dispatches.records.filter(held).map(record => shiftRecord(record, elapsed)),
        archive: [...archive, ...dispatches.records.filter(record => !held(record))
          .map(record => ({ ...record, archived_elapsed_s: elapsed }))] });
      try { if (released.length) taskStore.saveTasks(tasks); }
      catch (error) { simulationRuntime.restoreDispatches({ ...dispatches, archive }); throw error; }
      lastPlanKey = ''; lastAutoKey = '';
      return { state: simulationRuntime.current(map, agvs), released };
    });
    audit?.({ category: 'matching', action: 'reset', actor: actor?.username ?? null, actor_role: actor?.role ?? null,
      summary: `${actor?.username ?? 'Hệ thống'} đặt lại phiên vận hành${result.released.length ? ` · ${result.released.length} nhiệm vụ về chờ ghép` : ''}`,
      details: { released_task_ids: result.released.map(task => task.task_id) } });
    return result.state;
  }

  function rounds() {
    const map = warehouseStore.loadCurrentMap(), agvs = loadAgvs();
    const snapshot = simulationRuntime.current(map, agvs);
    const grouped = new Map();
    const stored = taskStore.loadTasks();
    const completedIds = new Set(stored.filter(task => task.status === 'Hoàn thành').map(task => task.dispatch_id));
    for (const record of allRecords()) {
      if (!record.round_no) continue;
      const elapsed = record.archived_elapsed_s ?? snapshot.sample_elapsed_s;
      const done = record.cancelled_elapsed_s == null && (elapsed >= record.completed_elapsed_s ||
        completedIds.has(record.dispatch_id));
      const returned = record.cancelled_elapsed_s == null && elapsed >= record.finish_elapsed_s;
      const actualWh = returned && record.map_id === map.map_id && record.map_version === map.version ? record.start_battery_wh - dynamic.pose(record, record.finish_elapsed_s, map).battery_energy_wh : null;
      const hasReturnLeg = record.legs?.some(leg => leg.phase === 'to_charger');
      const item = { task_id: record.task_id, agv_id: record.agv_id, priority: record.match?.priority ?? null,
        pickup_node_id: record.pickup_node_id, destination_node_id: record.destination_node_id,
        empty_distance_m: record.empty_distance_m, delivery_distance_m: record.delivery_distance_m,
        soc_at_match_pct: record.match?.soc_at_match_pct ?? null, reason: record.match?.reason ?? null,
        candidates: record.match?.candidates ?? [],
        started_s: record.started_elapsed_s, completed_s: record.completed_elapsed_s,
        chained: Boolean(record.chained_from),
        status: record.cancelled_elapsed_s != null ? 'Đã hủy' : done ? 'Hoàn thành' : record.archived_elapsed_s != null ? 'Đã đặt lại'
          : elapsed >= record.started_elapsed_s ? 'Đang thực hiện' : 'Đã phân công',
        predicted_energy_wh: hasReturnLeg ? record.match?.estimated_energy_wh ?? null
          : record.match?.energy_to_dropoff_wh ?? null,
        actual_energy_wh: actualWh === null ? null : Math.round(actualWh * 100) / 100 };
      const round = grouped.get(record.round_no) || { round_no: record.round_no, matched_at: record.matched_at,
        trigger: record.trigger, sample_elapsed_s: record.match?.sample_elapsed_s ?? record.started_elapsed_s, pairs: [] };
      round.pairs.push(item); grouped.set(record.round_no, round);
    }
    return { auto, last_evaluation: lastEvaluation,
      simulation: { mode: snapshot.mode, speed: snapshot.speed ?? 1, sample_elapsed_s: snapshot.sample_elapsed_s, duration_s: snapshot.duration_s },
      rounds: [...grouped.values()].sort((a, b) => b.round_no - a.round_no),
      queue: stored.filter(queuePlan.isQueued).map(task => ({ task_id: task.task_id, agv_id: task.queued_agv,
        order: task.queued_order, round_no: task.queued_round, eta_at: task.queued_eta_at, late: task.queued_late }))
        .sort((a, b) => a.agv_id.localeCompare(b.agv_id) || a.order - b.order) };
  }

  function setAuto(value, actor = null) {
    const next = Boolean(value);
    if (next !== auto) audit?.({ category: 'matching', action: 'auto_toggle', actor: actor?.username ?? null,
      actor_role: actor?.role ?? null, summary: next ? 'Bật tự động ghép theo đợt' : 'Tắt tự động ghép theo đợt',
      details: { enabled: next } });
    auto = next; return auto;
  }

  return { propose, commit, advanceQueues, cancelTask, setHold, autoTick, completeDueTasks, resetSimulation, onSimulationControl, rounds, setAuto, get auto() { return auto; },
    get lastEvaluation() { return lastEvaluation; } };
}

module.exports = { createDispatcher };
