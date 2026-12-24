# Dữ liệu kho D3 (Process 2.2)

`maps/warehouse-01.json` là nguồn dữ liệu gốc dùng chung cho hiển thị SVG, kiểm tra cấu hình, tìm đường, giám sát và mô phỏng. `current-map.json` trỏ tới bản đồ đang vận hành; các bản cũ được lưu trong `history/` mỗi khi admin cập nhật map.

Hệ tọa độ là Cartesian cục bộ, đơn vị mét, gốc ở góc trái dưới. Map hiện tại có kích thước 155 × 76 m và grid 1 × 1 m. Dữ liệu gồm vùng chức năng, kệ, node, edge có chiều, bề rộng lối, giới hạn tốc độ, dock giao hàng, điểm dịch vụ, trạm sạc và vùng hạn chế.

Map v5 có node bốc/dỡ riêng cho toàn bộ 38 box ở kệ A–E (`A-01`…`E-08` theo số box thực tế) và sáu điểm giao `D1-01`…`D2-03`. Các node kệ nằm trên graph đường có chiều, nên cùng một kệ vẫn có khoảng cách tiếp cận khác nhau theo box. `DOCK-1` và `DOCK-2` là nhãn/khu giao; khi nhập nhiệm vụ bằng mã dock, điểm đích điều hướng là `D1-02` hoặc `D2-02`. Đường cụt gắn với nhãn dock vẫn chỉ là phần hiển thị, không tạo chiều quay ngược trái với sơ đồ.

API chính:

- `GET /api/warehouse/maps/current`: map hiện tại, kết quả kiểm tra schema/graph và liên kết D2.
- `GET /api/warehouse/maps`: danh sách phiên bản map.
- `POST /api/warehouse/maps/validate`: kiểm tra JSON trước khi lưu (admin).
- `PUT /api/warehouse/maps/:id`: cập nhật có lưu lịch sử (admin).
- `POST /api/warehouse/routes/estimate`: tìm đường theo chiều edge, kích thước AGV, tải trọng; trả quãng đường, thời gian và năng lượng dự kiến.

Không chỉnh tọa độ bằng CSS. Mọi thành phần trên màn hình phải được dựng từ JSON này qua `scripts/warehouse-map.js` để tọa độ hiển thị và tọa độ tính toán luôn giống nhau.
