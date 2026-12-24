# Cấu trúc dự án AGV Fleet

```text
WEBSITE HTTT/
├─ src/
│  ├─ client/                  # Giao diện web
│  │  ├─ index.html
│  │  ├─ scripts/app.js
│  │  ├─ scripts/warehouse-map.js # SVG dựng từ dữ liệu D3
│  │  └─ styles/
│  └─ server/server.js         # API và xác thực
├─ data/
│  ├─ accounts/                # Account web và yêu cầu chờ duyệt
│  ├─ agv/                     # Dữ liệu AGV đã chuẩn hóa
│  ├─ warehouse/               # D3: map, graph điều hướng và lịch sử cấu hình
│  ├─ tasks/
│  │  ├─ imports/              # Task nhập từ CSV/Excel
│  │  └─ active/               # Task đang chờ hoặc đang chạy
│  └─ outputs/
│     ├─ daily-reports/        # Báo cáo hằng ngày
│     ├─ completed-tasks/      # Task đã hoàn thành
│     └─ incident-history/     # Lịch sử sự cố và cách xử lý
├─ uploads/
│  ├─ agv/                     # File AGV thô vừa tải lên
│  └─ tasks/                   # File task thô vừa tải lên
├─ models/
│  ├─ task-agv-matching/       # Mô hình ghép task với AGV
│  └─ incident-prioritization/ # Chèn task sự cố theo trọng số
├─ docs/                       # Tài liệu dự án
├─ package.json
└─ README.md
```

## Quy ước luồng dữ liệu

1. File người dùng tải lên được đặt tạm trong `uploads/agv` hoặc `uploads/tasks`.
2. Sau khi kiểm tra và chuẩn hóa, dữ liệu được chuyển vào nhóm tương ứng trong `data`.
3. Mô hình trong `models` chỉ đọc dữ liệu đã chuẩn hóa, không đọc trực tiếp file upload thô.
4. Kết quả vận hành được ghi vào `data/outputs` theo đúng loại: báo cáo, task hoàn thành hoặc sự cố.
5. Dữ liệu account tách riêng trong `data/accounts` và chỉ server được phép đọc/ghi.

## Phạm vi hiện tại

Website sử dụng `data/accounts/accounts.json` cho tài khoản, `data/agv/agvs.xlsx` cho process 2.1 và `data/warehouse/maps/warehouse-01.json` cho process 2.2. Giao diện, kiểm tra cấu hình và API ước lượng đường đi cùng đọc một nguồn D3; API telemetry có thể gọi `window.WarehouseMap.updateAgvTelemetry(...)` để cập nhật vị trí SVG ở bước giám sát. Các nhóm điều phối, telemetry liên tục, cảnh báo và báo cáo là phạm vi các bước sau.
