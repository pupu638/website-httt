const fs = require('./persistent-fs');
const path = require('node:path');
const incidentStore = require('./incident-store');
const taskStore = require('./task-store');
const warehouseStore = require('./warehouse-store');

const transitions = {
  confirm: ['pending_confirmation', 'confirmed'],
  reject: ['pending_confirmation', 'rejected'],
  inspect: ['confirmed', 'inspected'],
  start_repair: ['inspected', 'repairing'],
  finish_repair: ['repairing', 'repaired'],
  close: ['repaired', 'closed']
};
function fail(message, status = 409) { throw Object.assign(new Error(message), { status }); }
function writeJournal(data) {
  const file = incidentStore.JOURNAL;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data));
  fs.renameSync(temp, file);
}
function finish(data) {
  if (data.tasks !== null) taskStore.saveTasks(data.tasks);
  incidentStore.save(data.incidents);
  fs.unlinkSync(incidentStore.JOURNAL);
}
function recover() {
  if (!fs.existsSync(incidentStore.JOURNAL)) return false;
  taskStore.withLock(() => finish(JSON.parse(fs.readFileSync(incidentStore.JOURNAL, 'utf8'))));
  return true;
}
function cargoTaskDecision(incident, map, at) {
  const cargo = incident.cargo, reasons = [];
  if (cargo.condition === 'damaged') reasons.push('Hàng bị hư hỏng.');
  if (cargo.condition === 'missing') reasons.push('Hàng bị thiếu hoặc thất lạc.');
  if (cargo.condition === 'unknown') reasons.push('Chưa xác nhận tình trạng hàng.');
  if (cargo.recovered_weight_kg !== cargo.weight_kg)
    reasons.push(`Đã thu hồi ${cargo.recovered_weight_kg}/${cargo.weight_kg} kg.`);
  const destination = incident.task.destination_node_id || 'D2-01';
  const pickup = map.service_points?.find(point => point.id === cargo.pickup_point_id);
  if (!pickup) reasons.push('Vị trí lưu hàng chưa phải điểm lấy hàng hợp lệ.');
  else if (!warehouseStore.estimateRoute(map, { from: pickup.id, to: destination, payload_kg: cargo.weight_kg }).ok)
    reasons.push('Chưa có tuyến từ điểm lấy lại tới điểm giao ban đầu.');
  const ready = reasons.length === 0;
  return { state: ready ? 'Sẵn sàng phân lại' : 'Tạm giữ · chờ xử lý hàng',
    disposition: ready ? 'reassignment_ready' : 'cargo_hold', reassignment_allowed: ready,
    reassignment_pickup_id: ready ? pickup.id : null, destination_node_id: destination, decided_at: at,
    decision_reasons: ready ? ['Hàng đủ, nguyên vẹn và có tuyến từ điểm lấy lại đến điểm giao.'] : reasons };
}
function transition(id, action, actor, role, note = '', details = {}) {
  const rule = transitions[action];
  if (!rule) fail('Bước xử lý không hợp lệ.', 400);
  if (['confirm', 'reject', 'close'].includes(action) && role !== 'admin') fail('Chỉ quản trị viên được thực hiện bước này.', 403);
  const description = String(note || '').trim();
  if (['reject', 'inspect', 'finish_repair', 'close'].includes(action) && (description.length < 5 || description.length > 2000))
    fail('Ghi chú cần từ 5 đến 2.000 ký tự.', 400);
  return taskStore.withLock(() => {
    // A previous write may have stopped after saving only one file. Replay it first.
    if (fs.existsSync(incidentStore.JOURNAL)) finish(JSON.parse(fs.readFileSync(incidentStore.JOURNAL, 'utf8')));
    const incidents = incidentStore.all(), tasks = taskStore.loadTasks();
    const incident = incidents.find(item => item.id === id);
    if (!incident) fail('Không tìm thấy sự cố.', 404);
    if (incident.scope === 'simulation' && incident.fault_code === 'BATTERY_DEPLETED' && action !== 'reject')
      fail('Sự cố hết pin xử lý theo 3 bước: xác nhận hiện trường, ghi xử lý pin, chạy thử và mở khóa.');
    if (action === 'reject' && incident.scope !== 'simulation') fail('Chỉ hỗ trợ từ chối báo cáo trong phiên mô phỏng.');
    if (incident.cargo_handling === 'forklift') fail(FORKLIFT_ONLY);
    const drop = incident.fault_code === 'CARGO_DROPPED';
    const closeWithoutRepair = drop && action === 'close' && incident.status === 'inspected' && incident.cargo_vehicle_check?.result === 'safe';
    if (incident.status !== rule[0] && !closeWithoutRepair) fail('Sự cố chưa ở bước phù hợp để thực hiện thao tác này.');
    if (action === 'close' && incident.cargo?.picked_up && incident.cargo.state !== 'recovered')
      fail('Phải ghi nhận đã thu hồi hàng trước khi mở khóa AGV.');
    if (action === 'close' && incident.scope === 'simulation' && !incident.zone?.confirmed_at)
      fail('Phải xác nhận vùng an toàn trước khi mở khóa AGV.');
    const at = new Date().toISOString();
    let actionDetails = {};
    let taskDecision = null;
    if (drop && action === 'inspect') {
      if (!['safe', 'needs_repair'].includes(details.restraint_result))
        fail('Cần ghi kết quả kiểm tra cơ cấu giữ hàng.', 400);
      incident.cargo_vehicle_check = { result: details.restraint_result, note: description, at, actor };
      actionDetails = { cargo_vehicle_check: incident.cargo_vehicle_check };
    }
    if (drop && action === 'start_repair' && (incident.cargo_vehicle_check?.result !== 'needs_repair' || !incident.cargo?.floor_cleared_at))
      fail('Chỉ sửa khi cơ cấu giữ hàng cần sửa và hàng đã được dọn khỏi đường.');
    if (drop && action === 'finish_repair') {
      if (details.restraint_verified !== true) fail('Cần xác nhận đã thử lại cơ cấu giữ hàng sau sửa chữa.');
      incident.cargo_vehicle_check.repair_verified_at = at;
      incident.cargo_vehicle_check.repair_verified_by = actor;
      actionDetails = { cargo_vehicle_check: incident.cargo_vehicle_check };
    }
    if (drop && action === 'close') {
      if (!incident.cargo?.floor_cleared_at || !incident.cargo_vehicle_check ||
          (incident.cargo_vehicle_check.result !== 'safe' && !incident.cargo_vehicle_check.repair_verified_at))
        fail('Cần dọn hàng khỏi đường và xác nhận cơ cấu giữ hàng an toàn trước khi mở khóa.');
      if (details.agv_at_safe_point !== true)
        fail('Cần xác nhận AGV trống đã được đưa đến D2-01 trước khi mở lại đường.');
      const map = warehouseStore.loadCurrentMap();
      const parking = map.nodes.find(node => node.id === 'D2-01');
      if (!parking) fail('Không tìm thấy điểm bàn giao xe sau xử lý trên bản đồ.');
      incident.agv_clearance = { node_id: parking.id, x_m: parking.x_m, y_m: parking.y_m, at, actor,
        from_edge_id: incident.edge_id, from_x_m: incident.x_m, from_y_m: incident.y_m };
      incident.zone.reopened_at = at;
      incident.zone.reopened_by = actor;
      taskDecision = cargoTaskDecision(incident, map, at);
      Object.assign(incident.task, taskDecision);
      actionDetails = { agv_clearance: incident.agv_clearance,
        reopened_edge_ids: incident.zone.edge_ids, reopened_at: at };
    }
    if (action === 'confirm') {
      if (incident.scope === 'simulation') {
        // Hàng đã rời xe lỗi (nhiệm vụ đã vào hàng đợi) thì việc xác nhận hồ sơ không ghi đè trạng thái nhiệm vụ.
        if (incident.cargo.state !== 'recovered') {
          incident.task.state = incident.cargo.picked_up ? 'Dừng do sự cố · chờ thu hồi hàng' : 'Chờ phân lại';
          incident.task.disposition = incident.cargo.picked_up ? 'cargo_recovery_required' : 'reassignment_ready';
          incident.task.reassignment_allowed = !incident.cargo.picked_up;
        }
      } else {
      let task = tasks.find(item => item.task_id === incident.task_id);
      if (task && task.incident_id && task.incident_id !== incident.id) fail('Task đã gắn với sự cố khác.');
      if (task && task.assigned_agv && task.assigned_agv !== incident.agv_id) fail('Task đã thuộc AGV khác.');
      if (task && ['Hoàn thành', 'Đã hủy'].includes(task.status)) fail('Task đã kết thúc trước khi xác nhận sự cố.');
      if (!task) {
        task = { task_id: incident.task_id, start_point: 'D-03', destination: 'D2-01',
          weight_kg: 120, requested_at: incident.occurred_at,
          deadline_at: new Date(Date.parse(incident.occurred_at) + 3600000).toISOString(),
          business_impact: 'high' };
        tasks.push(task);
      }
      Object.assign(task, { status: 'Đã hủy', cancel_reason: 'Sự cố AGV va vào kệ',
        cancelled_at: at, incident_id: incident.id, assigned_agv: incident.agv_id,
        progress_percent: task.progress_percent ?? 44, blocked_reason: 'Sự cố; hàng cần kiểm tra tại hiện trường.' });
      }
      incident.confirmed_at = at; incident.confirmed_by = actor;
    }
    if (action === 'close') { incident.closed_at = at; incident.closed_by = actor; }
    const previousStatus = incident.status;
    incident.status = rule[1];
    incident.history ||= [];
    incident.history.push({ action, from: previousStatus, to: rule[1], at, actor, note: description, ...actionDetails });
    if (taskDecision) incident.history.push({ action: 'task_disposition', at, actor: 'system',
      note: taskDecision.decision_reasons.join(' '), task: { ...incident.task } });
    incident.notifications ||= [];
    incident.notifications.push({ action, at, to: incident.reporter, note: description });
    const next = { incidents, tasks: incident.scope === 'simulation' ? null : tasks };
    writeJournal(next);
    finish(next);
    return incident;
  });
}
function updateReport(id, action, actor, details = {}) {
  return taskStore.withLock(() => {
    if (fs.existsSync(incidentStore.JOURNAL)) finish(JSON.parse(fs.readFileSync(incidentStore.JOURNAL, 'utf8')));
    const incidents = incidentStore.all(), incident = incidents.find(item => item.id === id);
    if (!incident) fail('Không tìm thấy sự cố.', 404);
    if (incident.scope !== 'simulation' || ['closed', 'rejected'].includes(incident.status))
      fail('Hồ sơ sự cố đã kết thúc.');
    if (action === 'confirm_zone' && incident.cargo_handling === 'forklift') fail(FORKLIFT_ONLY);
    const at = new Date().toISOString();
    incident.history ||= []; incident.notifications ||= [];
    if (action === 'confirm_zone') {
      if (incident.fault_code === 'BATTERY_DEPLETED') fail('Sự cố hết pin xác nhận vùng an toàn ở bước xác nhận hiện trường.');
      if (incident.status === 'pending_confirmation' || incident.zone?.confirmed_at)
        fail('Cần xác nhận sự cố trước khi xác nhận vùng an toàn.');
      const note = String(details.note || '').trim();
      if (note.length < 5 || note.length > 2000) fail('Cần ghi chú kiểm tra vùng an toàn từ 5 đến 2.000 ký tự.', 400);
      incident.zone ||= { edge_ids: incident.edge_id ? [incident.edge_id] : [] };
      incident.zone.confirmed_at = at; incident.zone.confirmed_by = actor; incident.zone.note = note;
      incident.history.push({ action, at, actor, note, edge_ids: incident.zone.edge_ids });
      incident.notifications.push({ action, at, to: incident.reporter, note });
    } else if (action === 'scene_report') {
      if (incident.scene_report) fail('Biên bản hiện trường đã gửi, không sửa được nữa.');
      incident.scene_report = incidentStore.sceneReport(details, actor);
      incident.history.push({ action, at, actor, note: incident.scene_report.description || 'Đã gửi biên bản hiện trường.' });
      incident.notifications.push({ action, at, to: incident.reporter, note: 'Đã gửi biên bản hiện trường.' });
    } else if (action === 'supplement') {
      const text = String(details.text || '').trim();
      if (text.length < 5 || text.length > 2000) fail('Nội dung bổ sung cần từ 5 đến 2.000 ký tự.', 400);
      incident.supplements ||= [];
      incident.supplements.push({ at, actor, text });
      incident.history.push({ action, at, actor, note: text });
      incident.notifications.push({ action, at, to: incident.reporter, note: text });
    } else if (action === 'photo') {
      incident.photos ||= [];
      if (incident.photos.length >= 10) fail('Mỗi sự cố nhận tối đa 10 ảnh.', 400);
      incident.photos.push({ ...details.photo, at, actor });
      incident.history.push({ action, at, actor, photo_id: details.photo.id });
      incident.notifications.push({ action, at, to: incident.reporter, note: 'Đã thêm ảnh hiện trường.' });
    } else fail('Thao tác hồ sơ không hợp lệ.', 400);
    const next = { incidents, tasks: null };
    writeJournal(next); finish(next); return incident;
  });
}
function recordCargo(id, actor, { condition, location, note, recovered_weight_kg, floor_cleared } = {}) {
  if (!['intact', 'damaged', 'unknown', 'missing'].includes(condition)) fail('Tình trạng hàng không hợp lệ.', 400);
  if (!String(location || '').trim() || String(location).length > 200) fail('Cần ghi vị trí hàng sau thu hồi.', 400);
  return taskStore.withLock(() => {
    if (fs.existsSync(incidentStore.JOURNAL)) finish(JSON.parse(fs.readFileSync(incidentStore.JOURNAL, 'utf8')));
    const incidents = incidentStore.all();
    const incident = incidents.find(item => item.id === id);
    if (!incident) fail('Không tìm thấy sự cố.', 404);
    if (incident.cargo_handling === 'forklift') fail(FORKLIFT_ONLY);
    if (incident.scope !== 'simulation' || !incident.cargo?.picked_up ||
      !['confirmed', 'inspected', 'repairing', 'repaired'].includes(incident.status))
      fail('Sự cố chưa đến bước thu hồi hàng.');
    if (incident.cargo.state === 'recovered') fail('Hàng đã được ghi nhận thu hồi.');
    const at = new Date().toISOString();
    let recovery = {};
    let recoveryAction = 'cargo_recovered';
    let recoveryState = 'recovered';
    if (incident.fault_code === 'CARGO_DROPPED') {
      if (!incident.zone?.confirmed_at) fail('Cần xác nhận vùng an toàn trước khi thu hồi hàng.');
      if (typeof recovered_weight_kg !== 'number' || !Number.isFinite(recovered_weight_kg) ||
          recovered_weight_kg < 0 || recovered_weight_kg > incident.cargo.weight_kg ||
          (recovered_weight_kg === 0 && ['intact', 'damaged'].includes(condition)) ||
          (recovered_weight_kg === incident.cargo.weight_kg && condition === 'missing'))
        fail('Cần nhập khối lượng thu hồi hợp lệ theo tải trước khi rơi.', 400);
      if (typeof floor_cleared !== 'boolean') fail('Cần ghi rõ mặt đường đã được dọn sạch hay chưa.');
      const recoveryNote = String(note || '').trim();
      if (!floor_cleared && (recoveryNote.length < 5 || recoveryNote.length > 2000))
        fail('Cần mô tả vật cản còn lại trên mặt đường.', 400);
      const map = warehouseStore.loadCurrentMap();
      const point = taskStore.location(map, location);
      const validPickup = point && map.service_points?.some(item => item.id === point.point_id);
      recovery = { recovered_weight_kg, floor_cleared_at: floor_cleared ? at : null,
        pickup_point_id: validPickup ? point.point_id : null };
      if (!floor_cleared) {
        recoveryState = 'recovery_in_progress';
        recoveryAction = 'cargo_recovery_progress';
      }
    } else if (condition === 'missing') fail('Tình trạng hàng không hợp lệ.', 400);
    Object.assign(incident.cargo, { state: recoveryState, condition, location: String(location).trim(),
      note: String(note || '').trim().slice(0, 2000),
      recovered_at: recoveryState === 'recovered' ? at : null, recovered_by: recoveryState === 'recovered' ? actor : null, ...recovery });
    incident.task.state = recoveryState === 'recovered' ? 'Đã ghi nhận hàng · chờ quyết định nhiệm vụ' : 'Đang thu hồi hàng · đường còn vật cản';
    incident.task.disposition = recoveryState === 'recovered' ? 'cargo_recovered_review_required' : 'cargo_recovery_required';
    incident.task.reassignment_allowed = false;
    incident.history ||= [];
    incident.history.push({ action: recoveryAction, at, actor, note: incident.cargo.note,
      location: incident.cargo.location, condition, ...recovery });
    const next = { incidents, tasks: null };
    writeJournal(next); finish(next); return incident;
  });
}
// Rớt hàng trong mô phỏng: nhân viên kho đã xếp hàng lên lại đúng AGV, AGV ghi nhận đủ tải, đường mở lại và
// xe chạy tiếp nhiệm vụ. Hồ sơ được ghi nhận thu hồi hàng rồi đóng; không còn bước kiểm tra/sửa/phân lại nhiệm vụ.
function resolveCargoReloaded(id, reload = {}) {
  return taskStore.withLock(() => {
    if (fs.existsSync(incidentStore.JOURNAL)) finish(JSON.parse(fs.readFileSync(incidentStore.JOURNAL, 'utf8')));
    const incidents = incidentStore.all();
    const incident = incidents.find(item => item.id === id);
    if (!incident) fail('Không tìm thấy sự cố.', 404);
    if (incident.scope !== 'simulation' || incident.fault_code !== 'CARGO_DROPPED') fail('Chỉ áp dụng cho sự cố rớt hàng trong mô phỏng.');
    if (['closed', 'rejected'].includes(incident.status)) return incident;
    const at = new Date().toISOString(), actor = 'system';
    const weight = incident.cargo.weight_kg, location = `Đã xếp lại lên ${incident.agv_id}`;
    incident.history ||= []; incident.notifications ||= [];
    Object.assign(incident.cargo, { state: 'recovered', condition: 'intact', location, recovered_weight_kg: weight,
      floor_cleared_at: at, recovered_at: at, recovered_by: 'Nhân viên kho', reloaded_on_agv: true,
      note: 'Nhân viên kho xếp lại toàn bộ hàng lên AGV; AGV ghi nhận đủ tải.' });
    incident.zone ||= { edge_ids: incident.edge_id ? [incident.edge_id] : [] };
    Object.assign(incident.zone, { reopened_at: at, reopened_by: actor });
    Object.assign(incident.task, { state: 'Tiếp tục thực hiện sau khi xếp lại hàng', disposition: 'resumed_after_reload',
      reassignment_allowed: false, resumed_at: at });
    const previous = incident.status;
    incident.history.push({ action: 'cargo_recovered', at, actor, location, weight_kg: weight, recovered_weight_kg: weight,
      note: `Nhân viên kho xếp lại ${weight} kg hàng lên ${incident.agv_id}; AGV ghi nhận đủ tải.`,
      ...(reload.reloaded_s != null ? { sample_elapsed_s: reload.reloaded_s } : {}) });
    Object.assign(incident, { status: 'closed', closed_at: at, closed_by: actor });
    incident.history.push({ action: 'close', from: previous, to: 'closed', at, actor,
      note: `Mở lại ${(incident.zone.edge_ids || []).join(', ') || 'đường'}; ${incident.agv_id} chạy tiếp ${incident.task_id}.`,
      reopened_edge_ids: incident.zone.edge_ids, reopened_at: at });
    incident.notifications.push({ action: 'cargo_recovered', at, to: incident.reporter, note: 'Hàng đã được xếp lại; AGV chạy tiếp nhiệm vụ.' });
    const next = { incidents, tasks: null };
    writeJournal(next); finish(next);
    return incident;
  });
}
// ---- Rớt hàng, nhánh forklift: xe lỗi về trạm sửa, xe nâng đưa hàng tới điểm giao, quản trị viên mở khóa xe ----
const FORKLIFT_ONLY = 'Hồ sơ đi theo nhánh forklift: chỉ còn bước mở khóa xe sau khi hàng đã về dock.';
// progress lấy từ phiên mô phỏng. Mỗi mốc chỉ ghi một lần; trả về hồ sơ và các bước vừa ghi.
function advanceForklift(id, progress) {
  return taskStore.withLock(() => {
    if (fs.existsSync(incidentStore.JOURNAL)) finish(JSON.parse(fs.readFileSync(incidentStore.JOURNAL, 'utf8')));
    const incidents = incidentStore.all();
    const incident = incidents.find(item => item.id === id);
    if (!incident) fail('Không tìm thấy sự cố.', 404);
    const steps = [];
    if (incident.cargo_handling !== 'forklift' || ['closed', 'rejected'].includes(incident.status)) return { incident, steps };
    const at = new Date().toISOString(), actor = 'system';
    incident.history ||= []; incident.notifications ||= [];
    const add = (action, sampleS, note, extra = {}) => {
      const step = { action, at, actor, note, sample_elapsed_s: sampleS, ...extra };
      incident.history.push(step); steps.push(step);
    };
    if (progress.returned && !incident.agv_returned_at) {
      incident.agv_returned_at = at;
      add('agv_returned', progress.returned_s,
        `${incident.agv_id} được kéo về trạm ${progress.station || '—'}, chuyển sang trạng thái sửa xe.`);
    }
    if (progress.delivered && incident.cargo.state !== 'recovered') {
      const weight = incident.cargo.weight_kg, dock = progress.dock_node_id;
      const damaged = incident.cargo_assessment === 'damaged';
      Object.assign(incident.cargo, { state: 'recovered', condition: damaged ? 'damaged' : 'intact',
        location: damaged ? `${dock} (dock) · tạm giữ hàng hư` : `${dock} (dock)`, recovered_weight_kg: weight,
        floor_cleared_at: at, recovered_at: at, recovered_by: 'Nhân viên forklift' });
      Object.assign(incident.task, damaged
        ? { state: 'Chưa hoàn thành · hàng hư tạm giữ tại dock, chờ hàng thay', disposition: 'cargo_hold', reassignment_allowed: false }
        : { state: 'Hoàn thành · forklift giao tại dock (AGV gặp sự cố)', disposition: 'completed_by_forklift',
          reassignment_allowed: false, completed_at: at });
      add('cargo_returned', progress.dock_s, `Forklift đưa ${weight} kg hàng ${damaged ? 'hư hỏng ' : ''}về dock tại ${dock}.`,
        { location: incident.cargo.location, weight_kg: weight });
      Object.assign(incident.zone, { reopened_at: at, reopened_by: actor });
      add('road_reopened', progress.dock_s, `Mở lại ${incident.zone.edge_ids.join(', ')}: xe lỗi và hàng đã rời đường.`,
        { edge_ids: incident.zone.edge_ids });
      incident.notifications.push({ action: 'cargo_returned', at, to: incident.reporter, note: incident.task.state });
    }
    if (steps.length) { const next = { incidents, tasks: null }; writeJournal(next); finish(next); }
    return { incident, steps };
  });
}
function releaseForklift(id, actor, role, note = '') {
  if (role !== 'admin') fail('Chỉ quản trị viên được thực hiện bước này.', 403);
  const text = String(note || '').trim().slice(0, 2000);
  return taskStore.withLock(() => {
    if (fs.existsSync(incidentStore.JOURNAL)) finish(JSON.parse(fs.readFileSync(incidentStore.JOURNAL, 'utf8')));
    const incidents = incidentStore.all();
    const incident = incidents.find(item => item.id === id);
    if (!incident) fail('Không tìm thấy sự cố.', 404);
    if (incident.status === 'closed') fail('Hồ sơ sự cố đã kết thúc.');
    if (incident.cargo?.state !== 'recovered') fail('Chờ xe về trạm và forklift đưa hàng về dock rồi mới mở khóa xe.');
    const at = new Date().toISOString(), previous = incident.status;
    Object.assign(incident, { status: 'closed', closed_at: at, closed_by: actor });
    incident.history.push({ action: 'release', from: previous, to: 'closed', at, actor, note: text });
    incident.notifications.push({ action: 'release', at, to: incident.reporter, note: text });
    const next = { incidents, tasks: null };
    writeJournal(next); finish(next);
    return incident;
  });
}
// ---- Va kệ trong mô phỏng: hàng tự rời xe lỗi, quản trị viên chỉ còn 2 bước ----
const HOLD_LOCATION = 'Khu tạm giữ hàng hư';
function changeSimFault(id, change, faultCode = 'SHELF_COLLISION') {
  return taskStore.withLock(() => {
    if (fs.existsSync(incidentStore.JOURNAL)) finish(JSON.parse(fs.readFileSync(incidentStore.JOURNAL, 'utf8')));
    const incidents = incidentStore.all();
    const incident = incidents.find(item => item.id === id);
    if (!incident) fail('Không tìm thấy sự cố.', 404);
    if (incident.scope !== 'simulation' || incident.fault_code !== faultCode)
      fail(faultCode === 'SHELF_COLLISION' ? 'Chỉ áp dụng cho sự cố va kệ trong mô phỏng.'
        : 'Chỉ áp dụng cho sự cố hết pin trong mô phỏng.');
    if (incident.status === 'rejected') fail('Báo cáo này đã bị từ chối.');
    incident.history ||= []; incident.notifications ||= [];
    if (change(incident, new Date().toISOString(), incidents) === false) return incident;
    const next = { incidents, tasks: null };
    writeJournal(next); finish(next);
    return incident;
  });
}
// Đưa hàng khỏi AGV lỗi: nguyên vẹn thì về điểm lấy để xe khác chở tiếp, hư thì tạm giữ chờ hàng thay.
function returnCargo(incident, at, pickup = 'D-03') {
  if (incident.cargo?.state !== 'on_faulted_agv') return false;
  const damaged = incident.cargo_assessment === 'damaged', weight = incident.cargo.weight_kg;
  const location = damaged ? HOLD_LOCATION : pickup;
  Object.assign(incident.cargo, { state: 'recovered', condition: damaged ? 'damaged' : 'intact', location,
    recovered_weight_kg: weight, recovered_at: at, recovered_by: 'Nhân viên kho' });
  Object.assign(incident.task, damaged
    ? { state: 'Tạm giữ · chờ hàng thay', disposition: 'cargo_hold', reassignment_allowed: false }
    : { state: 'Đưa vào hàng đợi ghép lại', disposition: 'requeued', reassignment_allowed: true });
  incident.history.push({ action: 'cargo_returned', at, actor: 'system', location, weight_kg: weight,
    note: damaged ? `${weight} kg hàng hư hỏng được chuyển vào ${HOLD_LOCATION.toLowerCase()}.`
      : `Nhân viên chở ${weight} kg hàng nguyên vẹn về ${location}.` });
}
// Xe lỗi đã rời đường: ghi nhận đường được mở lại, trừ khi quản trị viên đã mở trước đó.
function reopenRoad(incident, at) {
  incident.zone ||= { edge_ids: incident.edge_id ? [incident.edge_id] : [] };
  if (incident.zone.reopened_at) return;
  Object.assign(incident.zone, { reopened_at: at, reopened_by: 'system' });
  incident.history.push({ action: 'road_reopened', at, actor: 'system', edge_ids: incident.zone.edge_ids,
    note: `Mở lại ${incident.zone.edge_ids.join(', ')} vì xe lỗi đã rời đường.` });
}
function returnShelfCargo(id, { from } = {}) {
  return changeSimFault(id, (incident, at) => {
    if (incident.cargo?.state !== 'on_faulted_agv') return false;
    reopenRoad(incident, at);
    returnCargo(incident, at, from || undefined);
  });
}
function shelfStep(id, action, actor, role, note = '') {
  if (!['clear_scene', 'release'].includes(action)) fail('Bước xử lý không hợp lệ.', 400);
  if (role !== 'admin') fail('Chỉ quản trị viên được thực hiện bước này.', 403);
  const text = String(note || '').trim().slice(0, 2000);
  return changeSimFault(id, (incident, at) => {
    if (incident.status === 'closed') fail('Hồ sơ sự cố đã kết thúc.');
    const previous = incident.status;
    incident.zone ||= { edge_ids: incident.edge_id ? [incident.edge_id] : [] };
    if (action === 'clear_scene') {
      if (incident.zone.reopened_at) fail('Đường đã được mở lại.');
      incident.confirmed_at ||= at; incident.confirmed_by ||= actor;
      Object.assign(incident.zone, { confirmed_at: incident.zone.confirmed_at || at,
        confirmed_by: incident.zone.confirmed_by || actor, reopened_at: at, reopened_by: actor, note: text });
      if (previous === 'pending_confirmation') incident.status = 'confirmed';
    } else {
      if (!incident.zone.reopened_at) fail('Cần xác nhận an toàn và mở đường trước.');
      // Closing/unlocking may be requested while towing is still in progress. Cargo recovery
      // is recorded by syncSandbox only after the vehicle actually reaches its station.
      // The road may have reopened automatically, so releasing can be the admin's first step.
      incident.confirmed_at ||= at; incident.confirmed_by ||= actor;
      incident.zone.confirmed_at ||= at; incident.zone.confirmed_by ||= actor;
      Object.assign(incident, { status: 'closed', closed_at: at, closed_by: actor });
    }
    incident.history.push({ action, from: previous, to: incident.status, at, actor, note: text });
    incident.notifications.push({ action, at, to: incident.reporter, note: text });
  });
}
function replacementReady(id, actor) {
  return changeSimFault(id, (incident, at) => {
    if (incident.cargo?.condition !== 'damaged') fail('Nhiệm vụ này không chờ hàng thay.');
    if (incident.cargo.replacement_ready_at) fail('Đã ghi nhận hàng thay.');
    Object.assign(incident.cargo, { replacement_ready_at: at, replacement_ready_by: actor });
    Object.assign(incident.task, { state: 'Đã có hàng thay · ghép lại', disposition: 'requeued', reassignment_allowed: true });
    incident.history.push({ action: 'replacement_ready', at, actor, note: 'Đã có hàng thay tại điểm lấy.' });
    incident.notifications.push({ action: 'replacement_ready', at, to: incident.reporter, note: 'Đã có hàng thay.' });
  });
}
// Giây mô phỏng có hàng thay, lưu lại để dựng lại phiên sau khi khởi động lại máy chủ.
function saveReplacementSecond(id, second) {
  return changeSimFault(id, incident => { incident.cargo.replacement_s = second; });
}
// ---- Hết pin trong mô phỏng: 3 bước, xe đứng tại chỗ suốt quá trình, hàng và nhiệm vụ vẫn của xe đó ----
// Nhân viên xác nhận và mang pin ra chỗ xe → nhân viên ghi đã lắp pin → quản trị viên chạy thử, mở đường.
const BATTERY_CAUSES = { not_charged: 'Không sạc đủ trước chuyến', degraded: 'Pin chai, sụt nhanh',
  cell_fault: 'Lỗi cell hoặc mạch quản lý pin', connector: 'Lỏng hoặc hỏng đầu nối', unknown: 'Chưa xác định' };
// charged_soc_pct: mức pin phiên mô phỏng đang có, do máy chủ truyền vào (không lấy từ người dùng).
function batteryService(incident, at, actor, details) {
  const method = String(details.method || ''), cause = String(details.cause || '');
  const [location, oldId, newId] = ['location', 'old_battery_id', 'new_battery_id']
    .map(field => String(details[field] || '').trim());
  const battery = Number(details.battery_soc_pct), note = String(details.note || '').trim();
  if (!['charge', 'replace'].includes(method) || !location || location.length > 200 ||
      !Number.isFinite(battery) || battery < 20 || battery > 100)
    fail('Cần phương án sạc hoặc thay pin, vị trí và mức pin từ 20% đến 100%.', 400);
  if (!Object.hasOwn(BATTERY_CAUSES, cause)) fail('Cần chọn nguyên nhân hết pin.', 400);
  if (!oldId || oldId.length > 60) fail('Cần ghi mã pin đang gắn trên xe lúc hết pin.', 400);
  if (method === 'replace' && (!newId || newId.length > 60 || newId.toLowerCase() === oldId.toLowerCase()))
    fail('Thay pin thì cần ghi mã pin mới, khác mã pin cũ.', 400);
  if (note.length > 2000) fail('Ghi chú tối đa 2.000 ký tự.', 400);
  const charged = Math.round(Number(details.charged_soc_pct) * 10) / 10;
  if (method === 'charge' && !(battery <= charged)) {
    const wait = Math.ceil(Number(details.ready_in_s) / 60);
    fail(`Pin mới sạc được ${charged.toLocaleString('vi-VN')}%, không ghi cao hơn mức này.${charged < 20
      ? ` Cần tối thiểu 20% (còn khoảng ${wait} phút mô phỏng), hoặc chọn thay pin.` : ''}`);
  }
  return { method, cause_code: cause, cause: BATTERY_CAUSES[cause], location, old_battery_id: oldId,
    new_battery_id: method === 'replace' ? newId : null, battery_soc_pct: battery, note, at, actor };
}
function batteryStep(id, action, actor, role, details = {}) {
  if (action === 'test_release' && role !== 'admin') fail('Chỉ quản trị viên được thực hiện bước này.', 403);
  const note = String(details.note || '').trim();
  if (note.length > 2000) fail('Ghi chú tối đa 2.000 ký tự.', 400);
  return changeSimFault(id, (incident, at, incidents) => {
    if (incident.status === 'closed') fail('Hồ sơ sự cố đã kết thúc.');
    let step = action;
    const previous = incident.status;
    incident.zone ||= { edge_ids: incident.edge_id ? [incident.edge_id] : [] };
    let recorded = { note };
    if (action === 'confirm_scene') {
      if (incident.zone.confirmed_at) fail('Hiện trường đã được xác nhận.');
      incident.confirmed_at ||= at; incident.confirmed_by ||= actor;
      Object.assign(incident.zone, { confirmed_at: at, confirmed_by: actor, note });
      incident.battery_dispatched_at = at;
      Object.assign(incident.task ||= {}, { state: 'Tạm dừng · chờ thay pin tại chỗ', reassignment_allowed: false });
      if (previous === 'pending_confirmation') incident.status = 'confirmed';
    } else if (action === 'battery_service') {
      if (incident.battery_service) fail('Đã ghi nhận xử lý pin.');
      if (!incident.zone.confirmed_at) fail('Cần xác nhận hiện trường trước khi ghi xử lý pin.');
      // staff_arrived do máy chủ lấy từ phiên mô phỏng (không lấy từ người dùng).
      if (details.staff_arrived === false) fail('Nhân viên chưa mang pin tới chỗ xe, chưa ghi được đã lắp pin.');
      incident.battery_service = batteryService(incident, at, actor, details);
      recorded = incident.battery_service;
      incident.status = 'repaired';
    } else if (action === 'test_release') {
      if (previous !== 'repaired' || !incident.battery_service) fail('Cần ghi xử lý pin trước khi chạy thử.');
      if (!incident.zone.confirmed_at) fail('Cần xác nhận hiện trường trước khi mở khóa.');
      if (typeof details.test_passed !== 'boolean') fail('Cần ghi kết quả chạy thử: đạt hoặc không đạt.', 400);
      recorded = { note, test_passed: details.test_passed };
      if (details.test_passed) {
        Object.assign(incident, { status: 'closed', closed_at: at, closed_by: actor,
          closing: closingFigures(incident, at, details.sample_s) });
        Object.assign(incident.task ||= {}, { state: `${incident.agv_id} chạy tiếp sau khi thay pin`, disposition: 'resumed' });
        Object.assign(incident.zone, { reopened_at: at, reopened_by: actor });
        incident.history.push({ action: 'road_reopened', at, actor: 'system', edge_ids: incident.zone.edge_ids,
          note: `Mở lại ${incident.zone.edge_ids.join(', ')}: ${incident.agv_id} đã thay pin và chạy thử đạt.` });
        applyBatteryFlag(incident, incidents, at);
      } else {
        // Chạy thử không đạt: lần xử lý này được lưu lại, hồ sơ quay về bước ghi xử lý pin.
        if (note.length < 5) fail('Chạy thử không đạt thì cần ghi rõ hiện tượng (từ 5 ký tự).', 400);
        incident.failed_services = [...(incident.failed_services || []),
          { ...incident.battery_service, failed_at: at, failed_by: actor, failure_note: note }];
        incident.battery_service = null;
        incident.status = 'confirmed';
        step = 'test_failed';
      }
    } else fail('Bước xử lý không hợp lệ.', 400);
    incident.history.push({ action: step, ...recorded, from: previous, to: incident.status, at, actor });
    incident.notifications.push({ action: step, at, to: incident.reporter, note: recorded.note });
  }, 'BATTERY_DEPLETED');
}
// Số liệu chốt hồ sơ: thời gian xe ngừng tính theo giờ mô phỏng, thời gian xử lý tính theo giờ thật.
function closingFigures(incident, at, sampleS) {
  const occurred = incident.evidence?.occurred_s;
  return { closed_s: sampleS ?? null,
    downtime_s: Number.isFinite(sampleS) && Number.isFinite(occurred) ? Math.max(0, sampleS - occurred) : null,
    handling_s: Math.max(0, Math.round((Date.parse(at) - Date.parse(incident.reported_at)) / 1000)) };
}
// Kết quả nhiệm vụ sau sự cố (giờ xe chạy tiếp, giờ giao xong) lấy từ phiên mô phỏng, ghi cả khi hồ sơ đã đóng.
function saveBatteryOutcome(id, outcome) {
  return changeSimFault(id, incident => {
    if (JSON.stringify(incident.outcome) === JSON.stringify(outcome)) return false;
    incident.outcome = outcome;
  }, 'BATTERY_DEPLETED');
}
// ---- Pin nghi lỗi: viên pin vừa gây sự cố còn nằm trên xe thì xe không được ghép việc cho đến khi kiểm tra đạt ----
const openFlags = (incidents, agvId) => incidents.filter(item =>
  item.agv_id === agvId && item.battery_flag && !item.battery_flag.cleared_at);
function clearFlags(incidents, agvId, at, actor, note) {
  for (const item of openFlags(incidents, agvId))
    Object.assign(item.battery_flag, { cleared_at: at, cleared_by: actor, clear_note: note });
}
function applyBatteryFlag(incident, incidents, at) {
  const service = incident.battery_service;
  if (service.method === 'replace')
    return clearFlags(incidents, incident.agv_id, at, service.actor, `Đã thay pin mới ${service.new_battery_id} ở hồ sơ ${incident.id}.`);
  if (service.cause_code === 'not_charged') return;
  incident.battery_flag = { battery_id: service.old_battery_id, reason: service.cause, at, cleared_at: null };
}
function flaggedAgvs(incidents = incidentStore.all()) {
  return [...new Set(incidents.filter(item => item.battery_flag && !item.battery_flag.cleared_at).map(item => item.agv_id))];
}
// Quản trị viên gỡ cờ: kiểm tra pin đạt, hoặc đã thay viên pin khác.
function checkBattery(agvId, actor, role, { result, note, new_battery_id } = {}) {
  if (role !== 'admin') fail('Chỉ quản trị viên được thực hiện bước này.', 403);
  const text = String(note || '').trim(), newId = String(new_battery_id || '').trim();
  if (!['passed', 'replaced'].includes(result)) fail('Cần chọn kết quả: pin đạt hoặc đã thay pin.', 400);
  if (text.length < 5 || text.length > 2000) fail('Ghi chú kiểm tra cần từ 5 đến 2.000 ký tự.', 400);
  return taskStore.withLock(() => {
    if (fs.existsSync(incidentStore.JOURNAL)) finish(JSON.parse(fs.readFileSync(incidentStore.JOURNAL, 'utf8')));
    const incidents = incidentStore.all(), flagged = openFlags(incidents, agvId);
    if (!flagged.length) fail('AGV này không bị gắn cờ pin nghi lỗi.');
    const incident = flagged.at(-1), oldId = incident.battery_flag.battery_id;
    if (result === 'replaced' && (!newId || newId.length > 60 || newId.toLowerCase() === oldId.toLowerCase()))
      fail('Cần ghi mã pin mới, khác mã pin đang nghi lỗi.', 400);
    const at = new Date().toISOString();
    const check = { action: 'battery_checked', at, actor, note: text, result, old_battery_id: oldId,
      new_battery_id: result === 'replaced' ? newId : null };
    clearFlags(incidents, agvId, at, actor, text);
    incident.history.push(check);
    const next = { incidents, tasks: null };
    writeJournal(next); finish(next);
    return incident;
  });
}
module.exports = { recover, transition, recordCargo, updateReport, resolveCargoReloaded,
  returnShelfCargo, shelfStep, batteryStep, saveBatteryOutcome, flaggedAgvs, checkBattery,
  replacementReady, saveReplacementSecond, advanceForklift, releaseForklift };
