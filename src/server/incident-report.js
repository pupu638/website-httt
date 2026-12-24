// Biên bản tổng hợp của một sự cố hết pin, dạng HTML một trang để in (lưu PDF) hoặc tải về.
const STEP_NAMES = { confirm_scene: 'Xác nhận sự cố, mang pin ra chỗ xe', battery_service: 'Lắp pin mới tại chỗ', test_release: 'Chạy thử đạt, mở khóa xe',
  test_failed: 'Chạy thử không đạt', battery_checked: 'Kiểm tra pin sau cờ nghi lỗi', agv_returned: 'Đưa AGV về trạm',
  road_reopened: 'Mở lại đường', cargo_returned: 'Chuyển hàng khỏi AGV', reject: 'Từ chối báo cáo', scene_report: 'Gửi biên bản',
  supplement: 'Bổ sung thông tin', photo: 'Thêm ảnh' };
const STATUS = { pending_confirmation: 'Chờ xác nhận', rejected: 'Báo cáo bị từ chối', confirmed: 'Đã xác nhận sự cố, chờ lắp pin',
  repaired: 'Đã lắp pin, chờ chạy thử', closed: 'Đã đóng' };
const SCENE = [['description', 'Mô tả hiện trường'], ['agv_condition', 'Tình trạng AGV'], ['cargo_condition', 'Tình trạng hàng hóa'],
  ['affected', 'Người / thiết bị bị ảnh hưởng'], ['immediate_action', 'Biện pháp xử lý tạm thời']];

const escape = value => String(value ?? '').replace(/[&<>"']/g,
  char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const time = value => value ? new Date(value).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false }) : '—';
const number = value => Number(value).toLocaleString('vi-VN', { maximumFractionDigits: 1 });
// Giây -> "12 phút 05 giây"; dùng chung cho giờ mô phỏng và giờ thật.
const span = seconds => Number.isFinite(seconds)
  ? `${Math.floor(seconds / 60)} phút ${String(Math.round(seconds % 60)).padStart(2, '0')} giây` : '—';
const clock = seconds => Number.isFinite(seconds)
  ? `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(Math.floor(seconds % 60)).padStart(2, '0')}` : '—';
const rows = pairs => `<table>${pairs.map(([name, value]) => `<tr><th>${escape(name)}</th><td>${escape(value ?? '—')}</td></tr>`).join('')}</table>`;
const list = (title, head, body) => body.length
  ? `<h2>${title}</h2><table><tr>${head.map(item => `<th>${item}</th>`).join('')}</tr>${body.map(line =>
    `<tr>${line.map(item => `<td>${escape(item ?? '—')}</td>`).join('')}</tr>`).join('')}</table>` : '';
const serviceText = service => [service.method === 'charge' ? 'Sạc pin' : 'Thay pin', `${number(service.battery_soc_pct)}%`, service.location,
  `Nguyên nhân: ${service.cause}`, `Pin ${service.old_battery_id}${service.new_battery_id ? ` → ${service.new_battery_id}` : ''}`,
  service.note].filter(Boolean).join(' · ');

// photos: [{ filename, mime_type, data_base64 }] do máy chủ đọc từ kho ảnh.
function renderReport(incident, { photos = [], printedBy = '', printedAt = new Date().toISOString() } = {}) {
  const evidence = incident.evidence, outcome = incident.outcome, closing = incident.closing, service = incident.battery_service;
  const flag = incident.battery_flag, scene = incident.scene_report;
  return `<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"><title>Biên bản ${escape(incident.id)}</title><style>
body{font:13px/1.5 "Segoe UI",Arial,sans-serif;color:#111;max-width:780px;margin:24px auto;padding:0 16px}
h1{font-size:19px;margin:0 0 4px;text-align:center}h2{font-size:14px;margin:18px 0 6px;border-bottom:1px solid #999}
.meta{text-align:center;color:#555}table{width:100%;border-collapse:collapse}th,td{border:1px solid #bbb;padding:4px 8px;text-align:left;vertical-align:top;white-space:pre-wrap}
th{background:#f2f2f2;width:28%}tr th+th{width:auto}img{max-width:48%;margin:4px}.sign{display:flex;justify-content:space-around;margin-top:36px;text-align:center;min-height:90px}
@media print{body{margin:0;max-width:none}tr,img{break-inside:avoid}}
</style></head><body>
<h1>BIÊN BẢN SỰ CỐ AGV HẾT PIN</h1>
<p class="meta">${escape(incident.id)} · ${escape(STATUS[incident.status] || incident.status)} · Môi trường mô phỏng</p>
<h2>1. Thông tin sự cố</h2>
${rows([['AGV', incident.agv_id], ['Nhiệm vụ', incident.task_id], ['Vị trí', incident.edge_id], ['Người báo cáo', incident.reporter],
    ['Thời điểm báo cáo', time(incident.reported_at)],
    ...(evidence ? [['Hết pin lúc (giờ mô phỏng)', clock(evidence.occurred_s)], ['Đích giao', evidence.destination_node_id],
      ['Tải trên xe', `${number(evidence.payload_kg)} kg`],
      ['Pin phút cuối', evidence.soc_series.map(point => `${point.before_s ? `-${point.before_s}s` : 'lúc dừng'}: ${number(point.soc_pct)}%`).join(' · ')]] : [])])}
<h2>2. Biên bản hiện trường</h2>
${scene ? rows([...SCENE.map(([field, label]) => [label, scene[field] || '—']), ['Người lập', `${scene.submitted_by} · ${time(scene.submitted_at)}`]]) : '<p>Chưa có biên bản hiện trường.</p>'}
${list('Cảnh báo gắn với hồ sơ', ['Cảnh báo', 'Mức', 'Bắt đầu'], (incident.alerts || []).map(alert =>
    [alert.title, alert.severity === 'critical' ? 'Khẩn cấp' : 'Cần theo dõi', time(alert.started_at)]))}
<h2>3. Xử lý pin</h2>
${service ? rows([['Kết quả', serviceText(service)], ['Người ghi', `${service.actor} · ${time(service.at)}`]]) : '<p>Chưa ghi xử lý pin.</p>'}
${list('Các lần chạy thử không đạt', ['Lần xử lý', 'Hiện tượng khi chạy thử', 'Người ghi'], (incident.failed_services || []).map(item =>
    [serviceText(item), item.failure_note, `${item.failed_by} · ${time(item.failed_at)}`]))}
<h2>4. Kết quả</h2>
${rows([['Nhiệm vụ', incident.task?.state], ['Hàng', incident.cargo?.state === 'recovered' ? `Đã thu hồi tại ${incident.cargo.location}` : 'Còn trên AGV'],
    ['Xe thực hiện tiếp', `${incident.agv_id} (không chuyển xe khác)`],
    ['Xe chạy lại (giờ mô phỏng)', outcome?.resumed_s != null ? clock(outcome.resumed_s) : 'Chưa ghi nhận'],
    ['Giao xong (giờ mô phỏng)', outcome?.completed_s != null ? clock(outcome.completed_s) : 'Chưa ghi nhận'],
    ['Xe lỗi ngừng hoạt động (giờ mô phỏng)', span(closing?.downtime_s)], ['Thời gian xử lý hồ sơ', span(closing?.handling_s)],
    ['Pin nghi lỗi', flag ? `${flag.battery_id} (${flag.reason}) · ${flag.cleared_at ? `đã gỡ cờ lúc ${time(flag.cleared_at)}: ${flag.clear_note}` : 'ĐANG GẮN CỜ, xe không được ghép việc trong mô phỏng'}` : 'Không']])}
${list('5. Diễn biến xử lý', ['Thời điểm', 'Người thực hiện', 'Bước', 'Ghi chú'], (incident.history || []).map(step =>
    [time(step.at), step.actor === 'system' ? 'Hệ thống' : step.actor, STEP_NAMES[step.action] || step.action,
      step.action === 'battery_service' ? serviceText(step) : step.note]))}
${list('Bổ sung', ['Thời điểm', 'Người bổ sung', 'Nội dung'], (incident.supplements || []).map(item => [time(item.at), item.actor, item.text]))}
${photos.length ? `<h2>Ảnh hiện trường</h2>${photos.map(photo =>
    `<img alt="${escape(photo.filename)}" src="data:${escape(photo.mime_type)};base64,${photo.data_base64}">`).join('')}` : ''}
<div class="sign"><div><b>Người báo cáo</b><br>(ký, ghi rõ họ tên)</div><div><b>Quản trị viên xử lý</b><br>(ký, ghi rõ họ tên)</div></div>
<p class="meta">Xuất bởi ${escape(printedBy)} lúc ${escape(time(printedAt))}</p>
</body></html>`;
}
module.exports = { renderReport };
