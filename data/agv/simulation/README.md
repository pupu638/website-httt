# Dataset theo dõi 5 AGV (mô phỏng)

Có hai kịch bản, sinh bằng `node tools/build_agv_tracking_dataset.js --scenario=start|demo`:

- `start` (thư mục này, mặc định): đầu ngày, 5 AGV rảnh tại dock sạc P1–P5, không có nhiệm vụ nào; nhiệm vụ do website giao nên thời lượng tự kéo dài theo các phân công. Xe dỡ hàng 5 giây rồi về ô đậu riêng tại trạm.
- `demo` (`data/agv/simulation-demo`, dùng khi đặt `AGV_SIM_DIR`): kịch bản 10 phút bên dưới.

Phần còn lại của tài liệu này mô tả kịch bản `demo` và lược đồ cột chung.

Kịch bản `SIM-WAREHOUSE-01-10MIN-2S` dài 10 phút, từ 09:00 đến 09:10 ngày 01/12/2026 theo giờ Việt Nam/Thái Lan (`Asia/Bangkok`). Mỗi AGV có một bản tin **mỗi 2 giây**, kể cả khi đứng yên: 301 mẫu/AGV, tổng 1505 dòng. Thời điểm trong file dùng ISO 8601 UTC; `elapsed_s` là giây tính từ đầu kịch bản.

| File | Nội dung |
| --- | --- |
| `manifest.json` | Thông tin kịch bản, danh sách cột (`telemetry_columns`), nguồn D2/D3, nhiệm vụ mô phỏng, khoảng mất kết nối (`link_loss`). |
| `telemetry.jsonl` | Một dòng JSON = một bản tin của một AGV (39 cột, xem bên dưới). |
| `route_steps.jsonl` | Một dòng cho mỗi cạnh của lộ trình đã lập; `step_order` là thứ tự, `reverse` cho biết đi ngược chiều from→to của cạnh D3. |
| `events.jsonl` | Mốc nhận nhiệm vụ, bốc/dỡ, sạc, lỗi, sửa chữa, tạm ngưng, mất/có lại liên lạc. |
| `dispatches.json` | Các phân công mới do website tạo (không sửa tay). |

## Các cột của `telemetry.jsonl`

| Nhóm | Cột |
| --- | --- |
| Bản tin | `run_id`, `msg_id`, `seq`, `timestamp` (AGV đo), `elapsed_s`, `received_at` (= `timestamp` + `latency_ms`), `latency_ms`, `link_status`, `source`, `agv_id`, `map_id`, `map_version` |
| Vị trí | `x_m`, `y_m` (mét, hệ D3), `heading_deg` (0 = đông, tăng theo chiều kim đồng hồ), `position_accuracy_m`, `current_node_id`, `current_edge_id`, `edge_progress` (0–1, theo chiều from→to của cạnh D3), `next_node_id` |
| Chuyển động | `speed_mps`, `distance_traveled_m` (odometer từ đầu phiên) |
| Pin | `battery_soc_pct`, `battery_energy_wh`, `battery_voltage_v`, `battery_current_a` (dương = xả, âm = sạc), `battery_temp_c` |
| Trạng thái, nhiệm vụ | `operating_state` (`idle`, `working`, `charging`, `fault`, `maintenance`, `paused`), `fault_code`, `task_id`, `task_phase` (`to_pickup`, `loading`, `to_dropoff`, `unloading`, `to_charger`), `load_state`, `payload_kg`, `estimated_free_in_s` |
| Lộ trình | `route_id`, `route_version`, `destination_node_id`, `route_remaining_m`, `route_eta_s` |

Quy ước:

- `current_node_id` chỉ có giá trị khi xe đứng đúng node; giữa đường dùng `current_edge_id` + `edge_progress`.
- `link_status = lost`: xe vẫn chạy (cột này là sự thật mô phỏng) nhưng **không gửi được bản tin**, server không nhận dòng đó. Kịch bản: AGV-01 mất liên lạc từ giây 92 đến 110. Server phát hiện qua tuổi dữ liệu (quá 6 giây = `stale`, quá 10 giây = `offline`), không đọc cột này.
- `estimated_free_in_s`: 0 nếu xe đang rảnh (`idle` và không giữ nhiệm vụ), `null` nếu chưa dự kiến được. Dùng cho ghép cặp với xe sắp rảnh.
- `battery_voltage_v`, `battery_current_a`, `battery_temp_c` là giá trị mô phỏng suy ra từ D2 (điện áp danh định, công suất theo Wh/m, công suất sạc, hiệu suất sạc); không phải số đo thật.
- `msg_id`, `received_at`, `distance_traveled_m`, `route_*`, `battery_*` (điện), `estimated_free_in_s` là cột suy ra bởi `src/server/telemetry-fields.js`; server tính lại toàn bộ khi có phân công mới nên luôn nhất quán.

## Kịch bản

- AGV-01 và AGV-02 bốc, vận chuyển, dỡ hàng rồi về trạm (về trạm mất hơn 2 phút vì đồ thị một chiều); AGV-01 mất liên lạc giữa chuyến giao.
- AGV-03 sạc tại P3 từ 64%, ngừng sạc ở 66% (giây 158) và rảnh.
- AGV-04 gặp lỗi giữa đường (giây 40), sửa chữa (60–140), tạm ngưng chờ vận hành, được cho chạy tiếp ở giây 240, giao hàng rồi về trạm.
- AGV-05 rảnh lúc đầu, nhận nhiệm vụ ở giây 20.

Mọi xe đều dừng ở trạng thái rảnh trước giây 600. Xe di chuyển dọc các cạnh hợp lệ của map D3, theo tốc độ giới hạn của cạnh và thông số D2; pin giảm theo Wh/m và công suất nghỉ, tăng theo công suất sạc. Đây là dữ liệu phát lại để phát triển giám sát và ghép cặp, chưa mô phỏng tránh va chạm giữa các AGV.

## Tạo lại và kiểm tra

`node tools/build_agv_tracking_dataset.js` tại thư mục gốc dự án. Công cụ tự kiểm tra: đủ mẫu, đủ cột, `msg_id` duy nhất, tọa độ khớp `edge_progress`, tốc độ không vượt D2, pin không tự tăng, mọi xe dừng trước khi hết kịch bản. Nếu D3 đổi phiên bản, cần tạo lại dataset trước khi phát lại.

Các phân công mới được lưu trong `dispatches.json`. Backend ghép tuyến mới vào dữ liệu phát lại, giữ 2 giây/mẫu và kéo dài thời lượng nếu xe cần thêm thời gian. Khi đặt lại đồng hồ mô phỏng, các phân công đã lưu được phát lại từ thời điểm giao tương ứng.

Kênh để đọc dữ liệu này trong thời gian thực (cho giao diện giám sát và thuật toán ghép cặp 3.0) được mô tả ở `docs/AGV_REALTIME_CHANNEL.md`.
