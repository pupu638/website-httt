(() => {
  const panel = document.getElementById('taskMatchingPanel');
  if (!panel) return;
  panel.querySelector('.panel-heading p').textContent = 'Lý do nhiệm vụ chờ được cập nhật định kỳ. Xe dỡ hàng xong chạy thẳng sang việc đã giữ chỗ; bật tự động ghép để nhận cả nhiệm vụ mới.';
  const $match = selector => panel.querySelector(selector);
  const escape = value => safe(value ?? '');
  const fmt = value => new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 }).format(Number(value));
  let context = null, source = 'simulation', requestId = 0, lastResult = null, committing = false;
  const commitButton = document.createElement('button');
  commitButton.type = 'button'; commitButton.className = 'button button-primary button-small';
  commitButton.id = 'commitTaskMatching'; commitButton.textContent = 'Xác nhận phân công';
  commitButton.disabled = true;
  $match('#runTaskMatching').after(commitButton);

  function setMode() {
    const label = $match('#matchingMode');
    const demo = source === 'simulation';
    label.classList.toggle('manual', !demo);
    label.textContent = demo
      ? 'TELEMETRY SERVER: trạng thái, vị trí và pin lấy từ mô phỏng chung. Bấm xác nhận để giao việc và cho AGV chạy theo tuyến mới.'
      : 'DỮ LIỆU NHẬP TAY: chỉ để thử giả định. Muốn giao việc, dùng telemetry server rồi tính lại.';
  }
  function renderInputs() {
    if (!context) return;
    const nodes = context.map.nodes.map(node => `<option value="${escape(node.id)}">${escape(node.id)} · (${escape(node.x_m)}, ${escape(node.y_m)})</option>`).join('');
    const runtime = new Map((context.simulation?.agvs || []).map(row => [row.agv_id, row]));
    $match('#matchingAgvRows').innerHTML = context.agvs.map(agv => {
      const sample = runtime.get(agv.agv_id);
      const edgeOption = sample?.current_edge_id ? `<option value="">${escape(sample.current_edge_id)} · ${Math.round(Number(sample.edge_progress) * 100)}% cạnh đường</option>` : '';
      return `<tr data-agv-id="${escape(agv.agv_id)}"><td><b>${escape(agv.agv_id)}</b>${agv.enabled ? '' : ' · đã tắt'}</td>`+
      `<td><select class="matching-status" aria-label="Trạng thái ${escape(agv.agv_id)}"><option value="idle">Rảnh</option><option value="busy">Đang thực hiện</option><option value="charging">Đang sạc</option><option value="fault">Sự cố</option><option value="maintenance">Sửa chữa</option><option value="paused">Tạm ngưng</option><option value="unknown">Chưa rõ</option></select></td>`+
      `<td><select class="matching-node" aria-label="Node ${escape(agv.agv_id)}">${edgeOption}${nodes}</select></td>`+
      `<td><input class="matching-battery" type="number" min="0" max="100" step="0.1" value="${escape(sample?.battery_soc_pct ?? 0)}" aria-label="Pin ${escape(agv.agv_id)}" /> %</td>`+
      `<td>${escape(agv.max_payload_kg)} kg</td></tr>`;
    }).join('');
    for (const agv of context.agvs) {
      const row = [...panel.querySelectorAll('#matchingAgvRows tr')].find(item => item.dataset.agvId === agv.agv_id);
      const sample = runtime.get(agv.agv_id);
      row.querySelector('.matching-node').value = sample?.current_node_id || (sample?.current_edge_id ? '' : agv.initial_node_id);
      row.querySelector('.matching-status').value = !agv.enabled ? 'unknown' : !sample ? 'unknown'
        : sample.operating_state === 'idle' && !sample.task_id ? 'idle'
          : sample.operating_state === 'charging' ? 'charging'
            : sample.operating_state === 'fault' ? 'fault'
              : sample.operating_state === 'maintenance' ? 'maintenance'
                : sample.operating_state === 'paused' ? 'paused' : 'busy';
    }
    setMode();
  }
  function states() {
    return [...panel.querySelectorAll('#matchingAgvRows tr')].map(row => ({
      agv_id: row.dataset.agvId,
      status: row.querySelector('.matching-status').value,
      current_node_id: row.querySelector('.matching-node').value,
      battery_pct: row.querySelector('.matching-battery').value
    }));
  }
  const clock = seconds => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
  const wall = iso => iso ? new Date(iso).toLocaleTimeString('vi-VN') : '—';
  function setStamp(result) {
    const stamp = $match('#matchingStamp'), telemetry = result.telemetry;
    stamp.classList.toggle('auto', Boolean($match('#matchingAuto').checked));
    stamp.textContent = telemetry
      ? `Dữ liệu AGV lấy lúc ${wall(result.calculated_at)} · giây mô phỏng ${telemetry.sample_elapsed_s} (${clock(telemetry.sample_elapsed_s)}) · kênh telemetry D5`
      : `Dữ liệu nhập tay lúc ${wall(result.calculated_at)}`;
  }
  function candidateList(pair) {
    if (!pair.candidates?.length) return '';
    return '<details><summary>So sánh các xe</summary><ul>' + pair.candidates.map(item => item.ok
      ? `<li class="${item.chosen ? 'chosen' : ''}">${escape(item.agv_id)}: rỗng ${fmt(item.empty_distance_m)} m · pin ${fmt(item.battery_pct)}% · phạt pin ${fmt(item.battery_penalty_m)} · điểm ${fmt(item.cost_m)}${item.chosen ? ' ← chọn' : ''}</li>`
      : `<li class="skipped">${escape(item.agv_id)}: loại — ${escape(item.reason)}</li>`).join('') + '</ul></details>';
  }
  function renderRounds(data) {
    const autoBox = $match('#matchingAuto');
    autoBox.checked = Boolean(data.auto);
    autoBox.disabled = !isAdmin();
    autoBox.parentElement.title = isAdmin() ? '' : 'Chỉ quản trị viên được bật hoặc tắt tự động ghép.';
    if (data.simulation) $match('#matchingSpeed').value = String(data.simulation.speed || 1);
    $match('#matchingStamp').classList.toggle('auto', Boolean(data.auto));
    const body = $match('#matchingRounds');
    const queued = data.queue || [];
    const reserved = !queued.length ? '' : `<tr><td><b>Giữ chỗ</b></td><td><small>chờ xe dỡ hàng xong</small></td><td>${queued.map(entry =>
      `<div class="round-pair"><b>${escape(entry.agv_id)} → ${escape(entry.task_id)}</b> · việc kế thứ ${escape(entry.order)} · đợt #${escape(entry.round_no)}`+
      `${entry.eta_at ? ` · dự kiến giao xong ${wall(entry.eta_at)}` : ''}${entry.late ? ' · <b class="queue-late">nguy cơ trễ hạn</b>' : ''}</div>`).join('')}</td></tr>`;
    if (!data.rounds.length) { body.innerHTML = reserved || '<tr><td colspan="3" class="task-empty">Chưa có đợt ghép nào.</td></tr>'; return; }
    body.innerHTML = reserved + data.rounds.map(round => `<tr><td><b>#${round.round_no}</b><br><small>${round.trigger === 'auto' ? 'tự động' : 'thủ công'}</small></td>`+
      `<td>${wall(round.matched_at)}<br><small>giây mô phỏng ${round.sample_elapsed_s}</small></td><td>${round.pairs.map(pair =>
        `<div class="round-pair"><b>${escape(pair.agv_id)} ↔ ${escape(pair.task_id)}</b>${pair.chained ? ' · nối từ dock' : ''} · ${escape(pair.priority || '')} · rỗng ${fmt(pair.empty_distance_m)} m + giao ${fmt(pair.delivery_distance_m)} m · pin lúc ghép ${fmt(pair.soc_at_match_pct)}%`+
        ` · pin ước tính ${fmt(pair.predicted_energy_wh)} Wh${pair.actual_energy_wh === null ? '' : ` / mô phỏng ${fmt(pair.actual_energy_wh)} Wh`}`+
        `<span class="round-status ${pair.status === 'Hoàn thành' ? 'done' : pair.status === 'Đang thực hiện' ? 'running' : ''}">${escape(pair.status)}</span></div>`).join('')}</td></tr>`).join('');
  }
  let lastRoundKey = '';
  function isAdmin() {
    try { return JSON.parse(sessionStorage.getItem('agvSessionUser') || 'null')?.role === 'admin'; } catch { return false; }
  }
  async function refreshRounds() {
    if (!sessionStorage.getItem('agvSessionToken')) return;
    try {
      const data = await api('/api/dispatch/rounds');
      renderRounds(data);
      const key = data.rounds.map(round => `${round.round_no}:${round.pairs.map(pair => pair.status).join('')}`).join('|')
        + (data.queue || []).map(entry => `|${entry.task_id}:${entry.agv_id}:${entry.order}`).join('');
      if (key !== lastRoundKey) {
        const first = lastRoundKey === '';
        lastRoundKey = key;
        if (!first) { await window.refreshTaskList?.(); if (context) await calculate({ clearError: false }); }
      }
      else if (source === 'simulation' && lastResult?.waiting?.length && document.querySelector('#view-tasks.active')) await calculate({ clearError: false });
    } catch { /* lần sau thử lại */ }
  }
  async function api(url, options = {}) {
    const token = sessionStorage.getItem('agvSessionToken');
    const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token || ''}` } });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error([data.errors?.[0], data.error].filter(Boolean).join(' ') || 'Không thể tính ghép cặp.'),
      { conflicts: data.conflicts || [], refreshRequired: Boolean(data.refresh_required) });
    return data;
  }
  function renderResult(result) {
    lastResult = result;
    commitButton.disabled = committing || source !== 'simulation' || !canCommit(result);
    const pairs = result.pairs || [], queue = result.queue || [];
    $match('#matchingSummary').textContent = `${pairs.length} cặp giao ngay · ${queue.length} nhiệm vụ nối tiếp (${queue.filter(entry => !entry.reserved).length} chưa xác nhận) · ${result.waiting.length} nhiệm vụ còn chờ · ${result.held_count} nhiệm vụ đang hoãn. Nguồn: ${result.source === 'simulation' ? `telemetry server tại giây ${result.telemetry?.sample_elapsed_s ?? '—'}` : 'nhập tay'}. Tối ưu quãng đường xe chạy rỗng; cần đủ pin để về trạm với ${result.battery_reserve_pct}% dự phòng.${result.flagged_agvs?.length ? ` Không ghép ${result.flagged_agvs.join(', ')}: pin nghi lỗi, chờ kiểm tra (xem Lịch sử pin ở trang Mô phỏng).` : ''}`;
    setStamp(result);
    $match('#matchingPairRows').innerHTML = pairs.map(pair =>
      `<tr><td><b>${escape(pair.agv_id)} ↔ ${escape(pair.task_id)}</b></td>`+
      `<td>${escape(pair.priority)}</td><td>${escape(pair.pickup_node_id)} → ${escape(pair.destination_node_id)}</td>`+
      `<td>${fmt(pair.empty_distance_m)} m</td><td>${fmt(pair.delivery_distance_m)} m</td>`+
      `<td>${fmt(pair.battery_pct)}% → ${fmt(pair.soc_after_dropoff_pct)}% → ${fmt(pair.remaining_battery_pct)}%<br><small>${fmt(pair.estimated_energy_wh)} Wh cả chuyến</small></td>`+
      `<td class="matching-reason">${escape(pair.reason || '')}${candidateList(pair)}</td></tr>`).join('') + queue.map(queueRow).join('')
      || '<tr><td colspan="7" class="task-empty">Chưa có cặp nào đủ điều kiện.</td></tr>';
    $match('#matchingWaiting').innerHTML = result.waiting.map(task =>
      `<div><b>${escape(task.task_id)}</b> · ${escape(task.priority)} · ${escape(task.reason)}</div>`).join('')
      || '<span>Không có nhiệm vụ đủ điều kiện nào đang chờ.</span>';
    document.dispatchEvent(new CustomEvent('matching:waiting',{detail:result.waiting}));
  }
  function queueRow(entry) {
    const known = entry.delivery_distance_m !== undefined;
    return `<tr class="matching-queued"><td><b>${escape(entry.agv_id)} → ${escape(entry.task_id)}</b><br><small>việc kế thứ ${escape(entry.order)} · ${entry.reserved ? 'đã giữ chỗ' : 'chờ xác nhận'}</small></td>`+
      `<td>${escape(entry.priority)}</td><td>${escape(entry.pickup_node_id)} → ${escape(entry.destination_node_id)}</td>`+
      (known ? `<td>${fmt(entry.empty_distance_m)} m</td><td>${fmt(entry.delivery_distance_m)} m</td>`+
        `<td>${fmt(entry.battery_pct)}% → ${fmt(entry.soc_after_dropoff_pct)}% → ${fmt(entry.remaining_battery_pct)}%<br><small>${fmt(entry.estimated_energy_wh)} Wh cả chuyến</small></td>`
        : '<td>—</td><td>—</td><td>—</td>')+
      `<td class="matching-reason">${escape(entry.reason || '')}${entry.late ? ' <b class="queue-late">Nguy cơ trễ hạn.</b>' : ''}</td></tr>`;
  }
  const newReservations = result => (result?.queue || []).filter(entry => !entry.reserved);
  const canCommit = result => Boolean(result?.pairs?.length || newReservations(result).length);
  async function calculate({ clearError = true } = {}) {
    if (!context || !sessionStorage.getItem('agvSessionToken')) return;
    const ownRequest = ++requestId;
    const button = $match('#runTaskMatching'), error = $match('#matchingError');
    lastResult = null;
    commitButton.disabled = true;
    button.disabled = true;
    if (clearError) { error.textContent = ''; error.classList.add('hidden'); }
    try {
      const result = await api('/api/tasks/matching/preview', { method: 'POST', body: JSON.stringify(source === 'manual' ? { states: states(), source } : { source }) });
      if (ownRequest === requestId) {
        if (source === 'simulation' && result.telemetry) { context.simulation = result.telemetry; renderInputs(); }
        renderResult(result);
      }
    } catch (cause) {
      if (ownRequest === requestId) { error.textContent = cause.message; error.classList.remove('hidden'); }
    } finally { if (ownRequest === requestId) button.disabled = false; }
  }
  async function loadContext() {
    if (!sessionStorage.getItem('agvSessionToken')) return;
    lastResult = null;
    commitButton.disabled = true;
    try {
      context = await api('/api/tasks/matching/context');
      source = 'simulation'; renderInputs();
      await calculate();
    } catch (cause) {
      const error = $match('#matchingError'); error.textContent = cause.message; error.classList.remove('hidden');
    }
  }
  window.refreshMatchingContext = loadContext;
  $match('#matchingDemo').textContent = 'Dùng telemetry server';
  $match('#runTaskMatching').addEventListener('click', calculate);
  $match('#matchingDemo').addEventListener('click', () => { source = 'simulation'; renderInputs(); calculate(); });
  $match('#matchingAgvRows').addEventListener('input', () => { source = 'manual'; commitButton.disabled = true; setMode(); });
  $match('#matchingAgvRows').addEventListener('change', () => { source = 'manual'; commitButton.disabled = true; setMode(); });
  commitButton.addEventListener('click', async () => {
    if (committing || source !== 'simulation' || !canCommit(lastResult)) return;
    committing = true;
    commitButton.disabled = true;
    const error = $match('#matchingError'); error.textContent = ''; error.classList.add('hidden');
    try {
      const result = await api('/api/tasks/matching/commit', { method: 'POST', body: JSON.stringify({
        run_id: lastResult.telemetry.run_id,
        dispatch_revision: lastResult.telemetry.dispatch_revision,
        preview_revision: lastResult.preview_revision,
        pairs: lastResult.pairs.map(pair => ({ task_id: pair.task_id, agv_id: pair.agv_id })),
        queue: newReservations(lastResult).map(entry => ({ task_id: entry.task_id, agv_id: entry.agv_id }))
      }) });
      await window.refreshTaskList?.();
      await window.AgvPlayback?.reload?.();
      await loadContext();
      if (typeof toast === 'function') toast(`Đã giao ${result.assigned.length} nhiệm vụ, giữ chỗ ${result.queued.length} nhiệm vụ nối tiếp.`);
    } catch (cause) {
      await loadContext();
      const details = cause.conflicts?.map(pair => `${pair.task_id} ↔ ${pair.agv_id}: ${pair.reason}`).join('\n');
      error.textContent = `${cause.message}${details ? `\n${details}` : ''}${cause.refreshRequired ? '\nĐề xuất mới đã hiển thị. Hãy xem lại trước khi xác nhận.' : ''}`;
      error.classList.remove('hidden');
    } finally {
      committing = false;
      commitButton.disabled = source !== 'simulation' || !canCommit(lastResult);
    }
  });
  $match('#matchingAuto').addEventListener('change', async event => {
    try { await api('/api/dispatch/auto', { method: 'POST', body: JSON.stringify({ enabled: event.target.checked }) }); await refreshRounds(); }
    catch (cause) { event.target.checked = !event.target.checked; const error = $match('#matchingError'); error.textContent = cause.message; error.classList.remove('hidden'); }
  });
  $match('#matchingSpeed').addEventListener('change', async event => {
    try { await api('/api/simulation/control', { method: 'POST', body: JSON.stringify({ action: 'speed', speed: Number(event.target.value) }) }); }
    catch (cause) { const error = $match('#matchingError'); error.textContent = cause.message; error.classList.remove('hidden'); }
  });
  setInterval(refreshRounds, 3000);
  refreshRounds();
  document.addEventListener('tasks:updated', () => { if (context) calculate({ clearError: false }); });
  document.querySelector('[data-view="tasks"]')?.addEventListener('click', () => { if (!context) loadContext(); });
  if (sessionStorage.getItem('agvSessionToken')) loadContext();
})();
