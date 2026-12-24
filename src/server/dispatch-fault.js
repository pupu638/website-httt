const crypto = require('node:crypto');
const taskStore = require('./task-store');
const incidentStore = require('./incident-store');
const dynamic = require('./dynamic-simulation');

const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };

function createService({ warehouseStore, simulationRuntime, loadAgvs, audit, alertService = null }) {
  function report(taskId, actor, description) {
    const note = String(description || '').trim();
    if (note.length < 10 || note.length > 2000) fail('Mô tả sự cố cần từ 10 đến 2.000 ký tự.', 400);
    return taskStore.withLock(() => {
      const map = warehouseStore.loadCurrentMap(), snapshot = simulationRuntime.current(map, loadAgvs());
      const tasks = taskStore.loadTasks(), originalTasks = structuredClone(tasks);
      const task = tasks.find(item => item.task_id.toLowerCase() === String(taskId).toLowerCase());
      if (!task) fail('Không tìm thấy nhiệm vụ.', 404);
      if (!task.assigned_agv || !task.dispatch_id || ['Hoàn thành', 'Đã hủy'].includes(task.status))
        fail('Nhiệm vụ không có lệnh AGV đang chạy.');
      const dispatches = dynamic.load(), record = dispatches.records.find(item => item.dispatch_id === task.dispatch_id);
      if (!record || record.cancelled_elapsed_s != null || record.run_id !== snapshot.run_id ||
          snapshot.sample_elapsed_s >= record.completed_elapsed_s) fail('Lệnh AGV đã kết thúc hoặc không thuộc phiên hiện tại.');
      if (incidentStore.all().some(item => item.scope === 'dispatch' && item.task_id === task.task_id &&
          !['requeued', 'cargo_hold'].includes(item.status))) fail('Nhiệm vụ đã có sự cố đang xử lý.');
      const pickedUp = snapshot.sample_elapsed_s >= record.loading_at_s;
      const at = new Date().toISOString();
      const incident = { id: `INC-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        scope: 'dispatch', fault_code: 'TASK_FAULT', fault_name: 'AGV gặp sự cố khi làm nhiệm vụ',
        task_id: task.task_id, agv_id: task.assigned_agv, dispatch_id: task.dispatch_id,
        run_id: snapshot.run_id, occurred_at: at, reported_at: at, reporter: actor.username,
        description: note, status: pickedUp ? 'awaiting_cargo' : 'requeued',
        cargo: { picked_up: pickedUp, state: pickedUp ? 'on_faulted_agv' : 'at_pickup',
          condition: null, location: null }, vehicle_cleared_at: null,
        history: [{ action: 'reported', at, actor: actor.username, picked_up: pickedUp }] };
      // Cảnh báo đã xảy ra trước đó của AGV được gắn hai chiều với biên bản sự cố.
      const linkedAlerts = alertService ? alertService.linkIncident({ agv_id: incident.agv_id, incident_id: incident.id }) : [];
      incident.alert_ids = linkedAlerts.map(item => item.id); incident.alerts = linkedAlerts;
      const updated = { ...record, cancelled_elapsed_s: snapshot.sample_elapsed_s, cancelled_at: at,
        controller_ack: 'fault_stopped', faulted: true, fault_picked_up: pickedUp, fault_incident_id: incident.id };
      const nextDispatches = { revision: dispatches.revision + 1,
        records: dispatches.records.map(item => item === record ? updated : item) };
      Object.assign(task, { assigned_agv: null, dispatch_id: null, previous_dispatch_id: record.dispatch_id,
        faulted_agv: record.agv_id, last_incident_id: incident.id, controller_ack: 'fault_stopped',
        status: pickedUp ? 'Chờ thu hồi hàng' : 'Chờ ghép', hold_active: pickedUp,
        blocked_reason: pickedUp ? 'Cần xác nhận thu hồi hàng trước khi phân lại.' : null,
        progress_percent: pickedUp ? task.progress_percent : 0 });
      if (pickedUp) task.incident_id = incident.id;
      else delete task.incident_id;
      simulationRuntime.replaceDispatches(nextDispatches);
      try { taskStore.saveTasks(tasks); incidentStore.save([...incidentStore.all(), incident]); }
      catch (error) { simulationRuntime.restoreDispatches(dispatches); taskStore.saveTasks(originalTasks); throw error; }
      audit?.({ category: 'incident', action: 'task_fault', actor: actor.username, actor_role: actor.role,
        agv_id: record.agv_id, task_id: task.task_id,
        summary: `${record.agv_id} gặp sự cố với ${task.task_id}; ${pickedUp ? 'chờ thu hồi hàng' : 'nhiệm vụ về hàng chờ'}`,
        details: { incident_id: incident.id, picked_up: pickedUp, dispatch_id: record.dispatch_id,
          alert_ids: incident.alert_ids } });
      return { incident, task };
    });
  }

  function recoverCargo(id, actor, { condition, location, note } = {}) {
    if (!['intact', 'damaged', 'unknown'].includes(condition)) fail('Tình trạng hàng không hợp lệ.', 400);
    if (!String(location || '').trim() || String(location).length > 200) fail('Cần ghi vị trí hàng sau thu hồi.', 400);
    return taskStore.withLock(() => {
      const incidents = incidentStore.all(), incident = incidents.find(item => item.id === id && item.scope === 'dispatch');
      if (!incident) fail('Không tìm thấy sự cố.', 404);
      if (!['awaiting_cargo', 'cargo_hold'].includes(incident.status)) fail('Sự cố không còn chờ xác nhận hàng.');
      const tasks = taskStore.loadTasks(), task = tasks.find(item => item.task_id === incident.task_id && item.last_incident_id === id);
      if (!task || !task.hold_active) fail('Nhiệm vụ không còn ở trạng thái chờ thu hồi hàng.');
      const map = warehouseStore.loadCurrentMap();
      const pickup = condition === 'intact' ? taskStore.location(map, location) : null;
      if (condition === 'intact' && !pickup) fail('Vị trí hàng sau thu hồi phải là điểm hợp lệ trên bản đồ D3.', 400);
      const at = new Date().toISOString();
      Object.assign(incident.cargo, { state: 'recovered', condition, location: String(location).trim(),
        note: String(note || '').trim().slice(0, 2000), recovered_at: at, recovered_by: actor.username });
      incident.status = condition === 'intact' ? 'requeued' : 'cargo_hold';
      incident.history.push({ action: 'cargo_recovered', at, actor: actor.username, condition, location: incident.cargo.location });
      if (condition === 'intact') {
        Object.assign(task, { start_point: pickup.point_id, start_node_id: pickup.node_id,
          start_x_m: pickup.x_m, start_y_m: pickup.y_m, map_id: map.map_id, map_version: map.version,
          status: 'Chờ ghép', hold_active: false, blocked_reason: null, progress_percent: 0 });
        delete task.incident_id;
      } else Object.assign(task, { status: 'Chờ xử lý hàng', hold_active: true,
        blocked_reason: 'Hàng chưa được xác nhận nguyên vẹn; chưa được phân lại.' });
      const originalTasks = taskStore.loadTasks(), originalIncidents = incidentStore.all();
      try { taskStore.saveTasks(tasks); incidentStore.save(incidents); }
      catch (error) { taskStore.saveTasks(originalTasks); incidentStore.save(originalIncidents); throw error; }
      audit?.({ category: 'incident', action: 'cargo_recovered', actor: actor.username, actor_role: actor.role,
        agv_id: incident.agv_id, task_id: incident.task_id,
        summary: `${incident.task_id}: hàng ${condition === 'intact' ? 'đã xác nhận để phân lại' : 'còn chờ xử lý'}`,
        details: { incident_id: id, condition, location: incident.cargo.location } });
      return { incident, task };
    });
  }

  function clearAgv(id, actor) {
    const incidents = incidentStore.all(), incident = incidents.find(item => item.id === id && item.scope === 'dispatch');
    if (!incident) fail('Không tìm thấy sự cố.', 404);
    if (incident.status === 'awaiting_cargo') fail('Phải xác nhận thu hồi hàng trước khi mở lại AGV.');
    if (incident.vehicle_cleared_at) fail('AGV đã được mở lại.');
    const map = warehouseStore.loadCurrentMap(), snapshot = simulationRuntime.current(map, loadAgvs());
    const dispatches = dynamic.load(), record = dispatches.records.find(item => item.dispatch_id === incident.dispatch_id);
    if (!record || record.fault_incident_id !== id || snapshot.run_id !== record.run_id) fail('Không tìm thấy lệnh AGV gặp sự cố trong phiên hiện tại.');
    const at = new Date().toISOString();
    const updated = { ...record, fault_cleared_elapsed_s: snapshot.sample_elapsed_s };
    simulationRuntime.replaceDispatches({ revision: dispatches.revision + 1,
      records: dispatches.records.map(item => item === record ? updated : item) });
    incident.vehicle_cleared_at = at;
    incident.history.push({ action: 'vehicle_cleared', at, actor: actor.username });
    try { incidentStore.save(incidents); }
    catch (error) { simulationRuntime.restoreDispatches(dispatches); throw error; }
    audit?.({ category: 'incident', action: 'vehicle_cleared', actor: actor.username, actor_role: actor.role,
      agv_id: incident.agv_id, task_id: incident.task_id, summary: `${incident.agv_id} đã được mở lại sau sự cố ${id}` });
    return incident;
  }

  return { report, recoverCargo, clearAgv };
}

module.exports = { createService };
