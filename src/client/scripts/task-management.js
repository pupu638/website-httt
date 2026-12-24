// Task intake: file parsing is local; D3 validation, priority and storage are owned by the server.
(() => {
  const $task = selector => document.querySelector(selector);
  const importButton = $task('#createTask');
  if (!importButton) return;
  const manualButton = document.createElement('button');
  manualButton.type = 'button'; manualButton.className = 'button button-outline';
  manualButton.id = 'taskManualButton'; manualButton.textContent = '＋ Tạo / sửa nhiệm vụ';
  importButton.before(manualButton);

  const normalize = value => String(value ?? '').trim().toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const escape = value => safe(value ?? '');
  const priorityRank = { 'Khẩn cấp': 0, 'Cao': 1, 'Bình thường': 2, 'Bị hoãn - chưa được nhận': 3 };
  const priorityClass = { 'Khẩn cấp': 'urgent', 'Cao': 'high', 'Bình thường': 'normal', 'Bị hoãn - chưa được nhận': 'held' };
  let waitingReasons = new Map(), faultIncidents = new Map();
  const isAdmin = () => { try { return JSON.parse(sessionStorage.getItem('agvSessionUser') || 'null')?.role === 'admin'; } catch { return false; } };

  function formatDeadline(value) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '';
    return new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Bangkok', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  }
  // Bị giữ do sự cố thì có incident_id và phải xử lý sự cố trước; còn lại là hoãn thường, bỏ hoãn được ngay.
  const plainHold = task => Boolean(task.hold_active) && !task.incident_id && !['Hoàn thành', 'Đã hủy'].includes(task.status);
  function rowHtml(task, actions = false) {
    const level = task.priority?.level || '';
    const coordinates = `${task.start_node_id} (${task.start_x_m}, ${task.start_y_m}) → ${task.destination_node_id} (${task.destination_x_m}, ${task.destination_y_m}) m`;
    return `<tr><td><b>${escape(task.task_id)}</b></td>`+
      `<td class="task-route" title="${escape(coordinates)}"><b>${escape(task.start_point)} → ${escape(task.destination)}</b><small>${escape(task.start_node_id)} → ${escape(task.destination_node_id)}</small></td>`+
      `<td>${escape(task.queued_agv && !task.assigned_agv ? 'Chờ nối việc' : plainHold(task) ? 'Bị hoãn' : task.status || 'Chờ ghép')}${plainHold(task) && task.blocked_reason ? `<small class="task-reason" title="${escape(task.blocked_reason)}">${escape(task.blocked_reason)}</small>` : ''}${!task.assigned_agv&&!task.hold_active&&waitingReasons.has(task.task_id) ? `<small class="task-reason" title="${escape(waitingReasons.get(task.task_id))}">${escape(waitingReasons.get(task.task_id))}</small>` : ''}${task.incident_id ? `<small> · ${escape(task.incident_id)}</small>` : ''}</td><td>${task.progress_percent == null ? '' : `${escape(task.progress_percent)}%`}</td>`+
      `<td>${task.queued_agv && !task.assigned_agv ? `${escape(task.queued_agv)}<small> · việc kế thứ ${escape(task.queued_order)}</small>` : escape(task.assigned_agv)}</td><td>${task.distance_m == null ? '' : `${escape(task.distance_m)} m`}</td>`+
      `<td>${escape(formatDeadline(task.deadline_at))}</td>`+
      `<td><span class="task-priority task-priority-${priorityClass[level] || 'normal'}" title="${escape(task.priority?.reason)}">${escape(level)}</span></td>`+
      (actions ? `<td>${['Hoàn thành', 'Đã hủy'].includes(task.status) ? '—' : `${plainHold(task) ? `<button type="button" class="button button-outline button-small release-task" data-task-id="${escape(task.task_id)}">Bỏ hoãn</button>` : !task.assigned_agv && !task.hold_active ? `<button type="button" class="button button-outline button-small hold-task" data-task-id="${escape(task.task_id)}">Hoãn</button>` : ''}${!task.hold_active || plainHold(task) ? `<button type="button" class="button button-outline button-small cancel-task" data-task-id="${escape(task.task_id)}">Hủy</button>` : ''}${task.assigned_agv ? `<button type="button" class="button button-outline button-small fault-task" data-task-id="${escape(task.task_id)}">Báo sự cố</button>` : ''}${isAdmin() && task.hold_active && task.incident_id ? `<button type="button" class="button button-outline button-small recover-task" data-task-id="${escape(task.task_id)}">Xác nhận hàng</button>` : ''}${isAdmin() && task.last_incident_id && faultIncidents.get(task.last_incident_id)?.status !== 'awaiting_cargo' && !faultIncidents.get(task.last_incident_id)?.vehicle_cleared_at ? `<button type="button" class="button button-outline button-small clear-fault-agv" data-incident-id="${escape(task.last_incident_id)}">Mở lại AGV</button>` : ''}`}</td>` : '')+'</tr>';
  }
  function render({ recalculate = true } = {}) {
    const ordered = [...tasks].sort((a, b) => (priorityRank[a.priority?.level] ?? 9) - (priorityRank[b.priority?.level] ?? 9)
      || Date.parse(a.deadline_at) - Date.parse(b.deadline_at)
      || Date.parse(a.requested_at) - Date.parse(b.requested_at));
    const recent = $task('#taskRows'), all = $task('#allTaskRows');
    if (recent) recent.innerHTML = ordered.slice(0, 3).map(task => rowHtml(task)).join('') || '<tr><td colspan="8" class="task-empty">Chưa có nhiệm vụ được nhập.</td></tr>';
    const filter = $task('#taskPriorityFilter')?.value || '';
    const visible = filter ? ordered.filter(task => task.priority?.level === filter) : ordered;
    if (all) all.innerHTML = visible.map(task => rowHtml(task, true)).join('') || `<tr><td colspan="9" class="task-empty">${filter ? 'Không có nhiệm vụ ở mức ưu tiên này.' : 'Chưa có nhiệm vụ được nhập.'}</td></tr>`;
    const cards = [...document.querySelectorAll('#view-tasks .metric-card .metric-value')];
    const counts = [tasks.length, tasks.filter(t => t.priority?.level === 'Khẩn cấp').length,
      tasks.filter(t => t.priority?.level === 'Cao').length, tasks.filter(t => t.priority?.level === 'Bị hoãn - chưa được nhận').length];
    counts.forEach((count, index) => { if (cards[index]) cards[index].innerHTML = `${String(count).padStart(2, '0')} <small>nhiệm vụ</small>`; });
    const summary = $task('#allTaskRows')?.closest('.panel')?.querySelector('.panel-head p, .panel-heading p');
    if (summary) summary.textContent = `${tasks.length} nhiệm vụ đã nhập · ưu tiên tính từ deadline và ảnh hưởng`;
    const nav = $task('[data-view="tasks"] em');
    if (nav) nav.textContent = tasks.length;
    const overviewCount = $task('#view-overview .metric-card:nth-child(3) .metric-value');
    if (overviewCount) overviewCount.innerHTML = `${String(tasks.length).padStart(2, '0')} <small>nhiệm vụ</small>`;
    const overviewFoot = $task('#view-overview .metric-card:nth-child(3) .metric-foot');
    if (overviewFoot) {
      const running = tasks.filter(task => task.assigned_agv && !['Hoàn thành', 'Đã hủy'].includes(task.status)).length;
      const done = tasks.filter(task => task.status === 'Hoàn thành').length;
      overviewFoot.textContent = `${running} đang giao · ${done} hoàn thành`;
    }
    const recentSummary = $task('#taskRows')?.closest('.panel')?.querySelector('.panel-heading p');
    if (recentSummary) recentSummary.textContent = 'Xếp theo mức ưu tiên và hạn hoàn thành';
    if (recalculate) document.dispatchEvent(new Event('tasks:updated'));
  }
  async function api(url, options = {}) {
    const token = sessionStorage.getItem('agvSessionToken');
    const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token || ''}`, ...(options.headers || {}) } });
    const data = await response.json();
    if (!response.ok) throw new Error([data.error, ...(data.errors || []).slice(0, 4)].filter(Boolean).join(' '));
    return data;
  }
  async function refresh({ recalculate = true } = {}) {
    if (!sessionStorage.getItem('agvSessionToken')) return;
    try {
      const data = await api('/api/tasks');
      if (data.tasks.some(task => task.last_incident_id)) {
        const incidents = await api('/api/incidents');
        faultIncidents = new Map(incidents.incidents.filter(item => item.scope === 'dispatch').map(item => [item.id, item]));
      }
      tasks.splice(0, tasks.length, ...data.tasks);
      render({ recalculate });
    } catch (error) {
      const message = $task('#taskLoadError');
      if (message) { message.textContent = error.message; message.classList.remove('hidden'); }
    }
  }
  window.refreshTaskList = refresh;
  document.addEventListener('matching:waiting', event => {
    waitingReasons = new Map((event.detail || []).map(item => [item.task_id, item.reason]));
    render({ recalculate: false });
  });
  const taskHeader = $task('#allTaskRows')?.closest('table')?.querySelector('thead tr');
  if (taskHeader) { const th = document.createElement('th'); th.textContent = 'THAO TÁC'; taskHeader.appendChild(th); }
  $task('#allTaskRows')?.addEventListener('click', async event => {
    const button = event.target.closest('.cancel-task'); if (!button) return;
    const id = button.dataset.taskId;
    if (!confirm(`Hủy nhiệm vụ ${id}? AGV chỉ có thể xác nhận hủy trước khi bốc hàng.`)) return;
    button.disabled = true;
    try { await api(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
      await refresh(); toast(`Đã hủy nhiệm vụ ${id}.`); }
    catch (error) { toast(error.message); button.disabled = false; }
  });
  const holdDialog = document.createElement('dialog'); holdDialog.className = 'task-fault-dialog';
  holdDialog.innerHTML = `<form id="taskHoldForm"><h2>Hoãn nhiệm vụ</h2><p id="taskHoldHint"></p><label>Lý do hoãn<textarea name="reason" maxlength="300" required rows="3" placeholder="Ví dụ: chờ hàng về kho"></textarea></label><p class="task-import-error" role="alert"></p><div class="task-fault-actions"><button type="button" class="button button-outline" data-close>Đóng</button><button type="submit" class="button button-primary">Hoãn nhiệm vụ</button></div></form>`;
  document.body.appendChild(holdDialog);
  holdDialog.querySelector('[data-close]').addEventListener('click', () => holdDialog.close());
  $task('#allTaskRows')?.addEventListener('click', async event => {
    const button = event.target.closest('.hold-task, .release-task'); if (!button) return;
    const id = button.dataset.taskId, form = holdDialog.querySelector('form');
    if (button.classList.contains('hold-task')) {
      const queued = tasks.find(task => task.task_id === id)?.queued_agv;
      form.reset(); form.dataset.taskId = id; form.querySelector('[role="alert"]').textContent = '';
      holdDialog.querySelector('#taskHoldHint').textContent = `${id} sẽ không được ghép cho AGV nào đến khi bạn bấm Bỏ hoãn.${queued ? ` Chỗ đang giữ trên ${queued} được trả lại.` : ''}`;
      holdDialog.showModal(); return;
    }
    button.disabled = true;
    try { await api(`/api/tasks/${encodeURIComponent(id)}/release`, { method: 'POST' }); await refresh(); toast(`Đã bỏ hoãn ${id}; nhiệm vụ về hàng chờ ghép.`); }
    catch (error) { toast(error.message); button.disabled = false; }
  });
  holdDialog.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget, button = form.querySelector('[type="submit"]'), error = form.querySelector('[role="alert"]');
    button.disabled = true; error.textContent = '';
    try { await api(`/api/tasks/${encodeURIComponent(form.dataset.taskId)}/hold`, { method: 'POST', body: JSON.stringify({ reason: form.elements.reason.value }) });
      holdDialog.close(); await refresh(); toast(`Đã hoãn ${form.dataset.taskId}.`); }
    catch (cause) { error.textContent = cause.message; } finally { button.disabled = false; }
  });
  const faultDialog = document.createElement('dialog'); faultDialog.className = 'task-fault-dialog';
  faultDialog.innerHTML = `<form id="taskFaultForm"><h2>Báo AGV gặp sự cố</h2><p id="taskFaultHint"></p><label>Mô tả sự cố<textarea name="description" minlength="10" maxlength="2000" required rows="4" placeholder="Mô tả tình trạng AGV và vị trí hiện tại"></textarea></label><p class="task-import-error" role="alert"></p><div class="task-fault-actions"><button type="button" class="button button-outline" data-close>Đóng</button><button type="submit" class="button button-primary">Gửi báo cáo</button></div></form>`;
  document.body.appendChild(faultDialog);
  faultDialog.querySelector('[data-close]').addEventListener('click', () => faultDialog.close());
  faultDialog.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault(); const form=event.currentTarget,button=form.querySelector('[type="submit"]'),error=form.querySelector('[role="alert"]');
    button.disabled=true; error.textContent='';
    try { const data=await api(`/api/tasks/${encodeURIComponent(form.dataset.taskId)}/fault`,{method:'POST',body:JSON.stringify({description:form.elements.description.value})});
      faultDialog.close();form.reset();await refresh();await window.refreshMatchingContext?.();
      toast(data.incident.cargo.picked_up?'Đã dừng AGV. Cần xác nhận thu hồi hàng trước khi phân lại.':'Đã dừng AGV; nhiệm vụ về hàng chờ ghép.');
    } catch(cause){error.textContent=cause.message} finally{button.disabled=false}
  });
  const recoveryDialog = document.createElement('dialog'); recoveryDialog.className = 'task-fault-dialog';
  recoveryDialog.innerHTML = `<form id="taskRecoveryForm"><h2>Xác nhận hàng đã thu hồi</h2><p>Hàng chỉ được phân lại khi đã xác nhận nguyên vẹn và ghi vị trí trên bản đồ D3.</p><label>Tình trạng hàng<select name="condition"><option value="intact">Nguyên vẹn</option><option value="damaged">Hư hỏng</option><option value="unknown">Chưa rõ</option></select></label><label>Vị trí hàng sau thu hồi<input name="location" required placeholder="Ví dụ: A-01 hoặc DOCK-1"></label><label>Ghi chú<textarea name="note" rows="3"></textarea></label><p class="task-import-error" role="alert"></p><div class="task-fault-actions"><button type="button" class="button button-outline" data-close>Đóng</button><button type="submit" class="button button-primary">Xác nhận hàng</button></div></form>`;
  document.body.appendChild(recoveryDialog);
  recoveryDialog.querySelector('[data-close]').addEventListener('click', () => recoveryDialog.close());
  recoveryDialog.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault();const form=event.currentTarget,button=form.querySelector('[type="submit"]'),error=form.querySelector('[role="alert"]');
    button.disabled=true;error.textContent='';
    try {const body=Object.fromEntries(new FormData(form));const data=await api(`/api/incidents/${encodeURIComponent(form.dataset.incidentId)}/recover-cargo`,{method:'POST',body:JSON.stringify(body)});
      recoveryDialog.close();form.reset();await refresh();await window.refreshMatchingContext?.();
      toast(data.incident.status==='requeued'?'Hàng nguyên vẹn; nhiệm vụ đã về hàng chờ ghép.':'Hàng chưa nguyên vẹn; nhiệm vụ vẫn bị giữ.');
    }catch(cause){error.textContent=cause.message}finally{button.disabled=false}
  });
  $task('#allTaskRows')?.addEventListener('click', async event => {
    const fault=event.target.closest('.fault-task');
    if(fault){const form=faultDialog.querySelector('form');form.dataset.taskId=fault.dataset.taskId;faultDialog.querySelector('#taskFaultHint').textContent=`Nhiệm vụ ${fault.dataset.taskId}: hệ thống sẽ xác định xe đã bắt đầu lấy hàng hay chưa từ dữ liệu mô phỏng.`;form.querySelector('[role="alert"]').textContent='';faultDialog.showModal();form.elements.description.focus();return}
    const recover=event.target.closest('.recover-task');
    if(recover){const task=tasks.find(item=>item.task_id===recover.dataset.taskId);if(!task?.incident_id)return;const form=recoveryDialog.querySelector('form');form.dataset.incidentId=task.incident_id;form.querySelector('[role="alert"]').textContent='';recoveryDialog.showModal();form.elements.location.focus();return}
    const clear=event.target.closest('.clear-fault-agv');
    if(clear){if(!confirm('Xác nhận AGV đã được kiểm tra và có thể nhận nhiệm vụ mới?'))return;clear.disabled=true;try{await api(`/api/incidents/${encodeURIComponent(clear.dataset.incidentId)}/clear-agv`,{method:'POST'});await refresh();await window.refreshMatchingContext?.();toast('Đã mở lại AGV.')}catch(cause){toast(cause.message);clear.disabled=false}}
  });
  $task('#taskPriorityFilter')?.addEventListener('change', render);

  function parseCsv(content) {
    const text = String(content).replace(/^\uFEFF/, '');
    const firstLine = text.split(/\r?\n/, 1)[0] || '';
    const delimiter = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
    const rows = []; let cells = [], value = '', quoted = false;
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (char === '"') { if (quoted && text[index + 1] === '"') { value += '"'; index++; } else quoted = !quoted; }
      else if (char === delimiter && !quoted) { cells.push(value); value = ''; }
      else if ((char === '\n' || char === '\r') && !quoted) {
        if (char === '\r' && text[index + 1] === '\n') index++;
        cells.push(value); value = '';
        if (cells.some(cell => cell.trim())) rows.push(cells);
        cells = [];
      } else value += char;
    }
    if (quoted) throw new Error('File CSV có dấu ngoặc kép chưa đóng.');
    cells.push(value); if (cells.some(cell => cell.trim())) rows.push(cells);
    if (rows.length < 2) throw new Error('File chưa có dữ liệu nhiệm vụ.');
    const headers = rows[0].map(normalize);
    if (headers.some(header => !header) || new Set(headers).size !== headers.length) throw new Error('Tên cột CSV bị trống hoặc trùng.');
    return rows.slice(1).map(values => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ''])));
  }
  function loadExcel() {
    if (window.XLSX) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/vendor/xlsx.full.min.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('Không tải được bộ đọc Excel từ máy chủ.'));
      document.head.appendChild(script);
    });
  }
  async function readRows(file) {
    const extension = file.name.split('.').pop().toLowerCase();
    if (extension === 'csv') return parseCsv(await file.text());
    if (extension !== 'xlsx' && extension !== 'xls') throw new Error('Chỉ hỗ trợ CSV, XLSX hoặc XLS.');
    await loadExcel();
    const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet) throw new Error('File Excel không có sheet dữ liệu.');
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false, dateNF: 'dd/mm/yyyy hh:mm' });
    if (!rows.length) throw new Error('File Excel chưa có dữ liệu nhiệm vụ.');
    return rows.map(row => Object.fromEntries(Object.entries(row).map(([name, value]) => [normalize(name), value])));
  }

  window.TaskFileReader = readRows; // phần Mô phỏng đọc file cùng một cách
  const dialog = document.createElement('div');
  dialog.id = 'taskImportModal'; dialog.className = 'task-import-overlay hidden';
  dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'taskImportTitle');
  dialog.innerHTML = '<div class="task-import-box"><button type="button" class="task-import-close" aria-label="Đóng">×</button><span class="section-kicker">NHẬP NHIỆM VỤ</span><h2 id="taskImportTitle">Chọn file nhiệm vụ</h2><p>Hỗ trợ CSV, XLSX, XLS. Ưu tiên được tính tự động sau khi kiểm tra với bản đồ D3.</p><button type="button" class="task-import-source"><span class="task-import-icon">⇧</span><span><b>Chọn file từ máy tính</b><small>CSV / Excel</small></span><em>Chọn file →</em></button><input type="file" accept=".csv,.xlsx,.xls" hidden><div class="task-file-requirements"><b>Cột bắt buộc</b><span>task_id · start_point · destination · deadline_at · weight_kg</span><small>weight_kg phải lớn hơn 0. Bốc hàng 10 giây, dỡ hàng 5 giây. Sau khi dỡ, AGV về ô đậu của mình. Có thể thêm requested_at, business_impact, hold_status, blocked_reason. Node và tọa độ lấy từ D3.</small></div><p class="task-import-error" role="alert"></p></div>';
  document.body.appendChild(dialog);
  const input = dialog.querySelector('input'), errorBox = dialog.querySelector('.task-import-error');
  const manualDialog = document.createElement('div');
  manualDialog.className = 'task-import-overlay hidden';
  manualDialog.setAttribute('role', 'dialog'); manualDialog.setAttribute('aria-modal', 'true');
  manualDialog.innerHTML = `<form class="task-import-box task-manual-form"><button type="button" class="task-import-close" aria-label="Đóng">×</button><span class="section-kicker">NHIỆM VỤ MỚI</span><h2>Tạo hoặc cập nhật nhiệm vụ</h2><p>Nếu task_id đã tồn tại và chưa được phân công, thông tin sẽ được cập nhật. Tọa độ lấy từ D3; bốc hàng 10 giây, dỡ hàng 5 giây. Sau khi dỡ, AGV về ô đậu của mình.</p><div class="task-form-grid"><label>Task ID<input name="task_id" required placeholder="TASK-108"></label><label>Điểm bắt đầu<input name="start_point" required placeholder="A-01"></label><label>Điểm đến<input name="destination" required placeholder="D1-01"></label><label>Khối lượng (kg)<input name="weight_kg" type="number" min="0.01" step="0.01" required></label><label>Deadline (ngày và giờ)<input name="deadline_at" type="datetime-local" required></label><label>Mức ảnh hưởng<select name="business_impact"><option value="normal">Bình thường</option><option value="high">Cao</option><option value="critical">Nghiêm trọng</option></select></label><label>Loại hàng<input name="cargo_type"></label><label>Trạng thái nhập<select name="hold_status"><option value="">Sẵn sàng</option><option value="blocked">Bị hoãn</option></select></label><label class="task-form-wide">Lý do hoãn<input name="blocked_reason"></label></div><p class="task-import-error" role="alert"></p><button type="submit" class="button button-primary">Lưu nhiệm vụ</button></form>`;
  document.body.appendChild(manualDialog);
  const manualForm = manualDialog.querySelector('form');
  const manualError = manualDialog.querySelector('.task-import-error');
  const closeManual = () => manualDialog.classList.add('hidden');
  manualButton.addEventListener('click', () => { manualError.textContent = ''; manualDialog.classList.remove('hidden'); manualForm.elements.task_id.focus(); });
  manualDialog.querySelector('.task-import-close').addEventListener('click', closeManual);
  manualDialog.addEventListener('click', event => { if (event.target === manualDialog) closeManual(); });
  manualForm.addEventListener('submit', async event => {
    event.preventDefault(); manualError.textContent = '';
    const body = Object.fromEntries(new FormData(manualForm));
    const local = body.deadline_at;
    body.deadline_at = `${local}:00+07:00`;
    const existing = tasks.find(task => task.task_id.toLowerCase() === body.task_id.trim().toLowerCase());
    const button = manualForm.querySelector('[type="submit"]'); button.disabled = true;
    try {
      await api(existing ? `/api/tasks/${encodeURIComponent(existing.task_id)}` : '/api/tasks',
        { method: existing ? 'PUT' : 'POST', body: JSON.stringify(body) });
      manualForm.reset(); closeManual(); await refresh();
      toast(existing ? 'Đã cập nhật nhiệm vụ.' : 'Đã tạo nhiệm vụ mới.');
    } catch (error) { manualError.textContent = error.message; }
    finally { button.disabled = false; }
  });
  const close = () => { dialog.classList.add('hidden'); input.value = ''; };
  importButton.addEventListener('click', () => { errorBox.textContent = ''; dialog.classList.remove('hidden'); dialog.querySelector('.task-import-source').focus(); });
  dialog.querySelector('.task-import-close').addEventListener('click', close);
  dialog.querySelector('.task-import-source').addEventListener('click', () => input.click());
  dialog.addEventListener('click', event => { if (event.target === dialog) close(); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !dialog.classList.contains('hidden')) close(); });
  input.addEventListener('change', async () => {
    const file = input.files?.[0]; if (!file) return;
    errorBox.textContent = 'Đang kiểm tra và tính ưu tiên...';
    input.disabled = true;
    try {
      const rows = await readRows(file);
      const result = await api('/api/tasks/import', { method: 'POST', body: JSON.stringify({ rows, file_name: file.name }) });
      close(); await refresh();
      const banner = $task('#taskImportResult');
      if (banner) { banner.textContent = `File ${file.name}: thêm ${result.created}, cập nhật ${result.updated}, giữ nguyên ${result.preserved} nhiệm vụ đã phân công. Tổng ${result.total}.`; banner.classList.remove('hidden'); }
      toast(`Đã thêm ${result.created} và cập nhật ${result.updated} nhiệm vụ.`);
    } catch (error) { errorBox.textContent = error.message || 'Không thể nhập file.'; input.value = ''; }
    finally { input.disabled = false; }
  });
  render(); refresh();
  document.querySelector('[data-view="tasks"]')?.addEventListener('click', () => refresh({ recalculate: false }));
  setInterval(() => {
    if (!document.hidden && sessionStorage.getItem('agvSessionToken') && $task('#view-tasks')?.classList.contains('active'))
      refresh({ recalculate: false });
  }, 2000);
  setInterval(() => { if (!document.hidden && sessionStorage.getItem('agvSessionToken')) refresh({ recalculate: false }); }, 30000);
})();
