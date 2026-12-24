# Quy trình mô phỏng 4 case

Đối chiếu từ mã nguồn `scenario-sandbox.js`, `sandbox-shelf.js`, `incident-lifecycle.js` và các test nghiệp vụ. Bốn case có thể chạy là Cơ bản, Va kệ, Hết pin, Rớt hàng. Va vào người hiện chỉ có dataset tải về.

## 1. Vận chuyển cơ bản

```mermaid
flowchart TD
 A([Chọn Vận chuyển cơ bản]) --> B{Nguồn nhiệm vụ?}
 B -->|File tự nhập| C[Import → tự lập kế hoạch toàn bộ việc]
 C --> D{Đủ tải, pin dự phòng, đường hợp lệ?}
 D -->|Không| W[Giữ nhiệm vụ chờ và nêu lý do]
 D -->|Có| E[Admin duyệt đúng phiên bản kế hoạch]
 B -->|Demo có sẵn| F[5 nhiệm vụ mẫu]
 E --> G[Chạy mô phỏng]
 F --> G
 G --> H[AGV đến điểm lấy → bốc hàng 10 giây]
 H --> I[Đi giao theo tuyến và nhường xe]
 I --> J[Dỡ hàng 5 giây → hoàn thành nhiệm vụ]
 J --> K{Còn việc được xếp?}
 K -->|Có| H
 K -->|Không| L[Về trạm]
 G -. Demo mặc định .-> M[Lỗi động cơ AGV-04: chờ xác nhận sửa]
 M --> I
 G -. Demo mặc định .-> N[Mất liên lạc AGV-01: cảnh báo; có tín hiệu thì cập nhật lại]
```

Danh sách tự nhập không chèn các lỗi định sẵn của demo cơ bản. Tính lại kế hoạch yêu cầu duyệt lại; đặt lại giữ danh sách đã nhập. Mô phỏng dùng phiên riêng theo tài khoản.

## 2. AGV va vào kệ

```mermaid
flowchart TD
 A([10 nhiệm vụ / 5 AGV]) --> B[AGV-02 nhận 120 kg tại D-03]
 B --> C[Va kệ D trên E-015 → dừng và khóa xe]
 C --> D[Chặn E-015; xe khác đi vòng hoặc chờ mở đường]
 D --> E[Nhân viên gửi biên bản và chọn tình trạng hàng]
 E --> F[Kéo xe về trạm khi tuyến an toàn; khoảng 60 giây nếu thông]
 C --> R[Chia lại việc đang giữ chỗ cho AGV-02]
 F --> G[Xe thực sự về trạm → tự mở đường]
 G --> H{Hàng còn nguyên?}
 H -->|Có| I[Đưa việc dở vào đầu hàng đợi → ghép xe khác]
 H -->|Hỏng| J[Tạm giữ riêng việc dở]
 J --> K[Ghi nhận có hàng thay]
 K --> I
 I --> L[AGV khác giao hàng → hoàn thành]
 E --> M[Xác nhận → kiểm tra → sửa → xác nhận sửa xong]
 M --> N[Admin đóng hồ sơ / mở khóa xe]
 N --> O[AGV-02 chỉ nhận việc khi đã về trạm]
 D -. Admin xác nhận an toàn .-> P[Có thể mở đường sớm; xe lỗi vẫn bị khóa]
```

Không mở khóa xe chỉ vì đường đã mở. Không phân lại hàng đang trên xe trước lúc xe thực sự về trạm. Xe vẫn kiểm tra va chạm trong lúc chờ và kéo.

## 3. AGV hết pin giữa chừng

```mermaid
flowchart TD
 A([10 nhiệm vụ mặc định hoặc tự nhập]) --> B[AGV-02 nhận hàng → pin giảm bất thường]
 B --> C[Cảnh báo pin → cạn pin giữa tuyến]
 C --> D[AGV dừng tại chỗ, giữ hàng và việc kế tiếp]
 D --> E[Chặn tạm đoạn xe dừng; xe khác đi vòng / chờ]
 E --> F[Nhân viên gửi biên bản]
 F --> G[Xác nhận hiện trường / vùng an toàn]
 G --> H[Cử nhân viên mang pin ra; khoảng 60 giây]
 H --> I[Ghi nhận lắp pin tại chỗ]
 I --> J{Admin chạy thử đạt?}
 J -->|Không| I
 J -->|Có| K[Mở đường, đóng hồ sơ và mở khóa AGV]
 K --> L[AGV-02 tiếp tục việc dở → việc kế tiếp → về trạm]
```

Chưa gửi biên bản: nhắc sau 60 giây mô phỏng, báo quản trị viên sau 180 giây. Chưa lắp pin hoặc chạy thử chưa đạt thì xe không tự đi. Không kéo xe về trạm trong case này.

## 4. AGV rớt hàng giữa đường

```mermaid
flowchart TD
 A([AGV-02 đang giao hàng]) --> B[Tải từ 120 kg về 0 trước điểm giao]
 B --> C[Đủ bằng chứng telemetry → cảnh báo, dừng xe, chặn E-015]
 C --> D[Nhân viên gửi biên bản → chọn cách xử lý]
 D --> E{Xử lý hàng?}
 E -->|Xếp lại| F[Khoảng 3 giây sau: xếp đủ tải lại lên AGV]
 F --> G[Mở đường → AGV tiếp tục đúng nhiệm vụ]
 G --> H[Giao / dỡ hàng → hoàn thành]
 E -->|Forklift| I[Kéo AGV về trạm sửa; khoảng 60 giây]
 I --> J[30 giây xe nâng đến → bốc 10 giây → về dock 30 giây]
 J --> K[Hàng đến dock → mở đường]
 K --> L{Hàng nguyên vẹn?}
 L -->|Có| M[Hoàn thành nhiệm vụ]
 L -->|Hỏng| N[Không tính hoàn thành; giữ trạng thái cần xử lý]
 I --> O[Kiểm tra / sửa cơ cấu giữ hàng]
 O --> P[Admin mở khóa AGV sau xử lý]
```

Phiên và các AGV khác tiếp tục chạy trong khi xử lý. Nhánh xếp lại được mô hình hóa với mốc khoảng 3 giây, không phải đo thời gian thao tác thực tế. Mốc thời gian có thể làm tròn theo mẫu telemetry 2 giây.
