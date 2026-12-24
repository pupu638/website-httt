# Dữ liệu task

- `imports`: dữ liệu task sau khi đọc từ CSV/Excel và kiểm tra cấu trúc.
- `active`: task đang chờ phân công, đang chạy hoặc đang xử lý.

## Quy ước dữ liệu nhiệm vụ đã thống nhất (25/11/2026)

- `start_point` và `destination` là **hai cột riêng**. Mỗi điểm là mã vị trí nghiệp vụ (ví dụ `A-01`, `D1-01`), không phải chuỗi tọa độ tự do.
- Ngay cạnh `start_point` trong bảng/file dữ liệu cần có `start_node_id`, `start_x_m`, `start_y_m`; tương tự điểm đến cần `destination_node_id`, `destination_x_m`, `destination_y_m`. Node và tọa độ được **tra từ phiên bản bản đồ D3** qua mã vị trí; không cho người nhập tự gõ tọa độ lệch với map. Lưu `map_id`/`map_version` để truy vết. Nếu vị trí không ánh xạ được tới node hợp lệ thì báo lỗi khi import.
- Mỗi box của kệ A–E có service point và node tiếp cận riêng trên lối đi; ví dụ `KỆ A / box 1` → `A-01` → node `A-01` → `(14.734, 69.445)` mét. Sáu điểm `D1-01`…`D2-03` cũng có service point riêng. `DOCK-1`/`DOCK-2` ánh xạ tới điểm bàn giao giữa mỗi nhóm (`D1-02`/`D2-02`); đường cụt hiển thị nối vào nhãn dock không được dùng làm đường chạy ngược.
- `deadline_at` phải gồm **ngày, giờ và múi giờ** (ví dụ `2026-11-25T14:00:00+07:00`), không chỉ giờ trong ngày. Nên có `requested_at`, `business_impact`/`incident_severity`, `cargo_type`, `weight_kg`, `status`, `blocked_reason`, `ready_at` nếu nhiệm vụ bị hoãn. Thời gian bốc/dỡ có thể để một giá trị cấu hình cố định áp dụng cho mọi mặt hàng.
- Ở bước xét **mức ưu tiên của nhiệm vụ**, chỉ dùng dữ liệu nhiệm vụ: hạn hoàn thành, thời gian còn lại đến hạn, thời gian đã chờ, mức ảnh hưởng và trạng thái sự cố. Chưa đưa thời gian di chuyển hay `estimated_finish` vào bảng nhập hoặc công thức ưu tiên: các giá trị này cần quãng đường D3, khối lượng, pin và trạng thái AGV để ước lượng đáng tin cậy ở bước điều phối sau. Không tự tạo giờ hoàn thành giả khi thiếu dữ liệu.
- `priority_level` (`khẩn cấp`/`cao`/`bình thường`) là kết quả hệ thống tính, không trộn với `status`. Nhiệm vụ đang `blocked` không được đưa vào danh sách có thể điều xe. Khi `ready_at`/sự cố được xác nhận đã kết thúc, giữ nguyên `task_id`, lịch sử, `deadline_at` và tiến độ; cập nhật vị trí hiện tại rồi tính lại ưu tiên từ thời điểm đó. Chỉ người có quyền mới sửa hạn gốc và phải ghi lịch sử thay đổi.

## Import hiện tại

File CSV/XLSX/XLS cần `task_id`, `start_point`, `destination`, `deadline_at`, `weight_kg` (>0). Hàng đầu tiên là tên cột, dữ liệu nằm ở sheet đầu tiên. `deadline_at` nhận ISO 8601 có múi giờ (`2026-11-25T14:00:00+07:00`) hoặc `DD/MM/YYYY HH:mm` theo giờ Bangkok. Có thể thêm `requested_at` (mặc định thời điểm nhập), `business_impact` (`normal`, `high`, `critical`; mặc định `normal`), `hold_status` (`blocked`/`paused`/`true`), `blocked_reason`, `cargo_type`. Thời gian bốc hàng cố định **10 giây**, dỡ hàng cố định **5 giây**; hệ thống ghi `loading_seconds=10`, `unloading_seconds=5` và tổng `handling_minutes=0.25`. Các cột node và tọa độ nếu có trong file sẽ được đối chiếu D3; nếu bỏ trống, hệ thống tự điền theo mã điểm.

`POST /api/tasks/import` kiểm tra toàn bộ file rồi thêm/cập nhật theo `task_id`. Nhiệm vụ đã phân công hoặc đang chạy được giữ nguyên; các nhiệm vụ không có trong file cũng được giữ. `POST /api/tasks` tạo một nhiệm vụ và `PUT /api/tasks/:id` sửa nhiệm vụ chưa phân công. `GET /api/tasks` tính lại ưu tiên và tiến độ mô phỏng; màn hình Nhiệm vụ đang mở làm mới mỗi 2 giây. File sai không ghi một phần.

Quy tắc hiện tại: nhiệm vụ `hold_status` bị hoãn và chưa có AGV → `Bị hoãn - chưa được nhận`; còn lại quá hạn hoặc `business_impact=critical` → `Khẩn cấp`; còn ≤30 phút đến hạn, `business_impact=high` hoặc đã chờ ≥60 phút → `Cao`; còn lại → `Bình thường`. Trạng thái bị hoãn là cờ đầu vào để phân loại, **không** ghi vào cột trạng thái vận hành khi mới nhập. Bốn cột `status`, `progress_percent`, `assigned_agv`, `distance_m` rỗng cho đến khi xác nhận phân công.

## Ghép AGV với nhiệm vụ

`GET /api/tasks/matching/context` trả AGV D2, node D3 và ảnh chụp trạng thái mô phỏng từ backend. Mặc định `POST /api/tasks/matching/preview` đọc đúng thời điểm phát lại, vị trí node hoặc phần cạnh còn lại theo chiều đường, pin, trạng thái xe và nhiệm vụ đang giữ. Chế độ `source=manual` chỉ để thử giả định. `POST /api/tasks/matching/commit` xác nhận các cặp từ preview server, tính lại điều kiện, khóa dữ liệu khi ghi và từ chối cặp đã cũ để hai phiên không giao trùng xe. `GET /api/simulation/state` và `POST /api/simulation/control` dùng chung đồng hồ phát lại trong cùng tiến trình server.

Chỉ xét nhiệm vụ chưa gán AGV, không bị hoãn và chưa chạy. AGV đã gắn với nhiệm vụ chưa kết thúc được khóa, kể cả nếu dữ liệu nhập tay đánh dấu xe rảnh. Duyệt nhiệm vụ theo `Khẩn cấp → Cao → Bình thường`, trong từng mức theo deadline và thời điểm yêu cầu. Loại cặp vượt tải, không có đường một chiều hợp lệ theo D3, thiếu khối lượng, hoặc pin không đủ để đi từ xe tới điểm lấy hàng, giao hàng, về trạm sạc và còn 20% dung lượng danh định dự phòng. Thời gian bốc/dỡ nếu có được tính vào điện năng chờ. Dùng thư viện `munkres` để tối thiểu hóa **tổng quãng đường AGV chạy rỗng tới điểm lấy hàng** giữa các cặp còn hợp lệ. Nhiệm vụ chưa ghép được hiện trong phần chờ kèm lý do.

Kết quả dựa trên telemetry **giả lập** của 5 AGV, không phải tín hiệu xe thật. Sau khi xác nhận, `assigned_agv` và quãng đường được lưu; nhiệm vụ mới tạo thêm tuyến đến điểm lấy, dừng 10 giây để bốc, tuyến giao, dừng 5 giây để dỡ và tuyến một chiều về ô đậu riêng của AGV. Nhiệm vụ hoàn thành sau khi dỡ; xe vẫn bận khi đang về trạm và chỉ rảnh ở ô P của mình. Mẫu telemetry, pin, sự kiện và tiến độ tiếp tục được tạo mỗi 2 giây. Không mô phỏng tránh va chạm giữa các AGV.
