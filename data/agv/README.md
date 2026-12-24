# Dữ liệu AGV (D2)

`agvs.xlsx` là datastore cấu hình gốc của process 2.1. Sheet `AGVs` được server đọc/ghi; sheet `Field Dictionary` giải thích từng trường và process sử dụng về sau.

File này lưu thông số kỹ thuật, kích thước, tải trọng, đặc tính pin, định vị và vị trí khởi tạo. Dữ liệu realtime như SOC hiện tại, điện áp/dòng tức thời, tọa độ đang chạy, vận tốc và mã lỗi sẽ thuộc D5 ở process 4.0, không ghi đè lên cấu hình gốc D2.
