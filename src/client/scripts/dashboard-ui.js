// Thanh trên cùng và khung hỗ trợ của trang vận hành: ngày hiện tại, chuông cảnh báo, hướng dẫn nhanh.
(() => {
  const date = document.querySelector('#topDate');
  function showDate() {
    if (!date) return;
    const text = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', weekday: 'long', day: 'numeric', month: 'long' }).format(new Date());
    date.textContent = text.charAt(0).toUpperCase() + text.slice(1);
  }
  showDate();
  setInterval(showDate, 60000);

  // Chuyển trang do data-view-link đảm nhận; ở đây chỉ cuộn tới khung cảnh báo.
  document.querySelectorAll('#notificationButton, [data-open-alerts]').forEach(button => button.addEventListener('click', () =>
    document.querySelector('#trackingAlerts')?.closest('.panel')?.scrollIntoView({ behavior: 'smooth', block: 'center' })));

  const help = document.createElement('dialog');
  help.className = 'account-dialog help-dialog';
  help.innerHTML = `<h2>Hướng dẫn nhanh</h2><ol>
    <li><b>Tạo nhiệm vụ:</b> vào <b>Nhiệm vụ</b>, chọn <b>Tạo / sửa nhiệm vụ</b> hoặc <b>Import nhiệm vụ</b> (CSV/Excel).</li>
    <li><b>Giao việc:</b> bấm <b>Tính ghép cặp</b>, xem đề xuất rồi bấm <b>Xác nhận phân công</b>.</li>
    <li><b>Theo dõi:</b> mở <b>Giám sát AGV</b> để xem vị trí, pin, tiến độ và cảnh báo của từng xe.</li>
    <li><b>Xe gặp sự cố:</b> bấm <b>Báo sự cố</b> ở nhiệm vụ. Nếu xe đã lấy hàng, quản trị viên xác nhận hàng rồi mở lại AGV.</li>
    <li><b>Diễn tập:</b> trang <b>Mô phỏng</b> chạy riêng theo tài khoản, không ảnh hưởng nhiệm vụ thật.</li>
    <li><b>Tra cứu:</b> trang <b>Lịch sử</b> lọc theo ngày, ca, loại hoạt động và AGV.</li></ol>
    <div class="account-dialog-actions"><button type="button" class="button button-primary">Đóng</button></div>`;
  document.body.appendChild(help);
  help.querySelector('button').addEventListener('click', () => help.close());
  document.querySelector('#helpButton')?.addEventListener('click', () => help.showModal());
})();
