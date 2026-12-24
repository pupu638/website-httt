# Kênh dữ liệu AGV thời gian thực (D5)

Cầu nối giữa 4.0 (giám sát) và 3.0 (ghép task với AGV).

```text
bộ điều khiển AGV  ──bản tin 2 giây/lần──►  agv-realtime (hub D5)  ──►  giao diện giám sát (poll 2 giây)
(hiện là agv-feed.js                              │                  ──►  matching-service (3.0)
 đọc dataset mô phỏng)                            └─ lịch sử vị trí, lộ trình, sự kiện
```

Người dùng của dữ liệu **chỉ đọc hub**, không đọc dataset hay đồng hồ mô phỏng. Thay bộ giả lập bằng AGV thật chỉ cần gửi bản tin vào `POST /api/agv/telemetry`.

## Cho 3.0: lấy trạng thái AGV để ghép cặp

Trong server (không qua HTTP):

```js
const { hub } = require('./agv-realtime');
const states = hub.matchingStates();   // đưa thẳng vào matchingService.preview({ ..., states })
```

Qua HTTP: `GET /api/agv/realtime/matching`. Mỗi phần tử gồm các trường `matching-service` đã dùng (`agv_id`, `status`, `task_id`, `current_node_id`, `current_edge_id`, `edge_progress`, `battery_pct`) cộng:

| Trường | Ý nghĩa |
| --- | --- |
| `x_m`, `y_m`, `heading_deg` | Vị trí hiện tại (mét, hệ D3) |
| `next_node_id`, `destination_node_id`, `route_remaining_m` | Lộ trình đang đi |
| `task_phase`, `payload_kg` | Đang làm gì, đang chở bao nhiêu |
| `estimated_free_in_s` | Còn bao lâu nữa xe rảnh (0 = đang rảnh; `null` = chưa rõ). Dùng cho ghép với xe sắp rảnh |
| `connection` | `online`, `stale` (quá 6 giây không có bản tin) hoặc `offline` (quá 10 giây) |
| `data_age_s`, `observed_at` | Tuổi và thời điểm đo của bản tin |

**Quy tắc quan trọng:** xe có `connection` khác `online` luôn bị đổi thành `status: "unknown"`, nên thuật toán không bao giờ giao việc dựa trên dữ liệu cũ. Khi phiên mô phỏng tạm dừng, AGV còn kết nối được giữ ở trạng thái `online`; AGV đã mất liên lạc vẫn chuyển sang `stale`/`offline` theo tuổi bản tin. Chạy tiếp không tự khôi phục kết nối của xe đã mất liên lạc; chỉ bản tin mới làm việc đó.

`/api/tasks/matching/preview` và `/commit` đã đọc từ hub theo cách này.

## Các đường dẫn (cần đăng nhập, `Authorization: Bearer <token>`)

| Method | Đường dẫn | Nội dung |
| --- | --- | --- |
| GET | `/api/agv/realtime` | Ảnh chụp đầy đủ: `feed` (chế độ, giây mô phỏng), `agvs[]` (39 cột + `connection`), `routes[]` đang đi, `events[]` mới nhất, `alerts[]` đang xảy ra, `stats` |
| GET | `/api/alerts` | Cảnh báo chủ động đang xảy ra (`active`) và tối đa 100 cảnh báo gần đây (`recent`) |
| POST | `/api/alerts/:id/ack` | Đánh dấu đã xem; cảnh báo vẫn còn hiệu lực cho đến khi hết nguy cơ |
| GET | `/api/agv/realtime/matching` | Đầu vào cho 3.0 (bảng trên) |
| GET | `/api/agv/realtime/history/:agvId?limit=&since_seq=` | Lịch sử vị trí, odometer `distance_traveled_m`, `gaps`/`complete` (FR20: chỉ khẳng định quãng đường khi chuỗi mẫu liền mạch) |
| GET | `/api/agv/realtime/routes?agv_id=&limit=` | Lộ trình đã nhận, mới nhất trước (FR23) |
| GET | `/api/agv/realtime/columns` | Từ điển cột |
| POST | `/api/agv/telemetry` (chỉ admin) | Nhận bản tin từ bộ điều khiển: một đối tượng hoặc `{ "messages": [...] }` tối đa 200 |

Phiên mô phỏng vẫn điều khiển bằng `POST /api/simulation/control` (`start`, `pause`, `reset`).

## Cảnh báo chủ động cho 4.0

Server đánh giá mỗi khi có telemetry mới và trả cảnh báo trên màn hình Giám sát AGV, Tổng quan và ký hiệu xe trên bản đồ. Hình học dùng kích thước xe trong D2, tâm và hướng xe từ D5, hình chữ nhật kệ trong D3. Khoảng cách an toàn của xe cộng độ chính xác định vị; chỉ dùng xe còn `online` và dữ liệu của mẫu mô phỏng hiện tại.

| Loại | Khi phát cảnh báo |
| --- | --- |
| `rack_proximity` | Xe đang tiến gần kệ; dự báo khoảng hở trong 2 giây tới thấp hơn khoảng cách an toàn. Va chạm hiện tại hoặc dự báo trong 1 giây là mức `critical`. |
| `agv_proximity` | Hai xe đã sát hơn khoảng cách an toàn hoặc đang tiến lại gần và dự báo chạm ngưỡng trong 5 giây. Giao nhau hiện tại hoặc trong 2 giây là mức `critical`. |
| `stalled` | Xe `working` trong pha di chuyển, tốc độ không quá 0,05 m/s và không tiến ít nhất 0,2 m trong 30 giây mô phỏng. Pha bốc/dỡ, xe lỗi, xe mất kết nối và phiên tạm dừng không tính là dừng bất thường. |
| `battery_reserve` | Với xe đang làm nhiệm vụ, ước lượng lại năng lượng cho phần đường còn lại, giao hàng và về trạm theo mô hình dùng lúc ghép nhiệm vụ. Khi xe đã giao hàng và về trạm, tiếp tục tính dù `task_id` đã rỗng. Task dựng sẵn của dataset mô phỏng được suy ra từ telemetry cùng phiên. Cảnh báo khi pin dự kiến sau khi về trạm dưới 20%; chỉ hết khi lên ít nhất 22% để tránh nhấp nháy quanh ngưỡng. |
| `task_link_loss` | Xe có `task_id` và telemetry `stale` (quá 6 giây) hoặc `offline` (quá 10 giây). `offline` là mức `critical`; chỉ hết khi bản tin mới khôi phục trạng thái `online`. |
| `position_anomaly` | Tọa độ ngoài D3, sai phiên bản bản đồ, node/cạnh không hợp lệ, vị trí lệch khỏi cạnh đang báo hoặc bước nhảy vượt vận tốc tối đa cộng sai số. Vị trí mới chưa xác minh không được dùng cho dự báo va chạm; nếu xe mất liên lạc, cảnh báo này giữ nguyên đến khi nhận được mẫu vị trí hợp lệ mới. |

Cảnh báo trùng nguy cơ được gộp; khi hết nguy cơ hoặc mất dữ liệu mới, cảnh báo chuyển sang `cleared`. Dữ liệu cảnh báo lưu trong `data/history/alerts.json` (có thể đổi bằng `AGV_ALERTS_FILE`). `ack` chỉ ghi người đã xem. Cảnh báo là tín hiệu cần người vận hành kiểm tra, **không** tự tạo biên bản sự cố hoặc gửi lệnh dừng AGV. Dự báo là ngoại suy tuyến tính theo tốc độ và hướng hiện tại; bộ điều khiển an toàn trên xe vẫn phải xử lý tránh va chạm thực tế.

Cảnh báo `stalled` còn hiệu lực sau khi khởi động lại server nếu bản tin hiện tại xác nhận xe vẫn đứng tại cùng vị trí, cùng task và cùng tuyến. Nếu trình duyệt mất kết nối API, danh sách cảnh báo được ghi rõ là dữ liệu cuối chưa xác minh; nút đánh dấu đã xem tạm khóa cho đến khi cập nhật thành công.

Ước lượng pin cần task còn đủ điểm lấy/giao trong D3 và vị trí xe có node/cạnh hợp lệ. Nếu thiếu dữ liệu để tính, hệ thống không kết luận pin đủ; nó chỉ không phát cảnh báo pin từ một phép tính không xác định. Khi vị trí bất thường, bản đồ giữ vị trí hợp lệ cuối nếu có và hiển thị cảnh báo thay cho việc vẽ xe tại tọa độ mới.

Ở API lịch sử, `gaps` tính cả khoảng thiếu ngay sau `since_seq`. `complete` là `false` nếu có khoảng thiếu hoặc phạm vi yêu cầu bị cắt bởi `limit`/bộ đệm; `truncated` cho biết trường hợp bị cắt. `since_seq` phải là số nguyên từ `-1` trở lên.

## Quy tắc nhận bản tin (FR21, FR22)

Thứ tự so sánh là `(epoch, seq, data_revision)`:

- `seq` nhỏ hơn bản mới nhất: bỏ (`out_of_order`), không ghi đè trạng thái mới.
- Cùng `seq` và `data_revision` không lớn hơn: bỏ (`duplicate`).
- Cùng `seq` nhưng `data_revision` lớn hơn: nhận như bản hiệu chỉnh (xảy ra khi vừa giao nhiệm vụ làm đổi quỹ đạo).
- `epoch` lớn hơn: phiên mới (ví dụ đặt lại đồng hồ), hub xóa lịch sử cũ. `POST /api/agv/telemetry` tự dùng epoch hiện tại nếu không gửi.
- Thiếu hoặc sai `agv_id`, `seq`, `timestamp`, `x_m`, `y_m`, `battery_soc_pct` (0–100), `operating_state`: từ chối (`invalid`).
- Lộ trình gửi lại cùng `route_id` và sự kiện gửi lại cùng `event_id` không được lưu trùng.

Ví dụ bản tin tối thiểu:

```json
{ "agv_id": "AGV-01", "seq": 12, "timestamp": "2026-12-01T02:00:24.000Z", "x_m": 21.4, "y_m": 69.4,
  "battery_soc_pct": 81.2, "operating_state": "working", "task_id": "T-1", "current_edge_id": "E-004-02", "edge_progress": 0.4 }
```

## Giới hạn hiện tại

- Hub nằm trong bộ nhớ của tiến trình Node: khởi động lại server thì lịch sử vị trí mất (dataset gốc vẫn còn). Khi cần lưu lâu dài, ghi `ingest()` ra cơ sở dữ liệu.
- Giao diện lấy dữ liệu bằng poll 2 giây thay vì WebSocket/SSE (EventSource không gửi được header `Authorization`).
- `estimated_free_in_s` của dữ liệu mô phỏng được tính từ kịch bản đã biết; với AGV thật, bộ điều khiển phải tự ước lượng.
