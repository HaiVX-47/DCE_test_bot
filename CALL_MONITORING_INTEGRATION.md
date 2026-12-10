# Test Bot + Call Monitoring

## Kiến trúc hiện tại

- Test Bot và Call Monitoring chạy trong cùng process Node.js và cùng Express HTTP server tại cổng `2700`.
- `npm run dev` khởi động Test Bot; sau khi HTTP server đã sẵn sàng, Call Monitoring bắt đầu các tác vụ nền. Lỗi AMI, SSH tunnel, SMS Service hoặc snapshot được ghi nhận ở trạng thái/sự kiện, không làm đóng HTTP server chính.
- Giao diện Test Bot: `/`. Giao diện Call Monitoring: `/call-monitoring/`. API Call Monitoring: `/call-monitoring/api/*`. Không còn reverse proxy hoặc HTTP backend Call Monitoring riêng.
- Docker app publish `2700:2700`. Các container PBX prepare và AMI tunnel vẫn là helper không cung cấp dashboard HTTP riêng.
- `src/modules/call-monitoring/proxy.ts` và test proxy đã bị xóa. Express Router mới phục vụ trực tiếp API và `express.static` phục vụ dashboard cùng origin.

## Cấu hình độc lập

Call Monitoring chỉ đọc hai file trong thư mục của nó:

- `call-monitoring-service/.env`
- `call-monitoring-service/runtime/service.env`

Test Bot tiếp tục đọc `.env` tại thư mục gốc. Bộ đọc Call Monitoring dùng một object env riêng; chỉ ba cấu hình AMI được chuyển tường minh từ Docker Compose khi cần nối tới tunnel helper. Không gọi `process.chdir()` và không hợp nhất `process.env` của Test Bot vào cấu hình Call Monitoring.

Đường dẫn ledger và log được chuẩn hóa tuyệt đối. Docker bind-mount trực tiếp `call-monitoring-service/data` và `call-monitoring-service/logs` vào `/app/data` và `/app/logs`, giữ nguyên ledger/log của cấu hình standalone cũ; file env được bind-mount read-only. Trước khi chạy Compose cần có hai file env ở đúng đường dẫn, có quyền đọc cho UID `node` trong container, cùng các file SSH mà AMI tunnel cần. Không đưa chúng vào Git hoặc image.

## Quyền truy cập dashboard

`/call-monitoring/api/*` tiếp tục đi qua `accessGuard` của Test Bot. Dashboard cùng origin gửi `x-admin-passcode` từ `localStorage` key `dce_admin_passcode_v1`; nếu API trả 401, trang yêu cầu nhập lại. Endpoint cập nhật token vẫn giữ kiểm tra mật khẩu quản trị riêng, OA ID, Origin, giới hạn body, throttling và không ghi token vào log. Router được mount trước `express.json()` vì `tokenAdmin.update(req)` tự đọc request stream.

## Quyền sở hữu Zalo token

Test Bot không còn cơ chế cục bộ:

- Không gọi OAuth login/callback để nhận token.
- Không refresh Access Token, không chạy scheduler 30 phút/18 giờ.
- Không đọc token từ `.env`, RAM, file `.zalo_token.json` hoặc PostgreSQL.
- Không ghi token vào cache hoặc bảng `zalo_auth`.
- `/api/zalo/oauth/login`, `/api/zalo/oauth/callback`, `/api/zalo/update-token` và `/api/zalo/refresh-now` trả HTTP 410 `TOKEN_MANAGEMENT_MOVED`.
- `ZaloStatusModal` không còn form OAuth/token cục bộ; liên kết sang quản trị token Call Monitoring.

SMS Service / Portal được xác định là chủ sở hữu Access Token và Refresh Token; Call Monitoring vẫn gửi ZBS qua SMS Service và form cập nhật cặp token vẫn gọi endpoint `add_token` hiện có. Nhưng tìm kiếm source và tài liệu hiện có chỉ xác nhận API ghi token, không thấy API đọc Access Token.

Vì vậy adapter `src/modules/zalo/portal-token-provider.ts` bị vô hiệu hóa mặc định. Nó không tạo request khi `PORTAL_TOKEN_API_CONFIRMED` không phải `true`. Nếu API đọc token được Portal triển khai và hợp đồng được xác nhận, chỉ khi cấu hình rõ endpoint HTTPS trên `portal.dichung.vn`, client key, OA ID và cờ xác nhận thì adapter mới gọi. Không dùng `add_token` làm API đọc, không giả định token từ PostgreSQL hoặc `.env` làm dự phòng. Hiện tại gửi tin Zalo OA thường sẽ dừng với `PORTAL_TOKEN_PROVIDER_UNAVAILABLE`; webhook nhận, UI, mô phỏng và Call Monitoring vẫn hoạt động. Zalo Status tách trạng thái gateway SMS, provider Portal và kết quả kiểm tra token.

## Bảo toàn nghiệp vụ

Call Monitoring factory giữ các thành phần Send Ledger, Lead Ledger, Portal/Lead Service, ZBS, missed-call monitor, AMI, tunnel, snapshot và token-admin. Không đổi quy tắc tạo Lead, gửi ZBS, idempotency, uncertain HTTP 404, Test/Live hay Human Pause. `start()` và `stop()` được bảo vệ idempotent; factory không tạo HTTP server, signal handler hoặc gọi `process.exit()`.

Webhook Relay, #test, Express Basic, Form, Pricing, CRM và các luồng chat không được chuyển sang Call Monitoring.

## Kiểm chứng và hạn chế

- Smoke check cần xác nhận `GET /`, `GET /call-monitoring/`, `GET /call-monitoring/api/status` không bị treo; API quản trị vẫn cần passcode.
- Unit tests mock HTTP/Portal và không gửi tin Zalo/ZBS, không refresh token, không tạo Lead production.
- Khi thiếu API đọc token, live OA text send chưa thể hoạt động theo kiến trúc mới. Cần SMS Service/Portal cung cấp API read-only đã xác minh; không có mã nguồn production SMS Service trong workspace nên chưa thể triển khai phía Portal.
- Deployment cũ có thể đang chạy container Call Monitoring riêng hoặc AMI tunnel helper. Trước khi đổi VPS cần dừng đúng container HTTP Call Monitoring cũ để tránh chạy hai AMI Client; giữ tunnel helper nếu app nhúng vẫn cần dùng tunnel. Không thực hiện deploy/restart VPS trong thay đổi này.
