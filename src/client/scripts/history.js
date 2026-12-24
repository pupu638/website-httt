// Trang Lịch sử: lọc theo dạng, ngày, ca làm việc; dữ liệu lấy từ GET /api/history.
(() => {
  const $h = (selector, root = document) => root.querySelector(selector);
  const view = $h('#view-history');
  if (!view) return;

  const PAGE_SIZE = 25, REFRESH_MS = 5000;
  const ACTIONS = {
    'matching:reset': 'Đặt lại phiên vận hành', 'auth:login': 'Đăng nhập', 'auth:logout': 'Đăng xuất', 'auth:register': 'Đăng ký', 'auth:approve': 'Duyệt tài khoản', 'auth:reject': 'Từ chối đơn đăng ký',
    'auth:delete_account': 'Xóa tài khoản', 'task:import': 'Import file nhiệm vụ', 'task:create': 'Tạo thủ công',
    'task:update': 'Sửa nhiệm vụ', 'movement:state': 'Đổi trạng thái', 'movement:connection': 'Đổi kết nối',
    'matching:assign': 'Ghép cặp', 'matching:queue': 'Giữ chỗ nối việc', 'matching:auto_toggle': 'Bật/tắt tự động ghép',
    'task:complete': 'Hoàn thành nhiệm vụ', 'task:cancel': 'Hủy nhiệm vụ', 'task:hold': 'Hoãn nhiệm vụ', 'task:release': 'Bỏ hoãn nhiệm vụ',
    'incident:reported': 'Nhân viên báo cáo sự cố', 'incident:confirm': 'Xác nhận sự cố',
    'incident:inspect': 'Kiểm tra AGV', 'incident:start_repair': 'Bắt đầu sửa chữa',
    'incident:finish_repair': 'Hoàn tất sửa chữa', 'incident:close': 'Mở khóa AGV',
    'alert:opened': 'Cảnh báo mới', 'alert:acknowledged': 'Cảnh báo được xem', 'alert:cleared': 'Cảnh báo tự hết',
    'alert:linked': 'Cảnh báo gắn với sự cố', 'incident:task_fault': 'Báo sự cố khi đang chạy nhiệm vụ',
    'incident:cargo_recovered': 'Thu hồi hàng', 'incident:clear_agv': 'Mở lại AGV',
    'agv:delete': 'Xóa AGV', 'agv:schedule_disable': 'Hẹn tạm ngưng AGV', 'agv:disable': 'Tạm ngưng AGV',
    'agv:battery_flag': 'Gắn cờ pin nghi lỗi', 'agv:battery_check': 'Gỡ cờ pin nghi lỗi',
    'auth:update_profile': 'Cập nhật hồ sơ', 'auth:update_account': 'Cập nhật tài khoản'
  };
  // Hành động của lịch sử mô phỏng (kho riêng, khác lịch sử thực tế).
  const SIM_ACTIONS = {
    'session:scenario_loaded': 'Nạp kịch bản', 'session:started': 'Bắt đầu phiên', 'session:resumed': 'Tiếp tục chạy',
    'session:paused': 'Tạm dừng', 'session:auto_paused': 'Tự dừng do sự cố', 'session:reset': 'Đặt lại phiên',
    'session:speed_changed': 'Đổi tốc độ', 'session:finished': 'Chạy hết dữ liệu',
    'matching:matched': 'AGV được ghép nhiệm vụ', 'matching:requeued': 'Nhiệm vụ vào hàng đợi ghép lại',
    'matching:match_failed': 'Chưa ghép được AGV', 'incident:agv_returned': 'Đưa AGV lỗi về trạm',
    'matching:reserved': 'Giữ chỗ nhiệm vụ cho AGV', 'matching:queue_moved': 'Chuyển chỗ giữ sang xe khác',
    'matching:waiting_road': 'Nhiệm vụ chờ mở đường',
    'route:rerouted': 'Tính lại đường tránh', 'route:reroute_failed': 'Không có đường tránh',
    'route:started': 'Bắt đầu lộ trình', 'route:distance': 'Quãng đường đã đi', 'route:held': 'Xe dừng chờ đường',
    'route:reroute_checked': 'Kiểm tra đường tránh',
    'position:position': 'Vị trí AGV', 'event:event': 'Sự kiện nhiệm vụ',
    'route:released': 'Xe tiếp tục sau khi chờ',
    'alert:opened': 'Cảnh báo mới', 'alert:acknowledged': 'Cảnh báo được xem', 'alert:cleared': 'Cảnh báo tự hết',
    'alert:linked': 'Cảnh báo gắn với sự cố',
    'incident:reported': 'Báo cáo sự cố', 'incident:confirm': 'Duyệt sự cố', 'incident:reject': 'Từ chối báo cáo',
    'incident:inspect': 'Kiểm tra AGV', 'incident:start_repair': 'Bắt đầu sửa AGV', 'incident:finish_repair': 'Sửa AGV xong',
    'incident:close': 'Mở khóa AGV', 'incident:cargo_recovered': 'Thu hồi hàng', 'incident:confirm_zone': 'Xác nhận vùng an toàn',
    'incident:cargo_recovery_progress': 'Cập nhật thu hồi hàng',
    'incident:task_disposition': 'Quyết định với nhiệm vụ',
    'incident:scene_report': 'Gửi biên bản hiện trường', 'incident:supplement': 'Bổ sung thông tin', 'incident:photo': 'Thêm ảnh hiện trường',
    'incident:battery_service': 'Xử lý pin', 'incident:auto_confirm': 'Dữ liệu mô phỏng xác nhận sự cố',
    'incident:road_reopened': 'Mở lại đường', 'incident:cargo_reloaded': 'Xếp lại hàng lên AGV', 'route:unblocked': 'Giải phóng phong tỏa đường',
    'incident:clear_scene': 'Xác nhận an toàn, mở đường', 'incident:release': 'Sửa xong, mở khóa xe',
    'incident:confirm_scene': 'Xác nhận hiện trường', 'incident:test_release': 'Chạy thử đạt, mở khóa xe',
    'incident:test_failed': 'Chạy thử không đạt', 'incident:battery_checked': 'Kiểm tra pin, gỡ cờ nghi lỗi',
    'incident:cargo_returned': 'Đưa hàng khỏi AGV lỗi','incident:charging_started': 'Cắm sạc tại trạm','incident:replacement_ready': 'Có hàng thay', 'matching:task_held': 'Tạm giữ nhiệm vụ',
    'matching:task_resumed': 'AGV chạy tiếp nhiệm vụ', 'matching:resume_failed': 'Chưa chạy tiếp được nhiệm vụ'
  };
  const ALERT_TYPES = { battery_depleted: 'AGV hết pin', battery_drop: 'Pin tụt bất thường', report_missing: 'Nhắc gửi biên bản', report_overdue: 'Quá hạn gửi biên bản', service_missing: 'Nhắc ghi xử lý pin', cargo_dropped: 'AGV rớt hàng', shelf_collision: 'Va chạm kệ hàng', rack_proximity: 'Nguy cơ va kệ', agv_proximity: 'Nguy cơ va chạm giữa AGV',
    battery_reserve: 'Pin không đủ đi và về trạm', task_link_loss: 'Mất liên lạc khi có nhiệm vụ',
    position_anomaly: 'Vị trí / tuyến bất thường', stalled: 'AGV dừng lâu khi làm nhiệm vụ' };
  const SEVERITIES = { critical: 'Khẩn cấp', warning: 'Cần theo dõi' };
  const STATES = { idle: 'Rảnh', working: 'Đang làm việc', charging: 'Đang sạc', fault: 'Sự cố', maintenance: 'Bảo trì', paused: 'Tạm dừng' };
  const PHASES = { to_pickup: 'Đến điểm lấy hàng', loading: 'Bốc hàng', to_dropoff: 'Đến điểm giao hàng', unloading: 'Dỡ hàng', to_charger: 'Về trạm sạc' };
  const LINKS = { online: 'Trực tuyến', stale: 'Dữ liệu chậm', offline: 'Mất kết nối' };
  const DETAIL_LABELS = {
    file_name: 'Tên file', rows: 'Số dòng', created: 'Thêm mới', updated: 'Cập nhật', preserved: 'Giữ nguyên (đã phân công)',
    total_after: 'Tổng nhiệm vụ sau đó', task_ids: 'Mã nhiệm vụ', errors: 'Lỗi', error_count: 'Số lỗi',
    start_point: 'Điểm lấy', destination: 'Điểm giao', weight_kg: 'Khối lượng (kg)', deadline_at: 'Hạn hoàn thành',
    business_impact: 'Mức ảnh hưởng', priority: 'Mức ưu tiên', target: 'Tài khoản bị tác động', full_name: 'Họ tên',
    email: 'Email', phone: 'Điện thoại', reason: 'Lý do', enabled: 'Bật', round_no: 'Đợt ghép', trigger: 'Kích hoạt',
    pickup_node_id: 'Node lấy hàng', destination_node_id: 'Node giao hàng', empty_distance_m: 'Quãng đường chạy rỗng (m)',
    delivery_distance_m: 'Quãng đường giao hàng (m)', battery_pct: 'Pin lúc ghép (%)', soc_after_dropoff_pct: 'Pin dự kiến sau giao (%)',
    estimated_energy_wh: 'Năng lượng dự kiến (Wh)', candidates_considered: 'Số xe được xét', pairs: 'Các cặp', error: 'Lỗi',
    operating_state: 'Trạng thái', task_phase: 'Giai đoạn nhiệm vụ', fault_code: 'Mã lỗi', previous_state: 'Trạng thái trước',
    previous_phase: 'Giai đoạn trước', x_m: 'X (m)', y_m: 'Y (m)', heading_deg: 'Hướng (°)', current_node_id: 'Node hiện tại',
    current_edge_id: 'Cạnh hiện tại', next_node_id: 'Node kế tiếp', speed_mps: 'Vận tốc (m/s)', battery_soc_pct: 'Pin (%)',
    battery_voltage_v: 'Điện áp pin (V)', battery_temp_c: 'Nhiệt độ pin (°C)', load_state: 'Tình trạng tải', payload_kg: 'Tải trên xe (kg)',
    route_id: 'Lộ trình', route_remaining_m: 'Quãng đường còn lại (m)', distance_traveled_m: 'Đã đi (m)', run_id: 'Phiên mô phỏng',
    sim_elapsed_s: 'Giây mô phỏng', sample_at: 'Thời điểm bản tin', connection: 'Kết nối', previous_connection: 'Kết nối trước',
    last_seen_at: 'Nhận bản tin cuối', data_age_s: 'Tuổi dữ liệu (s)', sim_elapsed: 'Giây mô phỏng',
    dispatch_id: 'Mã phân công', assigned_at: 'Bắt đầu', completed_at: 'Hoàn thành',
    started_date: 'Ngày bắt đầu', started_shift: 'Ca bắt đầu', completed_date: 'Ngày hoàn thành',
    completed_shift: 'Ca hoàn thành', completed_sim_elapsed_s: 'Giây mô phỏng lúc hoàn thành',
    distance_m: 'Quãng đường dự kiến (m)',
    alert_id: 'Mã cảnh báo', type: 'Loại cảnh báo', severity: 'Mức độ', title: 'Tiêu đề', agv_ids: 'AGV liên quan',
    rack_id: 'Kệ', incident_id: 'Sự cố', clear_reason: 'Lý do hết cảnh báo', acknowledged_by: 'Người đã xem',
    acknowledged_at: 'Xem lúc', scenario: 'Kịch bản', scenario_name: 'Tên kịch bản', sample_elapsed_s: 'Giây mô phỏng',
    clearance_m: 'Khoảng hở (m)', predicted_clearance_m: 'Khoảng hở dự báo (m)', safe_distance_m: 'Khoảng an toàn (m)',
    stopped_s: 'Đứng yên (s)', phase: 'Pha nhiệm vụ', reasons: 'Lý do', current_soc_pct: 'Pin hiện tại (%)',
    after_dropoff_pct: 'Pin sau giao (%)', after_return_pct: 'Pin sau khi về trạm (%)', reserve_pct: 'Pin dự phòng (%)',
    remaining_distance_m: 'Quãng đường còn lại (m)', alert_ids: 'Cảnh báo trước đó', alerts: 'Cảnh báo trước đó',
    agvs: 'AGV trong phiên', tasks: 'Nhiệm vụ trong phiên', matches: 'Kết quả ghép AGV ↔ nhiệm vụ',
    duration_s: 'Thời lượng (s)', pickup: 'Điểm lấy', payload_kg: 'Tải (kg)', source: 'Nguồn',
    edge_path: 'Các cạnh đi qua', length_m: 'Chiều dài (m)', blocked_edges: 'Đường bị phong tỏa', speed: 'Tốc độ (×)',
    from: 'Từ', to: 'Đến', edge_id: 'Cạnh', cargo_state: 'Tình trạng hàng', description: 'Mô tả', fault_code: 'Mã lỗi',
    action: 'Bước xử lý', note: 'Ghi chú', actor: 'Người thực hiện',
    history_run_id: 'Mã lần chạy', event_id: 'Mã sự kiện', event_type: 'Sự kiện',
    elapsed_s: 'Giây xảy ra', source_elapsed_s: 'Giây dữ liệu của AGV',
    timestamp: 'Thời điểm dữ liệu', reason_code: 'Mã nguyên nhân',
    traffic_hold: 'Trạng thái chờ', held_at_s: 'Bắt đầu chờ (giây)', waited_s: 'Thời gian chờ (giây)',
    method: 'Phương án xử lý', location: 'Vị trí xử lý', at: 'Thời điểm', cause: 'Nguyên nhân', cause_code: 'Mã nguyên nhân pin',
    old_battery_id: 'Mã pin cũ', new_battery_id: 'Mã pin mới', test_passed: 'Chạy thử đạt',
    from_soc_pct: 'Pin trước khi tụt (%)', window_s: 'Trong khoảng (s)', result: 'Kết quả',
    cargo_drop_confirmation: 'Dữ liệu xác nhận rớt hàng', before_elapsed_s: 'Giây trước khi rớt hàng',
    payload_before_kg: 'Tải trước khi rớt (kg)', payload_after_kg: 'Tải sau khi rớt (kg)',
    cargo_vehicle_check: 'Kiểm tra cơ cấu giữ hàng', repair_verified_at: 'Thử lại sau sửa lúc',
    recovered_weight_kg: 'Khối lượng thu hồi (kg)', floor_cleared_at: 'Dọn sạch mặt đường lúc',
    pickup_point_id: 'Điểm lấy hàng thu hồi', condition: 'Tình trạng hàng',
    agv_clearance: 'Vị trí AGV sau giải tỏa', task: 'Kết quả nhiệm vụ', confirmed: 'Đã xác minh',
    incident_step_id: 'Mã bước xử lý', node_id: 'Điểm trên bản đồ', reassignment_pickup_id: 'Điểm lấy lại',
    replayed_from_run_id: 'Phát lại từ lần chạy',
    order: 'Việc kế thứ', after_task_id: 'Nối sau nhiệm vụ', log_id: 'Mã dòng điều phối',
    reopened_edge_ids: 'Đoạn đường đã mở lại', reopened_at: 'Mở đường lúc',
    disposition: 'Kết quả xử lý', state: 'Trạng thái nhiệm vụ', decided_at: 'Quyết định lúc',
    decision_reasons: 'Căn cứ quyết định', reassignment_allowed: 'Được phân lại',
    scene_report: 'Biên bản hiện trường', agv_condition: 'Tình trạng AGV', cargo_condition: 'Tình trạng hàng hóa',
    affected: 'Người / thiết bị bị ảnh hưởng', immediate_action: 'Biện pháp xử lý tạm thời',
    submitted_by: 'Người gửi', submitted_at: 'Gửi lúc',
    candidates: 'Các AGV được xét', empty_distance_m: 'Quãng đường chạy rỗng (m)', battery_pct: 'Pin lúc ghép (%)',
    soc_after_dropoff_pct: 'Pin sau khi giao (%)', reversed_edges: 'Đoạn đi ngược chiều', recorded_s: 'Ghi nhận sự cố (giây)',
    from_edge_id: 'Đoạn đường trước giải tỏa', from_x_m: 'X trước giải tỏa (m)', from_y_m: 'Y trước giải tỏa (m)'
  };

  const filters = { category: '', from: '', to: '', shift: '', agv_id: '', status: '', q: '', session_id: '', history_run_id: '' };
  // scope: 'real' = lịch sử thực tế (/api/history); 'simulation' = lịch sử mô phỏng (/api/simulation-history).
  let scope = 'real';
  const actionLabel = entry => (scope === 'simulation' ? SIM_ACTIONS : ACTIONS)[`${entry.category}:${entry.action}`] || entry.action;
  let page = 1, loaded = false, loading = false, lastData = null;
  let requestId = 0;
  const expanded = new Set();

  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = number => String(number).padStart(2, '0');
  // Giờ Việt Nam cố định (UTC+7), cùng quy ước với máy chủ khi chia ngày/ca.
  function vnParts(iso) {
    const d = new Date(Date.parse(iso) + 7 * 3600000);
    return { date: `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`,
      time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`, iso: d.toISOString().slice(0, 10) };
  }
  const today = () => vnParts(new Date().toISOString()).iso;
  const token = () => sessionStorage.getItem('agvSessionToken') || '';

  async function request(params) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== '' && value != null) search.set(key, value);
    const endpoint = scope === 'simulation' ? '/api/simulation-history' : '/api/history';
    const response = await fetch(`${endpoint}?${search}`, { headers: { Authorization: `Bearer ${token()}` } });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Không tải được lịch sử.');
    return data;
  }

  function fill(select, options, keepValue) {
    const current = keepValue ?? select.value, first = select.options[0];
    select.innerHTML = '';
    select.appendChild(first);
    for (const [value, label] of options) select.appendChild(new Option(label, value));
    if (current && select.id === 'historyRun' && !options.some(([value]) => value === current))
      select.appendChild(new Option(current, current));
    if (current && select.id === 'historySession' && !options.some(([value]) => value === current))
      select.appendChild(new Option(current, current));
    select.value = [...select.options].some(option => option.value === current) ? current : '';
  }
  function renderFilterOptions(data) {
    fill($h('#historyCategory'), data.filters.categories.map(item => [item.id, item.label]), filters.category);
    fill($h('#historyShift'), data.filters.shifts.map(item => [item.id, `${item.label} (${pad(item.from_hour)}:00–${pad(item.to_hour)}:00)`]), filters.shift);
    fill($h('#historyAgv'), data.filters.agvs.map(id => [id, id]), filters.agv_id);
    filters.category = $h('#historyCategory').value; filters.shift = $h('#historyShift').value; filters.agv_id = $h('#historyAgv').value;
    if (scope === 'simulation') {
      fill($h('#historySession'), (data.filters.sessions || []).map(item => [item.session_id,
        `${item.session_id.slice(0, 8)} · ${item.owner} · ${item.scenarios.join(', ') || 'chưa chạy'} · ${item.alerts} cảnh báo`]), filters.session_id);
      filters.session_id = $h('#historySession').value;
      fill($h('#historyRun'), (data.filters.runs || []).map(item => [item.id,
        `${item.id.slice(0, 8)} · ${item.scenario_name || item.scenario} · ${vnParts(item.started_at).date} ${vnParts(item.started_at).time}`]), filters.history_run_id);
      filters.history_run_id = $h('#historyRun').value;
    }
  }

  function renderSummary(data) {
    const box = $h('#historyMetrics');
    box.innerHTML = data.filters.categories.map(({ id, label }) => {
      const count = data.summary.counts[id] || 0;
      return `<button type="button" class="history-card ${filters.category === id ? 'selected' : ''}" data-category="${id}" aria-pressed="${filters.category === id}"><span>${esc(label)}</span><b>${count}</b><small>bản ghi theo bộ lọc</small></button>`;
    }).join('');
    const failures = data.summary.failures;
    if (failures) box.insertAdjacentHTML('beforeend', `<button type="button" class="history-card has-failure ${filters.status === 'failure' ? 'selected' : ''}" data-status="failure"><span>Thất bại / lỗi</span><b>${failures}</b><small>trong dạng đang xem</small></button>`);
  }
  function renderChart(data) {
    const hourly = data.summary.hourly, max = Math.max(1, ...hourly);
    $h('#historyChart').innerHTML = hourly.map((count, hour) => {
      const shift = hour >= 6 && hour < 14 ? 'morning' : hour >= 14 && hour < 22 ? 'afternoon' : 'off';
      return `<div class="history-bar history-bar-${shift} ${count ? '' : 'history-bar-empty'}" title="${pad(hour)}:00 — ${count} bản ghi"><div class="history-bar-fill" style="height:${Math.round(count / max * 100)}%"></div><small>${pad(hour)}</small></div>`;
    }).join('');
    const { shifts } = data.summary;
    $h('#historyChartNote').textContent = `Ca sáng ${shifts.morning} · Ca chiều ${shifts.afternoon} · Ngoài ca ${shifts.off} bản ghi (giờ Việt Nam)`;
  }

  function chips(entry) {
    const d = entry.details || {}, out = [];
    const add = (label, value, unit = '') => { if (value !== null && value !== undefined && value !== '') out.push(`${label} ${esc(value)}${unit}`); };
    if (entry.category === 'movement') {
      if (entry.action === 'state') {
        add('Pin', d.battery_soc_pct, '%'); add('Tốc độ', d.speed_mps, ' m/s');
        add('Node', d.current_node_id || (d.current_edge_id ? `cạnh ${d.current_edge_id}` : null));
        add('Tải', d.payload_kg, ' kg'); if (d.fault_code) out.push(`Lỗi ${esc(d.fault_code)}`);
      } else { add('Pin', d.battery_soc_pct, '%'); add('Tuổi dữ liệu', d.data_age_s, ' s'); }
    } else if (entry.category === 'matching' && entry.action === 'assign' && entry.status === 'success') {
      add('Đợt', d.round_no); add('Ưu tiên', d.priority); add('Pin', d.battery_pct, '%');
      add('Rỗng', d.empty_distance_m, ' m'); add('Giao', d.delivery_distance_m, ' m');
    } else if (entry.category === 'matching' && entry.action === 'queue') {
      add('Đợt', d.round_no); add('Việc kế thứ', d.order); add('Nối sau', d.after_task_id);
    } else if (entry.category === 'task' && entry.action === 'complete') {
      add('AGV', entry.agv_id); add('Ngày', d.completed_date);
      add('Ca', ({ morning: 'sáng', afternoon: 'chiều', off: 'ngoài ca' })[d.completed_shift]);
    } else if (entry.category === 'task' && entry.action === 'import' && entry.status === 'success') {
      add('Thêm', d.created); add('Cập nhật', d.updated); add('Giữ nguyên', d.preserved);
    } else if (entry.category === 'task') {
      add('Ưu tiên', d.priority); add('Khối lượng', d.weight_kg, ' kg');
    }
    return out.map(text => `<span class="history-chip">${text}</span>`).join('');
  }
  function formatDetail(key, value) {
    if (value === null || value === undefined || value === '') return '—';
    if (key === 'operating_state' || key === 'previous_state') return STATES[value] || value;
    if (key === 'task_phase' || key === 'previous_phase') return PHASES[value] || value;
    if (key === 'connection' || key === 'previous_connection') return LINKS[value] || value;
    if (key === 'trigger') return value === 'auto' ? 'Tự động' : 'Thủ công';
    if (key === 'method') return ({ charge: 'Sạc pin', replace: 'Thay pin' })[value] || value;
    if (key === 'type' && ALERT_TYPES[value]) return ALERT_TYPES[value];
    if (key === 'condition') return ({ intact: 'Nguyên vẹn', damaged: 'Hư hỏng', missing: 'Thiếu hoặc thất lạc', unknown: 'Chưa rõ' })[value] || value;
    if (key === 'result') return ({ safe: 'An toàn', needs_repair: 'Cần sửa', passed: 'Pin đạt', replaced: 'Đã thay pin' })[value] || value;
    if (key === 'disposition') return ({ reassignment_ready: 'Sẵn sàng phân lại', cargo_hold: 'Tạm giữ' })[value] || value;
    if (key === 'severity') return SEVERITIES[value] || value;
    if (key === 'agvs' && Array.isArray(value)) return value.map(item => `${item.agv_id}${item.battery_soc_pct != null ? ` (pin ${item.battery_soc_pct}%)` : ''}`).join(', ');
    if (key === 'started_shift' || key === 'completed_shift')
      return ({ morning: 'Ca sáng', afternoon: 'Ca chiều', off: 'Ngoài ca' })[value] || value;
    if (typeof value === 'boolean') return value ? 'Có' : 'Không';
    if (key === 'pairs') return value.map(pair => `${pair.agv_id} ↔ ${pair.task_id}`).join(', ');
    if (Array.isArray(value)) return value.join(', ');
    if (['cargo_drop_confirmation','cargo_vehicle_check','agv_clearance','task','scene_report'].includes(key) && typeof value === 'object')
      return Object.entries(value).map(([field, item]) => `${DETAIL_LABELS[field] || field}: ${formatDetail(field, item)}`).join(' · ');
    if (typeof value === 'object') return JSON.stringify(value);
    if (/_at$/.test(key) && Number.isFinite(Date.parse(value))) { const p = vnParts(value); return `${p.date} ${p.time}`; }
    return String(value);
  }
  function detailRows(entry) {
    const base = [['Nội dung', entry.summary]];
    if (entry.actor) base.push([entry.actor_role === 'agv' ? 'AGV' : 'Người thực hiện', entry.actor_role && entry.actor_role !== 'agv' ? `${entry.actor} (${entry.actor_role})` : entry.actor]);
    if (entry.task_id) base.push(['Nhiệm vụ', entry.task_id]);
    const extra = Object.entries(entry.details || {}).map(([key, value]) => [DETAIL_LABELS[key] || key, formatDetail(key, value)]);
    return [...base, ...extra].map(([label, value]) => `<div><small>${esc(label)}</small><span>${esc(value)}</span></div>`).join('');
  }

  function renderRows(data) {
    const body = $h('#historyRows');
    if (!data.items.length) {
      body.innerHTML = '<tr><td colspan="6" class="history-empty">Không có bản ghi nào khớp bộ lọc.</td></tr>';
      return;
    }
    const categoryLabel = Object.fromEntries(data.filters.categories.map(item => [item.id, item.label]));
    body.innerHTML = data.items.map(entry => {
      const time = vnParts(entry.at), open = expanded.has(entry.id);
      const who = entry.category === 'movement' || (!entry.actor && entry.agv_id) ? entry.agv_id : entry.actor;
      const sub = scope === 'simulation' ? `Phiên ${String(entry.session_id || '').slice(0, 8)}${entry.task_id ? ` · ${entry.task_id}` : ''}`
        : entry.category === 'matching' ? [entry.agv_id, entry.task_id].filter(Boolean).join(' ↔ ')
        : entry.category === 'task' || entry.category === 'alert' ? entry.task_id : '';
      const row = `<tr class="history-row" data-id="${esc(entry.id)}" tabindex="0" aria-expanded="${open}">
        <td class="history-time"><b>${time.time}</b><small>${time.date}</small></td>
        <td><span class="history-pill cat-${entry.category}">${esc(categoryLabel[entry.category] || entry.category)}</span></td>
        <td class="history-actor"><b>${esc(who || '—')}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</td>
        <td>${esc(actionLabel(entry))}</td>
        <td><span class="history-summary-text">${esc(entry.summary)}</span>${chips(entry)}</td>
        <td><span class="history-status ${entry.status}">${entry.status === 'success' ? 'Thành công' : 'Thất bại / lỗi'}</span></td></tr>`;
      return open ? `${row}<tr class="history-detail"><td colspan="6"><div class="history-detail-grid">${detailRows(entry)}</div></td></tr>` : row;
    }).join('');
  }
  function renderPager(data) {
    const from = data.total ? (data.page - 1) * data.page_size + 1 : 0, to = Math.min(data.total, data.page * data.page_size);
    $h('#historyCount').textContent = `${data.total} bản ghi khớp bộ lọc`;
    $h('#historyPageInfo').textContent = data.total ? `Hiển thị ${from}–${to} trong ${data.total} bản ghi` : 'Không có bản ghi';
    const pages = [];
    for (let n = Math.max(1, data.page - 2); n <= Math.min(data.pages, data.page + 2); n++) pages.push(n);
    $h('#historyPager').innerHTML = `<button type="button" data-page="${data.page - 1}" ${data.page <= 1 ? 'disabled' : ''} aria-label="Trang trước">‹</button>`
      + pages.map(n => `<button type="button" data-page="${n}" class="${n === data.page ? 'current' : ''}">${n}</button>`).join('')
      + `<button type="button" data-page="${data.page + 1}" ${data.page >= data.pages ? 'disabled' : ''} aria-label="Trang sau">›</button>`;
  }

  async function load({ quiet = false } = {}) {
    if (quiet && loading) return;
    const id = ++requestId;
    loading = true;
    const error = $h('#historyError');
    try {
      const data = await request({ ...filters, page, page_size: PAGE_SIZE });
      if (id !== requestId) return;
      if (data.page !== page) page = data.page;
      lastData = data; loaded = true;
      renderFilterOptions(data); renderSummary(data); renderChart(data); renderRows(data); renderPager(data);
      error.classList.add('hidden');
    } catch (err) {
      if (id === requestId && !quiet) { error.textContent = err.message; error.classList.remove('hidden'); }
    } finally { if (id === requestId) loading = false; }
  }
  function applyFilters() { page = 1; expanded.clear(); load(); }

  const bind = (selector, key, event = 'change') => $h(selector).addEventListener(event, e => { filters[key] = e.target.value; applyFilters(); });
  bind('#historyCategory', 'category'); bind('#historyFrom', 'from'); bind('#historyTo', 'to'); bind('#historyShift', 'shift');
  bind('#historyAgv', 'agv_id'); bind('#historyStatus', 'status'); bind('#historySession', 'session_id');
  bind('#historyRun', 'history_run_id');
  // Chuyển giữa lịch sử thực tế và lịch sử mô phỏng: hai kho dữ liệu tách biệt nên bộ lọc được đặt lại.
  function setScope(nextScope) {
    scope = nextScope;
    for (const item of $h('#historyScope').querySelectorAll('button')) {
      const active = item.dataset.scope === scope; item.classList.toggle('active', active); item.setAttribute('aria-pressed', String(active));
    }
    $h('#historySessionLabel').classList.toggle('hidden', scope !== 'simulation');
    $h('#historyRunLabel').classList.toggle('hidden', scope !== 'simulation');
    const intro = headingIntro, title = headingTitle;
    if (title) title.textContent = scope === 'simulation' ? 'Lịch sử mô phỏng' : 'Lịch sử hệ thống';
    if (intro) intro.textContent = scope === 'simulation'
      ? 'Mỗi phiên mô phỏng ghi riêng: AGV nào, nhiệm vụ nào ghép với AGV nào, lộ trình, quãng đường, cảnh báo và sự cố. Không lẫn với lịch sử thực tế.'
      : 'Tra cứu đăng nhập, nhiệm vụ, di chuyển AGV, ghép cặp và cảnh báo thật theo dạng, ngày và ca làm việc.';
    resetFilters();
    lastData = null;
  }
  function resetFilters() {
    clearTimeout(searchTimer);
    Object.keys(filters).forEach(key => { filters[key] = ''; });
    for (const id of ['Category', 'From', 'To', 'Shift', 'Agv', 'Status', 'Search', 'Session', 'Run']) $h(`#history${id}`).value = '';
  }
  $h('#historyScope').addEventListener('click', e => {
    const button = e.target.closest('button[data-scope]');
    if (!button || button.dataset.scope === scope) return;
    setScope(button.dataset.scope);
    applyFilters();
  });
  // Lịch sử mô phỏng nằm trong tab con của trang Mô phỏng; trang Lịch sử chỉ còn lịch sử thực tế.
  const headingIntro = view.querySelector('.page-heading p'), headingTitle = view.querySelector('.page-heading h1');
  const homeNodes = [...view.children];
  let host = null;
  $h('#historyScope').classList.add('hidden');
  function mount(target) {
    if (!target) return;
    if (host !== target) { for (const node of homeNodes) target.append(node); host = target; }
    if (scope !== 'simulation') { setScope('simulation'); applyFilters(); } else load({ quiet: loaded });
  }
  function unmount() {
    if (!host) return;
    for (const node of homeNodes) view.append(node);
    host = null; setScope('real'); applyFilters();
  }
  const shown = () => host ? Boolean(document.querySelector('#view-simulation.active')) && !host.closest('.sim-tab-pane')?.classList.contains('hidden')
    : view.classList.contains('active');
  window.SimulationHistory = { mount, unmount, openRun(sessionId, runId) {
    document.querySelector('[data-view="simulation"]')?.click();
    if (window.SimulationTabs) window.SimulationTabs.select('history'); else setScope('simulation');
    filters.session_id = sessionId; filters.history_run_id = runId;
    $h('#historySession').value = sessionId || ''; $h('#historyRun').value = runId || '';
    applyFilters();
  } };
  let searchTimer;
  $h('#historySearch').addEventListener('input', e => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { filters.q = e.target.value.trim(); applyFilters(); }, 300); });

  $h('#historyToday').addEventListener('click', () => {
    filters.from = filters.to = today(); $h('#historyFrom').value = $h('#historyTo').value = filters.from; applyFilters();
  });
  $h('#historyReset').addEventListener('click', () => {
    resetFilters();
    applyFilters();
  });
  $h('#historyMetrics').addEventListener('click', e => {
    const card = e.target.closest('.history-card'); if (!card) return;
    if (card.dataset.category !== undefined) {
      filters.category = filters.category === card.dataset.category ? '' : card.dataset.category;
      $h('#historyCategory').value = filters.category;
    } else if (card.dataset.status) {
      filters.status = filters.status === card.dataset.status ? '' : card.dataset.status;
      $h('#historyStatus').value = filters.status;
    }
    applyFilters();
  });
  $h('#historyPager').addEventListener('click', e => {
    const button = e.target.closest('button[data-page]'); if (!button || button.disabled) return;
    page = Number(button.dataset.page); expanded.clear(); load();
  });
  function toggleRow(row) {
    if (!row || !lastData) return;
    const id = row.dataset.id;
    if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
    renderRows(lastData);
  }
  $h('#historyRows').addEventListener('click', e => toggleRow(e.target.closest('.history-row')));
  $h('#historyRows').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleRow(e.target.closest('.history-row')); } });

  // Xuất CSV theo đúng bộ lọc đang chọn (tối đa 5000 bản ghi mới nhất). BOM để Excel đọc đúng tiếng Việt.
  $h('#historyExport').addEventListener('click', async () => {
    const button = $h('#historyExport'); button.disabled = true;
    try {
      const data = await request({ ...filters, page: 1, page_size: 5000 });
      const categoryLabel = Object.fromEntries(data.filters.categories.map(item => [item.id, item.label]));
      const cell = value => `"${String(value ?? '').replace(/"/g, '""')}"`;
      const lines = [['Ngày', 'Giờ (VN)', 'Dạng', 'Hành động', 'Người / AGV', 'AGV', 'Nhiệm vụ', 'Nội dung', 'Trạng thái', 'Chi tiết (JSON)'].map(cell).join(',')];
      for (const entry of data.items) {
        const t = vnParts(entry.at);
        lines.push([t.date, t.time, categoryLabel[entry.category], actionLabel(entry), entry.actor,
          entry.agv_id, entry.task_id, entry.summary, entry.status === 'success' ? 'Thành công' : 'Thất bại', JSON.stringify(entry.details || {})].map(cell).join(','));
      }
      const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob); link.download = `lich-su${scope === 'simulation' ? '-mo-phong' : ''}-${today()}.csv`; link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      if (data.total > data.items.length) window.alert?.(`Chỉ xuất ${data.items.length}/${data.total} bản ghi mới nhất. Hãy thu hẹp bộ lọc để xuất phần còn lại.`);
    } catch (err) {
      const error = $h('#historyError'); error.textContent = err.message; error.classList.remove('hidden');
    } finally { button.disabled = false; }
  });

  // Tải khi mở tab Lịch sử; tự làm mới khi đang ở trang 1 và không mở dòng chi tiết nào.
  new MutationObserver(() => { if (!view.classList.contains('active')) return; if (host) unmount(); else if (!loading) load({ quiet: loaded }); })
    .observe(view, { attributes: true, attributeFilter: ['class'] });
  setInterval(() => {
    if (shown() && page === 1 && !expanded.size && token() && !document.hidden) load({ quiet: true });
  }, REFRESH_MS);
})();
