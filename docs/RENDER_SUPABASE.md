# Render + Supabase

Repository: https://github.com/pupu638/AGVs-information-system

Supabase project: `blzrdhpuhwapvjkyoblw` (AGVs IS, Singapore).

## Trạng thái và phạm vi

Backend hỗ trợ lưu dữ liệu bền vững bằng Supabase PostgreSQL. Code giao diện và
các luật nghiệp vụ được giữ nguyên. Chạy local bằng `npm start` khi không cấu hình
Supabase vẫn dùng các file hiện tại trên máy.

`npm start` chạy launcher để tải dữ liệu Supabase trước khi nhận HTTP request.
Không dùng `node src/server/server.js` để chạy production.

Supabase có ba bảng backend-only:

- `agv_documents`: trạng thái JSON (tài khoản, nhiệm vụ, bản đồ, phân công, sự cố,
  cảnh báo), cấu hình Excel của AGV và ảnh đính kèm nhỏ ở dạng base64.
- `agv_events`: từng bản ghi lịch sử hoạt động/mô phỏng, chỉ thêm khi lưu nghiệp vụ.
- `agv_runtime`: trạng thái khởi tạo và token ngăn bản deploy cũ ghi đè dữ liệu mới.

Cấu trúc JSON hiện có được giữ lại trong PostgreSQL để tránh thay đổi đồng loạt
thuật toán và màn hình. Đây chưa phải mô hình quan hệ đầy đủ theo từng thực thể.
Ảnh hiện dùng dung lượng database (gói Free 500 MB), chưa dùng Supabase Storage.

Ứng dụng chỉ hỗ trợ **một instance backend đang ghi dữ liệu**. Không tăng replicas.
Khi có instance mới, instance cũ mất quyền ghi; không chạy hai bản deployment khác
nhau dùng cùng project để thử nghiệm. Session đăng nhập và trạng thái chạy tức thời
vẫn ở RAM: cần đăng nhập lại sau restart; không hứa mô phỏng tiếp tục đúng giây cũ.

## Bảo đảm khi lưu

- File cục bộ ở cloud chỉ là cache tạm, khôi phục từ Supabase mỗi lần khởi động.
- Một batch lưu các thay đổi và lịch sử liên quan trong cùng transaction.
- API JSON chờ xác nhận lưu trước khi trả kết quả. Lỗi lưu trả HTTP 503; không báo
  thành công khi database chưa xác nhận. Nếu mất phản hồi sau khi commit, kết quả
  của thao tác có thể chưa rõ với người dùng; tải lại để kiểm tra trước khi làm lại.
- Batch được thử lại với cùng mã, không nhân đôi nhật ký khi mất phản hồi.
- Mỗi lần khởi tạo cloud mới chỉ lấy map và cấu hình AGV mẫu từ repository;
  không tự upload tài khoản cá nhân, lịch sử hay nhiệm vụ đang có trên máy.
- Không tự động chuyển dữ liệu local cũ lên cloud. Muốn chuyển cần quy trình riêng.

## Tạo dịch vụ Render

1. Đăng nhập Render và kết nối GitHub với repository riêng tư trên.
2. Chọn **New > Blueprint**, chọn repository và nhánh `main`.
3. Render đọc `render.yaml`: một Web Service **Free**, vùng **Singapore**,
   build `npm ci`, start `npm start`, health check `/healthz`.
4. Nhập ba biến được hỏi:
   - `SUPABASE_SECRET_KEY`: secret API key `sb_secret_...` của project AGVs IS.
   - `AGV_BOOTSTRAP_ADMIN_USERNAME`: tên đăng nhập admin đầu tiên, ví dụ `admin`.
   - `AGV_BOOTSTRAP_ADMIN_PASSWORD`: mật khẩu riêng, ít nhất 12 ký tự.
5. Kiểm tra plan Free, rồi deploy. Không thêm Render Postgres hoặc persistent disk.

Lấy key tại Supabase **Settings > API Keys > Secret keys**. Chỉ dán vào phần
Environment của Render; không gửi chat, không chụp ảnh key, không ghi vào Git.
Không dùng publishable/anon key cho backend này. Không cần mật khẩu database.

Khi khởi tạo thành công, account đã lưu trên Supabase; đổi giá trị bootstrap sau
đó không đổi mật khẩu account cũ. Muốn đổi mật khẩu dùng chức năng trong website.

Nếu chọn tạo **Web Service** thủ công thay vì Blueprint, dùng cùng giá trị trong
`render.yaml` và điền đủ Environment trước lần khởi động đầu tiên.

## Kiểm tra sau deployment

1. Mở link `https://<tên-dịch-vụ>.onrender.com` và `/healthz`.
2. Đăng nhập bằng admin vừa cấu hình; tạo và duyệt một tài khoản thử.
3. Import nhiệm vụ mẫu, sửa cấu hình thử, chạy mô phỏng và kiểm tra lịch sử.
4. Restart dịch vụ trên Render. Đăng nhập lại, kiểm tra account, nhiệm vụ, bản đồ,
   phân công, sự cố, ảnh và nhật ký còn đầy đủ.

Render Free vẫn có chế độ ngủ. Supabase Free có giới hạn database và có thể pause
khi không hoạt động lâu; lưu trữ bền vững không đồng nghĩa luôn sẵn sàng 24/7.

## Email quên mật khẩu (tùy chọn)

Sau khi biết URL Render, cấu hình `AGV_PUBLIC_URL`, `AGV_RESEND_API_KEY` và
`AGV_MAIL_FROM` để gửi email. Chức năng cần địa chỉ gửi được Resend xác minh.
Thiếu cấu hình thì gửi email chưa hoạt động; không ảnh hưởng các màn hình khác.

## Schema và kiểm thử

Schema được áp dụng bằng Supabase hosted migration `agv_backend_persistence`.
Bản SQL tham khảo có thể tái tạo một project trống ở `supabase/schema.sql`.
Không chạy lại nguyên file trên project đã có bảng; thay đổi sau này dùng migration.

Kiểm thử: `npm test`. File `test/cloud-persistence.test.js` dùng API giả lập để
kiểm tra restart, quyền key backend, retry và lỗi lưu; SQL transaction cũng được
kiểm tra trên Supabase với dữ liệu thử rồi rollback. Chưa thay thế smoke test trên
Render với secret thật; bước đó cần làm khi bạn cấu hình Environment.
