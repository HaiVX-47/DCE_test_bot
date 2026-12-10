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

`/call-monitoring/api/*` không còn dùng mật khẩu trong ứng dụng. Endpoint cập nhật token giữ kiểm tra cùng Origin, OA ID, Client Key SMS Service, định dạng, xác nhận ghi đè production, giới hạn body và không ghi token vào log. Router được mount trước `express.json()` vì `tokenAdmin.update(req)` tự đọc request stream. Chỉ triển khai khi dashboard/API được giới hạn ở mạng nội bộ, VPN, SSH tunnel hoặc reverse proxy riêng tư.

## Quyền sở hữu Zalo token

Test Bot không còn cơ chế cục bộ:

- Không gọi OAuth login/callback để nhận token.
- Call Monitoring vẫn gửi ZBS qua SMS Service, không dùng token cache của Test Bot.
- Test Bot lưu cặp token đã xác nhận trong RAM, recovery cache và PostgreSQL `zalo_auth.default`.
- Test Bot đồng bộ các thay đổi token sang Portal qua API `add_token` của SMS Service.
- `/api/zalo/oauth/login`, `/api/zalo/oauth/callback`, `/api/zalo/update-token` và `/api/zalo/refresh-now` trả HTTP 410 `TOKEN_MANAGEMENT_MOVED`.
- `ZaloStatusModal` không còn form OAuth/token cục bộ; liên kết sang quản trị token Call Monitoring.

Test Bot đọc Access Token từ RAM sau khi khởi động; cache và PostgreSQL chỉ phục hồi cặp token đã lưu. Không gọi API đọc token của Portal. Một update dùng cùng hàm đồng bộ để ghi recovery cache, PostgreSQL và Portal, đồng thời hiển thị riêng trạng thái từng nơi. Nếu bước lưu nào chưa xác nhận, trạng thái giữ `PENDING_SYNC` hoặc `UNKNOWN` và scheduler không được chạy.

Refresh ownership chưa được xác nhận: `refreshOwnershipConfirmed` mặc định `false`, vì patch tùy chọn trong repo cho thấy SMS Service từng có scheduler/provider refresh. Không thể kiểm tra mã Portal/SMS Service production hoặc các deployment Shipbot khác từ workspace này. Vì vậy scheduler Test Bot đang khóa. Cơ chế retry sau lỗi gửi cũng chưa bật vì chưa xác minh được mã Zalo lỗi `-216` trong tài liệu chính thức hiện truy cập được. Endpoint cũ `/api/zalo/refresh-now` tiếp tục HTTP 410; thay đổi mở lại endpoint quản trị đã bị auto-review chặn do giới hạn mạng chưa xác minh.

## Bảo toàn nghiệp vụ

Call Monitoring factory giữ các thành phần Send Ledger, Lead Ledger, Portal/Lead Service, ZBS, missed-call monitor, AMI, tunnel, snapshot và token-admin. Không đổi quy tắc tạo Lead, gửi ZBS, idempotency, uncertain HTTP 404, Test/Live hay Human Pause. `start()` và `stop()` được bảo vệ idempotent; factory không tạo HTTP server, signal handler hoặc gọi `process.exit()`.

Webhook Relay, #test, Express Basic, Form, Pricing, CRM và các luồng chat không được chuyển sang Call Monitoring.

## Kiểm chứng và hạn chế

- Smoke check cần xác nhận `GET /`, `GET /call-monitoring/`, `GET /call-monitoring/api/status` không bị treo; API quản trị chỉ được kiểm tra qua mạng riêng/VPN/SSH tunnel; không xác nhận bằng mật khẩu ứng dụng.
- Unit tests mock HTTP/Portal và không gửi tin Zalo/ZBS, không refresh token, không tạo Lead production.
- Khi thiếu API đọc token, live OA text send chưa thể hoạt động theo kiến trúc mới. Cần SMS Service/Portal cung cấp API read-only đã xác minh; không có mã nguồn production SMS Service trong workspace nên chưa thể triển khai phía Portal.
- Deployment cũ có thể đang chạy container Call Monitoring riêng hoặc AMI tunnel helper. Trước khi đổi VPS cần dừng đúng container HTTP Call Monitoring cũ để tránh chạy hai AMI Client; giữ tunnel helper nếu app nhúng vẫn cần dùng tunnel. Không thực hiện deploy/restart VPS trong thay đổi này.
