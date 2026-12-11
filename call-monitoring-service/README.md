# Call Monitoring → SMS Service (2 ENV, one-command deploy)

## Kết quả

Giữ nguyên Asterisk AMI, tạo Express Lead, chống Lead trùng 24h, chỉ gửi ZBS khi cuộc gọi **MISSED**. Đã chuyển việc gửi ZBS sang `POST https://portal.dichung.vn/api/sms/v1/messages`, dùng template **209639**. SMS Service đọc token trong MongoDB production, gọi Zalo và lưu SMS History. Call Monitoring không đọc, không lưu, không refresh token Zalo, không kết nối PostgreSQL/DBeaver ở chế độ `sms_service`.

Giao diện có form cập nhật OA ID, Access Token và Refresh Token thông qua `POST https://portal.dichung.vn/api/sms/v1/zalo/add_token`. Form có xác nhận ghi đè; backend không lưu giá trị token. Phản hồi 200 `{}` từ `add_token` chỉ chứng minh thao tác lưu được chấp nhận, **không xác minh token hợp lệ với Zalo**.

## Hai file cấu hình duy nhất

1. `.env` — **thông số vận hành**, không chứa mật khẩu: `PBX_RESTART_ON_UP=false` (mặc định an toàn), `PBX_ALLOW_ACTIVE_CHANNELS=false`, PBX SSH host/port, HTTP port, bật/tắt AutoLead và ZBS, URL SMS Service và `TOKEN_ADMIN_ENABLED`. ZBS Status tự kiểm tra SMS Service mỗi 10 phút.
2. `runtime/service.env` — **bí mật + cấu hình tin ZBS**: `AMI_SECRET`, `PORTAL_COOKIE_TOKEN`, `SMS_SERVICE_CLIENT_KEY`, `SMS_SERVICE_ADMIN_CLIENT_KEY`, `SMS_SERVICE_ZALO_OA`, `ZBS_TEMPLATE_ID=209639`, `ZBS_TEMPLATE_DATA_JSON`.

Tham khảo `.env.example` và `runtime/service.env.example`. Khóa SSH nằm riêng tại `secrets/ssh/id_asterisk` (không phải file env). Hai file env thực tế và khóa SSH đều được gitignore. Mẫu trong ZIP có **placeholder**, không chứa khóa production hay token thật. KHÔNG push file thật lên Git.

**Khi nâng cấp VPS có sẵn:** sao lưu `.env`, `runtime/service.env`, `runtime/pbx.env` (nếu có), `secrets/ssh` và `data/` trước. Chuyển biến mật khẩu từ file cũ sang `runtime/service.env`; chuyển `PBX_SSH_*`, `PBX_RESTART_ON_UP`, `PBX_ALLOW_ACTIVE_CHANNELS` sang `.env`. Không ghi đè các ledger hiện tại (`data/lead-ledger.jsonl`, `data/send-ledger.jsonl`) nếu muốn giữ chống trùng.

## Triển khai

Cần Docker Engine + Compose plugin và `openssh-client` trên VPS. Điền giá trị thật (không để `CHANGE_ME`) trong `runtime/service.env`. Trong `.env`, sau khi kiểm thử có thể bật `AUTO_LEAD_ENABLED=true` và `ZBS_SEND_ENABLED=true`; cấu hình mặc định là `false` để không gửi thật khi cài đặt lần đầu. Chạy đúng **một lệnh**:

```bash
bash deploy.sh
```

Lệnh này kiểm tra cấu hình, tạo/enroll SSH key nếu chưa có (có thể hỏi fingerprint và mật khẩu PBX ở lần đầu), dựng Docker image, chạy PBX prepare + AMI tunnel + Call Monitoring và kiểm tra AMI health. **Không tự restart Asterisk** trừ khi `.env` có `PBX_RESTART_ON_UP=true` (có guard kiểm tra active channels). Không tự triển khai/chỉnh sửa SMS Service production.

```bash
bash deploy.sh status
bash deploy.sh logs
bash deploy.sh restart-app  # không restart Asterisk
bash deploy.sh stop
npm test                   # chạy unit tests local, không gửi ZBS thật
```

Dashboard được bind `127.0.0.1:3001` trên VPS. Để truy cập từ máy cá nhân, sử dụng SSH port forwarding hợp lệ và mở `http://127.0.0.1:3001` trên máy cá nhân; không mở cổng quản trị ra Internet.

## Quản trị token qua giao diện

`TOKEN_ADMIN_ENABLED=true` trong `.env` và cấu hình `SMS_SERVICE_ADMIN_CLIENT_KEY` trong `runtime/service.env`. Mở dashboard → **Quản trị Zalo OA** → điền OA ID đã cấu hình, Access Token mới, Refresh Token mới → đánh dấu xác nhận → **Cập nhật**. Giới hạn dashboard ở mạng nội bộ/VPN/SSH tunnel; không công khai endpoint cập nhật token.

API nội bộ: `POST /api/admin/zalo/token`. Chỉ sử dụng trong mạng nội bộ/loopback; kiểm tra Origin, xác nhận, đúng OA và giới hạn body, sau đó chuyển tiếp tới SMS Service qua HTTPS. Không ghi token vào file; sau mỗi lần gửi form, client xóa các ô bí mật.

## Quan trọng: refresh mỗi 4 giờ KHÔNG được triển khai bên trong Call Monitoring

**Không có API đọc Refresh Token production** và `add_token` chỉ ghi token. Do đó Call Monitoring không thể tự lấy token mới từ MongoDB để refresh an toàn. Cố tình refresh từ một bản sao cũ sẽ gây xung đột rotating refresh token. Phần kiểm tra kết nối SMS Service **mỗi 10 phút** chỉ xác nhận đường dẫn `/messages` + client key bằng request thiếu template (không gửi tin); **không kiểm tra tuổi token và không thực hiện OAuth refresh**. Trạng thái `ONLINE` chỉ được đưa ra khi có lần gửi ZBS thực tế thành công còn mới và lần kiểm tra kết nối gần đây; chỉ HTTP 200 từ SMS Service không đủ.

SMS Service có cơ chế refresh khi Zalo trả lỗi `-124` và scheduler refresh theo lịch. Trong source được cung cấp, scheduler là `0 0 * * *` với `env: 'prod dev'`, trong khi phản hồi production có `env: 'pro'`; cần kiểm tra thực tế. File `patches/SMS_Service_4H_Refresh_OPTIONAL.patch` cũng được cung cấp riêng: kiểm tra mỗi 4h trên SMS Service, chỉ refresh khi token đã >=20h, bổ sung `pro` và bỏ log token. **Patch này chỉ là bản đề xuất cho người quản trị SMS Service, chưa chạy trên production.** Cần kiểm tra số instance và chống race trước khi triển khai. Không chạy patch đó từ `bash deploy.sh`.

## Các giới hạn được biết

- Nếu SMS Service dùng token hợp lệ, response trả `status: sent`, `provider.result.error: 0`, `msg_id` và SMS History `_id`.
- Nếu SMS Service timeout/404, kết quả **không rõ**, Call Monitoring không tự gửi lại vì nguy cơ tin trùng/phí gửi trùng.
- Khi `AUTO_LEAD_ENABLED=true` và `ZBS_SEND_ENABLED=true`, template `code` phải là `{{lead_code}}`, không dùng mã test cố định.
- Chưa thực hiện deploy production hoặc kiểm thử end-to-end trên VPS với code mới; đơn vị kiểm thử Node chạy độc lập và không gọi Zalo thật.
- Nếu có nhiều SMS Service instance cùng refresh OA, cần khóa phân tán hoặc một scheduler duy nhất. Bản patch tùy chọn không tự giải quyết được race nhiều instance.
