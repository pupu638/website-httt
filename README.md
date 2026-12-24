# AGV Fleet

Website giám sát, điều phối và mô phỏng đội xe AGV trong kho.

Triển khai Render + Supabase: xem [hướng dẫn deployment](docs/RENDER_SUPABASE.md).

## Chạy website

1. Cài Node.js nếu máy chưa có.
2. Mở thư mục `D:\WEBSITE HTTT` trong VS Code.
3. Mở Terminal và chạy:

   ```powershell
   npm start
   ```

4. Mở `http://localhost:4173` trong trình duyệt.

Không mở trực tiếp `src/client/index.html` và không dùng Live Server vì phần tài khoản cần API của máy chủ Node.

Tài khoản quản trị demo: `phuong`. Lần chạy đầu tiên (chưa có `data/accounts/accounts.json`), server tạo mật khẩu ngẫu nhiên và in ra Terminal một lần. Muốn tự chọn mật khẩu, đặt biến môi trường `AGV_DEMO_ADMIN_PASSWORD` trước khi chạy `npm start` lần đầu.

## Phát lại 5 AGV trên bản đồ

Sau khi đăng nhập, mở **Giám sát AGV** hoặc **Mô phỏng** và bấm **Chạy thử**. Hai màn hình dùng chung một kịch bản (mặc định start: đầu ngày, cả 5 AGV rảnh ở dock sạc; kịch bản demo 10 phút có lỗi xe và mất liên lạc: 
ode tools/build_agv_tracking_dataset.js --scenario=demo, chạy bằng biến môi trường AGV_SIM_DIR=data/agv/simulation-demo); server phát một bản tin cho mỗi AGV mỗi 2 giây và giao diện lấy lại sau mỗi 2 giây. Ô **Chuyển động mượt** chỉ làm xe trượt êm giữa hai bản tin; tắt đi thì xe nhảy đúng theo từng bản tin. Có thể tạm dừng, tiếp tục và đặt lại; hết dữ liệu phiên tự dừng. Trong kịch bản demo, AGV-01 mất liên lạc ở giây 92–110 để thử trạng thái "Mất kết nối". Đây là dữ liệu mô phỏng, không phải tín hiệu từ AGV thật.

Dataset (39 cột, mô tả trong `data/agv/simulation/README.md`) nằm trong `data/agv/simulation`. Đây chỉ là dữ liệu nền ban đầu: khi lưu bản đồ mới, thêm hoặc tạm ngưng AGV, server tự dựng lại dữ liệu nền theo bản đồ và các xe đang bật, đồng hồ chung chạy tiếp nên không mất tiến độ nhiệm vụ. Riêng 4 kịch bản của trang **Mô phỏng** dùng tuyến dựng sẵn: vẫn chạy khi bản đồ mới giữ nguyên các điểm và đoạn đường chúng dùng; nếu các điểm/đoạn đó đổi, trang Mô phỏng báo lỗi rõ ràng cho tới khi trả lại hình học cũ hoặc tạo lại dữ liệu kịch bản.

Đồng hồ vận hành được lưu ở `data/agv/simulation/dispatches-clock.json`, nên khởi động lại server vẫn chạy tiếp từ giây cũ. Nút **Đặt lại** đưa xe về trạm và đồng hồ về 0: nhiệm vụ đã xong/đã hủy giữ nguyên, nhiệm vụ đang dở về **Chờ ghép**, xe đang giữ sự cố chưa mở lại vẫn đứng yên. Chỉ quản trị viên được **Đặt lại** và bật/tắt **Tự động ghép theo đợt**.

Bản tin đi qua kho dữ liệu thời gian thực D5 (`src/server/agv-realtime.js`); giao diện giám sát và thuật toán ghép cặp 3.0 đều đọc từ đó: `GET /api/agv/realtime`, `GET /api/agv/realtime/matching`, `GET /api/agv/realtime/history/:agvId`, `POST /api/agv/telemetry`. Xe mất kết nối hoặc dữ liệu quá hạn không bao giờ được giao việc. Giao diện 4.0 cảnh báo xe sát kệ, xe sát xe, xe dừng lâu, pin không đủ về trạm, mất liên lạc khi có task và vị trí hoặc tuyến bất thường; `GET /api/alerts` xem cảnh báo và `POST /api/alerts/:id/ack` đánh dấu đã xem. Chi tiết tại `docs/AGV_REALTIME_CHANNEL.md`. Đồng hồ phát lại điều khiển bằng `POST /api/simulation/control` (`start`, `pause`, `reset`); các tab cùng server xem một trạng thái. Thời gian bốc hàng là 10 giây, dỡ hàng là 5 giây.

Trang Nhiệm vụ cho phép tạo/sửa từng nhiệm vụ, import file theo `task_id` và xác nhận cặp AGV–nhiệm vụ. Sau khi xác nhận, backend lưu phân công và tạo tuyến mô phỏng mới để AGV đi tới điểm lấy, điểm giao và trạm sạc; xe đang làm việc không nhận thêm nhiệm vụ.

Trong **Mô phỏng → Nhiệm vụ & ghép AGV**, import file sẽ tự lập kế hoạch cho toàn bộ nhiệm vụ: việc chạy trước và việc gối đầu, kèm xe nhận, thứ tự và nhiệm vụ làm trước. Nhiệm vụ không đủ tải/pin/đường được ghi lý do chưa xếp được. Phiên **Cơ bản** đứng tại giây 0 cho tới khi quản trị viên bấm **Duyệt và chạy mô phỏng**; nút này duyệt đúng phiên bản kế hoạch đang xem và cho xe chạy ngay. Xe dỡ hàng xong nối việc từ điểm giao, hết việc mới về trạm. Nút **Tính lại kế hoạch** yêu cầu duyệt lại. Đặt lại giữ danh sách đã nhập để chạy lại. Tạm dừng trước khi import, tính lại hoặc xóa danh sách; dữ liệu này chỉ ở RAM và không ghi vào nhiệm vụ hay điều phối vận hành thật.

## Luồng nghiệp vụ 3.0: nhiệm vụ → ghép AGV theo đợt

1. Tạo file mẫu: `node tools/make_demo_tasks.js` (10 nhiệm vụ, `uploads/tasks/demo-10-nhiem-vu.xlsx`), rồi vào **Nhiệm vụ → Import nhiệm vụ**. Bảng hiện thông tin task và mức ưu tiên (tính từ deadline và ảnh hưởng).
2. **Quản lý AGV** là thông tin cố định của xe (D2); **Giám sát AGV** là trạng thái thời gian thực (vị trí, pin, quãng đường còn lại).
3. Ở khung **Ghép AGV với nhiệm vụ**, mỗi lần tính sẽ lấy trạng thái AGV hiện tại từ kênh D5 (thời điểm ghi ở góc khung), rồi ghép theo luật: ưu tiên nhiệm vụ khẩn → cao → thường; trong mỗi mức, `quãng đường xe chạy rỗng ngắn nhất` rồi `pin nhiều đi chuyến dài, pin ít đi chuyến ngắn`. Xe phải đủ pin để giao hàng, về trạm sạc và còn 20% dự phòng (`src/server/battery-model.js`).
4. Bật **Tự động ghép theo đợt**: đợt 1 ghép tối đa 5 nhiệm vụ cho 5 xe; sau khi dỡ hàng 5 giây, xe theo đường một chiều về ô đậu P1–P5 của mình. Nhiệm vụ hoàn thành khi dỡ xong, còn xe chỉ nhận việc mới khi về tới ô đậu. Lịch sử các đợt (cả pin ước tính so với pin mô phỏng) nằm cuối khung. Ô **Tốc độ mô phỏng** (1×–8×) giúp xem nhiều đợt nhanh hơn.

### Luồng phụ 3.0

- Nhiệm vụ chưa có AGV phù hợp vẫn ở trạng thái **Chờ ghép**. Bảng nhiệm vụ và khung ghép hiển thị lý do cụ thể như xe đang bận/sạc/sự cố, quá tải, thiếu pin hoặc không có đường. Khi xem trang Nhiệm vụ, lý do được tính lại định kỳ; nếu bật **Tự động ghép theo đợt**, backend thử ghép lại khi trạng thái AGV thay đổi và chỉ giao khi có cặp hợp lệ.
- Với nhiệm vụ đã phân công, nút **Báo sự cố** dừng lệnh AGV đang chạy và giữ xe lỗi khỏi các lần ghép mới. Nếu xe chưa bắt đầu bốc hàng, nhiệm vụ về **Chờ ghép**. Từ lúc bắt đầu bốc hàng, nhiệm vụ chuyển sang **Chờ thu hồi hàng**; admin dùng **Xác nhận hàng** để ghi tình trạng và vị trí. Hàng nguyên vẹn tại điểm D3 hợp lệ mới được phân lại; hàng hỏng/chưa rõ tiếp tục bị giữ. Sau khi kiểm tra xe, admin bấm **Mở lại AGV** để xe nhận nhiệm vụ mới.
## Kịch bản mô phỏng "AGV va vào kệ"

Phiên mô phỏng này chạy theo cùng quy tắc điều phối với bảng điều khiển chính (ghép cặp + hàng đợi nối việc):

- 10 nhiệm vụ (`SIM-TASK-101`…`110`) được ghép ngay từ đầu: việc giao ngay và việc giữ chỗ. `SIM-TASK-102` (D-03 → D2-01) luôn giao cho AGV-02, xe sẽ va kệ.
- Xe dỡ hàng xong chạy thẳng sang việc kế tiếp; hết việc mới về trạm.
- Khi va kệ, đoạn `E-015` bị phong tỏa: xe khác đi vòng; việc chỉ vào được qua `E-015` thì **chờ mở đường**. Riêng `SIM-TASK-102` được phép đi ngược chiều. Nhân viên đưa AGV-02 về tới trạm thì `E-015` tự mở lại, các xe đi đường gốc (quản trị viên có thể mở sớm hơn khi xác nhận an toàn).
- Việc đã giữ chỗ cho AGV-02 được chia lại ngay. Kéo xe mất khoảng 60 giây khi đường thông, lâu hơn nếu phải chờ xe đang đi trên tuyến. Chỉ khi AGV-02 thực sự về trạm, `SIM-TASK-102` mới được đưa lên đầu hàng đợi (hàng hư hỏng thì chờ có hàng thay).
- Kiểm tra va chạm dùng kích thước D2 và vùng đệm an toàn. Kiểm tra liên tục cả quãng di chuyển giữa hai mẫu, kể cả xe kéo và lúc rẽ; giao lộ và tuyến ngược chiều có quyền đi trước. Chờ lâu vẫn giữ kiểm tra va chạm và ghi sự kiện bị chặn, không cho xe xuyên qua nhau. Vệt trên bản đồ có các điểm rẽ trung gian; biểu tượng xe cùng kích thước với màn Giám sát để dễ quan sát.
- Quản trị viên mở khóa thì AGV-02 nhận việc trở lại.

Toàn bộ diễn biến được dựng trong `src/server/sandbox-shelf.js`, không ghi vào dữ liệu nhiệm vụ hay điều phối thật.

## Lịch sử hệ thống

Mục **Lịch sử** trên thanh bên tra cứu nhật ký hoạt động, lọc theo **dạng lịch sử** (đăng nhập & tài khoản, nhiệm vụ, di chuyển AGV, ghép cặp), **khoảng ngày** và **ca** (sáng 06:00–14:00, chiều 14:00–22:00, ngoài ca 22:00–06:00; giờ Việt Nam), ngoài ra có lọc theo AGV, trạng thái, từ khóa, bấm vào dòng để xem đủ thuộc tính và xuất CSV. Member không xem được lịch sử đăng nhập/tài khoản.

Nhật ký ghi vào `data/history/activity.jsonl` (mỗi dòng một bản ghi, chỉ thêm, không sửa) bởi `src/server/activity-log.js`; lịch sử di chuyển lấy từ kênh D5 qua `src/server/movement-recorder.js` (chỉ ghi khi trạng thái/giai đoạn/nhiệm vụ/mã lỗi hoặc kết nối đổi, kèm vị trí, pin, tốc độ, tải, lộ trình). API: `GET /api/history?category=&from=&to=&shift=&agv_id=&status=&q=&page=&page_size=`. Đặt `AGV_ACTIVITY_FILE` để đổi nơi lưu.

Khi AGV dỡ hàng xong, hệ thống lưu `Hoàn thành`, thời điểm/ngày/ca bắt đầu và kết thúc vào file nhiệm vụ, đồng thời thêm bản ghi `task:complete` có mã task, AGV và đợt phân công vào nhật ký. Task đã hoàn thành vẫn giữ kết quả sau khi khởi động lại server hoặc đặt lại mô phỏng. Nếu bật ghép tự động, nút **Tạm dừng** cũng dừng ghép các đợt mới; bấm **Tiếp tục** để cho phép ghép tiếp.

## Cấu trúc dự án

- `src/client`: giao diện HTML, CSS và JavaScript chạy trên trình duyệt.
- `src/server`: API, đăng nhập, đăng ký và quản lý account.
- `data`: dữ liệu nghiệp vụ đã được hệ thống quản lý.
- `uploads`: file CSV/Excel thô do người dùng tải lên trong tương lai.
- `models`: code mô hình ghép task với AGV và xử lý sự cố trong tương lai.
- `docs`: tài liệu kiến trúc và quy ước dự án.

Xem chi tiết tại `docs/PROJECT_STRUCTURE.md`.

## Lưu trữ account

Account nằm tại `data/accounts/accounts.json`. Mật khẩu được lưu dưới dạng băm. Trạng thái đăng nhập nằm trong `sessionStorage`, nên vẫn còn khi tải lại cùng tab và được xóa khi đăng xuất hoặc đóng tab.

### Cảnh báo và khóa đăng nhập

Nhập sai mật khẩu liên tiếp tới lần thứ 3 sẽ hiện cảnh báo **Sai 5 lần sẽ bị khóa đăng nhập trong 10 phút**; lần thứ 4 tiếp tục nhắc cảnh báo. Lần thứ 5 khóa đăng nhập của tài khoản trong 10 phút, kể cả khi nhập đúng mật khẩu trong thời gian khóa. Thử lại trong thời gian khóa không kéo dài thời hạn. Số lần sai và hạn khóa được lưu ở server, áp dụng chung cho các tab/trình duyệt và giữ nguyên khi khởi động lại server. Đăng nhập thành công hoặc hết hạn khóa sẽ bắt đầu lại số lần sai từ 0; khóa tạm thời không vô hiệu hóa tài khoản và không đăng xuất các phiên đang mở.

### Quên mật khẩu qua email

Người dùng bấm **Quên mật khẩu?**, nhập email đã gắn với tài khoản đang hoạt động, rồi mở liên kết trong email. Liên kết dùng một lần và hết hạn sau 15 phút. Sau khi nhập mật khẩu mới (ít nhất 8 ký tự), server thu hồi mọi phiên đăng nhập cũ; trang chuyển về màn hình đăng nhập để người dùng tự đăng nhập bằng mật khẩu mới. Tên tài khoản không tồn tại nhận cùng thông báo như tài khoản tồn tại. Tài khoản admin demo `phuong` ban đầu chưa có email; hãy thêm email trong **Hồ sơ của tôi** nếu muốn thử quên mật khẩu cho tài khoản này.

Để gửi email thật, cấu hình biến môi trường trước khi chạy `npm start`:

```powershell
$env:AGV_PUBLIC_URL = 'https://ten-mien-cua-ban.example'
$env:AGV_RESEND_API_KEY = 're_xxx'
$env:AGV_MAIL_FROM = 'AGV Fleet <no-reply@ten-mien-cua-ban.example>'
npm start
```

`AGV_PUBLIC_URL` phải là địa chỉ website mà người dùng mở được; domain trong `AGV_MAIL_FROM` cần được xác minh với Resend. Server chỉ lưu mã băm của link, không đưa link vào phản hồi API. Nếu chưa cấu hình dịch vụ gửi email, màn hình sẽ báo chưa thể gửi thay vì báo thành công giả.

Khi thử trên máy mà chưa có dịch vụ email, dùng lệnh sau (chỉ chạy local, không kết nối Supabase hay gửi email thật):

```powershell
npm run start:local
```

Mở `http://127.0.0.1:4173`, chọn **Đăng nhập → Quên mật khẩu?**, nhập email của tài khoản đã được duyệt. Email thử được ghi vào `data/accounts/reset-outbox.jsonl`. Trong terminal khác, chạy `npm run mail:local` để đọc email mới nhất, hoặc `npm run mail:local -- email@domain.com` để lọc theo email, rồi mở liên kết được in ra. Không có email mới nếu địa chỉ không thuộc tài khoản đang hoạt động; gửi lại cùng email trong vòng 60 giây không tạo liên kết mới.

Liên kết đặt lại vẫn dùng được khi tải lại trang, chỉ dùng một lần, và hết hạn sau 15 phút. Nhập mật khẩu mới ít nhất 8 ký tự và xác nhận trùng khớp. Thành công sẽ gỡ khóa đăng nhập tạm thời, xóa số lần sai, thu hồi mọi phiên đăng nhập cũ và chuyển về màn hình đăng nhập. Tài khoản do admin vô hiệu hóa không được đặt lại mật khẩu. Liên kết không hợp lệ hoặc hết hạn có nút **Yêu cầu liên kết mới**.

Launcher local chỉ lắng nghe ở `127.0.0.1` và dùng lưu trữ trên máy; không cần cấu hình dịch vụ bên ngoài. File hộp thư chứa link đặt lại, được Git bỏ qua cùng dữ liệu tài khoản và chỉ dùng để thử trên máy cá nhân. Nếu đã có server chạy, dừng bằng Ctrl+C rồi chạy lại `npm run start:local` để nạp mã mới.

### Gửi liên kết vào Gmail thật khi chạy local

1. Đăng ký Resend bằng chính Gmail sẽ nhận email thử. Trong **API Keys**, tạo key với quyền **Sending access**.
2. Sao chép `.env.local-mail.example` thành `.env.local-mail` nếu chưa có. Điền key vào `AGV_RESEND_API_KEY` trong tệp riêng trên máy; không gửi key qua chat. Tệp `.env.local-mail` được Git bỏ qua.
3. Giữ `AGV_MAIL_FROM="AGV Fleet <onboarding@resend.dev>"` để thử với email đăng ký Resend. Địa chỉ thử này chỉ gửi tới chính email của tài khoản Resend; gửi tới người khác cần tên miền gửi đã xác minh. Xem [giới hạn tên miền thử của Resend](https://resend.com/docs/api-reference/errors).
4. Trong **Hồ sơ của tôi** trên website, lưu đúng Gmail đó cho tài khoản đã được duyệt.
5. Dừng server hiện tại, rồi chạy `npm run start:local:email`. Lệnh này đọc `.env.local-mail`, dùng lưu trữ trên máy, chỉ mở website ở `127.0.0.1`, và gửi email qua Resend; không kết nối Supabase hay deploy website.
6. Bấm **Quên mật khẩu**, nhập Gmail ở bước 1, kiểm tra cả hộp thư đến và thư rác, rồi mở link trên chính máy đang chạy server. Liên kết dùng một lần trong 15 phút và không mở được trên thiết bị khác với địa chỉ `127.0.0.1`.

Lệnh `npm run start:local` vẫn dùng hộp thư thử nghiệm, kể cả khi đã điền API key. File mẫu không chứa key thật; chưa cấu hình key thì lệnh gửi email thật sẽ dừng và hướng dẫn điền cấu hình.

Chế độ local là bản demo chạy trên máy cá nhân. Khi triển khai Render, dùng launcher và cấu hình Supabase theo [hướng dẫn deployment](docs/RENDER_SUPABASE.md); cần đăng nhập lại sau khi server khởi động lại.

Mật khẩu mới (đăng ký, đổi, đặt lại) cần ít nhất 8 ký tự; email phải đúng định dạng và không trùng tài khoản khác hoặc yêu cầu đang chờ. Mật khẩu cũ ngắn hơn vẫn đăng nhập được. Nhiệm vụ mới phải có hạn sau hiện tại và điểm lấy khác điểm giao.

Trang **Tài khoản** chỉ dành cho admin: duyệt, sửa hồ sơ, đổi vai trò admin/nhân viên, khóa/mở khóa, đặt lại mật khẩu và xóa tài khoản. Mỗi người có thể sửa hồ sơ, đổi mật khẩu của mình qua **Hồ sơ của tôi**. Admin không thể tự khóa hoặc tự hạ quyền. AGV đã nhận việc và chưa kết thúc không được sửa cấu hình; bản đồ cũng không được cập nhật khi còn việc đang giao. Trang **Nhiệm vụ** cho phép hủy task chờ, hoặc task đã giao khi xe trực tuyến và chưa bắt đầu bốc hàng. Bộ giả lập xác nhận nhận/hủy lệnh; nếu xe từ chối hoặc mất liên lạc, trạng thái task không đổi.

## Luồng phụ 2.0

- **Từ chối đơn đăng ký:** Admin bấm **Từ chối** trong trang Tài khoản và ghi lý do. Người đăng ký thấy lý do khi đăng nhập đúng mật khẩu đã đăng ký, và gửi lại được đơn mới bằng tên và email cũ.
- **Hoãn / bỏ hoãn nhiệm vụ:** Nhiệm vụ chưa giao cho xe có nút **Hoãn** (bắt buộc ghi lý do); chỗ đang giữ trên xe được trả lại. Sửa hoặc nhập lại file không tự gỡ hoãn, chỉ nút **Bỏ hoãn** mới gỡ. Nhiệm vụ bị giữ do sự cố phải xác nhận hàng trước.
- **Xóa AGV:** Admin bấm **Xóa** trong Quản lý AGV. Chỉ xóa được xe rảnh đã về chỗ đậu, không giữ chỗ nhiệm vụ và không còn sự cố; đội xe phải còn ít nhất 1 xe. Cấu hình xe đã xóa nằm ở sheet `DeletedAGVs` của `data/agv/agvs.xlsx`, lịch sử giữ nguyên. Xe mẫu AGV-01 đến AGV-05 đã xóa vẫn xuất hiện trong 4 kịch bản mẫu của trang Mô phỏng.
- **Tạm ngưng AGV đang có nhiệm vụ:** Trong Quản lý AGV, admin bấm **Tạm ngưng**. Xe đang chạy được đánh dấu **Chờ tạm ngưng** và vẫn hoàn thành nhiệm vụ hiện tại. Ngay khi nhiệm vụ hoàn thành hoặc bị hủy, server chuyển xe sang tạm ngưng trước đợt ghép tự động tiếp theo. Admin có thể bấm **Hủy hẹn** khi xe còn chạy.
- **Kiểm tra tác động trước khi đổi bản đồ:** Import JSON D3 hiển thị nhiệm vụ đang chờ có điểm lấy/giao không còn hợp lệ và chặn lưu cho đến khi sửa. Nếu các điểm còn hợp lệ, server cập nhật node, tọa độ và phiên bản bản đồ của nhiệm vụ đang chờ cùng lúc lưu bản đồ, để chúng tiếp tục ghép được.
- **Import AGV có dòng lỗi:** File CSV/Excel bị lỗi sẽ không cập nhật xe nào. Trang hiển thị toàn bộ lỗi theo dòng, cột, giá trị và lý do; nút **Tải danh sách lỗi CSV** giúp sửa file rồi import lại. Bộ đọc Excel được phục vụ từ server nên không cần tải CDN.
