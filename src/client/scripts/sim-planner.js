// Nhập và ghép nhiệm vụ riêng, sau đó chạy đúng danh sách này trong phiên Cơ bản.
(() => {
  const pane = document.querySelector('[data-sim-pane="tasks"]');
  if (!pane) return;
  const section = document.createElement('section');
  section.className = 'panel sim-task-panel sim-plan-panel';
  section.innerHTML = '<div class="panel-heading"><div><h2>Nhiệm vụ tự nhập</h2><p>Chạy thử dữ liệu của bạn: file giống mẫu ở trang Nhiệm vụ (task_id, start_point, destination, deadline_at, weight_kg). Danh sách này chỉ nằm trong Mô phỏng, không vào dữ liệu vận hành thật. Chạy theo kịch bản đang chọn: Cơ bản hoặc AGV hết pin.</p></div></div>'
    + '<div class="sim-plan-actions"><button type="button" class="button button-outline button-small" data-plan="import">⇧ Import CSV / Excel</button><button type="button" class="button button-primary button-small" data-plan="approve">Duyệt và chạy mô phỏng</button><button type="button" class="button button-outline button-small" data-plan="match">Tính lại kế hoạch</button><button type="button" class="button button-outline button-small" data-plan="clear">Xóa danh sách tự nhập</button><input type="file" accept=".csv,.xlsx,.xls" hidden></div>'
    + '<p class="sim-plan-message" role="status"></p><p class="sim-note sim-plan-fleet"></p><div class="sim-plan-result"></div>';
  pane.prepend(section);
  const find = selector => section.querySelector(selector);
  const input = find('input'), message = find('.sim-plan-message');
  let busy = false, currentPlan = null;

  async function api(url, body) {
    const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionStorage.getItem('agvSessionToken') || ''}` },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw new Error([data.error, ...(data.errors || []).slice(0, 4)].filter(Boolean).join(' '));
    return data;
  }
  function table(headers, rows) {
    const wrap = document.createElement('div'); wrap.className = 'table-wrap';
    const element = document.createElement('table'), head = element.createTHead().insertRow(), body = element.createTBody();
    for (const text of headers) { const th = document.createElement('th'); th.textContent = text; head.append(th); }
    for (const values of rows) { const tr = body.insertRow(); for (const value of values) tr.insertCell().textContent = value; }
    wrap.append(element); return wrap;
  }
  function render(plan) {
    currentPlan = plan;
    find('[data-plan="match"]').disabled = !plan.tasks.length;
    let admin=false;try{admin=JSON.parse(sessionStorage.getItem('agvSessionUser')||'{}').role==='admin'}catch{}
    find('[data-plan="approve"]').disabled = !admin||!plan.result?.pairs.length||Boolean(plan.approved);
    find('[data-plan="approve"]').textContent = plan.approved?'Đã duyệt':'Duyệt và chạy mô phỏng';
    find('[data-plan="clear"]').disabled = !plan.tasks.length;
    find('.sim-plan-fleet').textContent = `Đội xe giả định (rảnh tại trạm sạc): ${plan.fleet.map(item => `${item.agv_id} pin ${Math.round(item.battery_pct)}%`).join(' · ')}`;
    const result = plan.result;
    const pairs = new Map((result?.assignments || result?.pairs || []).map(item => [item.task_id, item]));
    const waiting = new Map((result?.waiting || []).map(item => [item.task_id, item.reason]));
    const parts = [];
    if (plan.tasks.length) {
      const summary = document.createElement('h3');
      summary.textContent = `${plan.file_name || 'Danh sách'} · ${plan.tasks.length} nhiệm vụ`
        + (result ? ` · đã xếp ${pairs.size}/${plan.tasks.length} nhiệm vụ (${result.pairs.length} chạy trước, ${pairs.size-result.pairs.length} gối đầu) · ${plan.approved?'đã duyệt':'chờ admin duyệt'}` : ' · chưa ghép');
      parts.push(summary, table(['NHIỆM VỤ', 'LẤY → GIAO', 'TẢI', 'ƯU TIÊN', 'AGV ĐƯỢC GHÉP', 'THỨ TỰ TRÊN XE', 'SAU NHIỆM VỤ', 'CHẠY RỖNG', 'GIAO', 'PIN KHI GIAO', 'LÝ DO'],
        plan.tasks.map(task => {
          const pair = pairs.get(task.task_id);
          return [task.task_id, `${task.start_point} → ${task.destination}`, `${task.weight_kg} kg`, task.priority?.level || '',
            pair?.agv_id || '—', pair?.order || '—', pair?.after_task_id || (pair?'Chạy trước':'—'), pair ? `${pair.empty_distance_m} m` : '—', pair ? `${pair.delivery_distance_m} m` : '—',
            pair ? `${pair.soc_after_dropoff_pct}%` : '—',
            pair?.reason || waiting.get(task.task_id) || (task.hold_active ? 'Đang bị hoãn, không ghép.' : '')];
        })));
    }
    find('.sim-plan-result').replaceChildren(...parts);
  }
  async function run(action, done, followScenario = true) {
    if (busy) return;
    busy = true;
    for(const button of section.querySelectorAll('button[data-plan]'))button.disabled=true;
    message.textContent = '';
    try {
      if (followScenario && await window.SandboxPlayback?.ensureScenario?.() === false)
        throw new Error('Chưa nạp được kịch bản đang chọn. Xem thông báo ở tab Bản đồ mô phỏng.');
      const plan = await action();
      render(plan);
      if(plan.snapshot)window.SandboxPlayback?.applySnapshot(plan.snapshot);
      if (done) message.textContent = done;
    }
    catch (error) { message.textContent = error.message; }
    finally {
      busy = false;
      find('[data-plan="import"]').disabled = false;
      if(currentPlan)render(currentPlan);
    }
  }
  const load = () => { if (sessionStorage.getItem('agvSessionToken')) run(() => api('/api/sandbox/plan'), undefined, false); };
  section.addEventListener('click', event => {
    const action = event.target.closest('button[data-plan]')?.dataset.plan;
    if (action === 'import') input.click();
    else if (action) run(() => api(`/api/sandbox/plan/${action}`, action==='approve'?{revision:currentPlan?.revision}:{}), action==='approve'
      ? 'Đã duyệt kế hoạch. AGV đang thực hiện nhiệm vụ; mở Sơ đồ mô phỏng để theo dõi.' : action==='match'
      ? 'Đã tính lại toàn bộ kế hoạch. Kiểm tra thứ tự nhiệm vụ rồi bấm Duyệt và chạy mô phỏng.' : 'Đã xóa danh sách tự nhập.', action !== 'clear');
  });
  input.addEventListener('change', () => {
    const file = input.files?.[0]; if (!file) return;
    run(async () => api('/api/sandbox/plan/import', { rows: await window.TaskFileReader(file), file_name: file.name }),
      'Đã tự ghép nhiệm vụ và xếp hàng đợi gối đầu. Kiểm tra kế hoạch rồi bấm Duyệt và chạy mô phỏng.').finally(() => { input.value = ''; });
  });
  // Tải lại mỗi khi mở tab (đổi tài khoản thì thấy đúng danh sách của tài khoản đó).
  document.querySelector('button[data-sim-tab="tasks"]')?.addEventListener('click', () => { message.textContent = ''; load(); });
})();
