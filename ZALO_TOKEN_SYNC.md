# Test Bot và Call Monitoring: đồng bộ token Zalo

## Kiến trúc sau thay đổi

- Test Bot giữ cặp Access/Refresh Token trong RAM, cache cục bộ bền vững và PostgreSQL `zalo_auth.default`. Cache chứa cùng một cặp token và timestamp, được ghi nguyên tử với quyền `0600` trong volume riêng `test_bot_token_data`.
- Một thao tác dán token qua form hiện có của Call Monitoring được kiểm tra rồi chuyển qua `updateSharedTokens()`. Hàm này tuần tự hóa thay đổi, lưu Test Bot trước, rồi gọi writer Portal hiện có qua SMS Service. Không có API giả định để đọc token từ Portal.
- Call Monitoring vẫn dùng `ZBS_TOKEN_MODE=sms_service`; gửi ZBS tiếp tục đi qua SMS Service. Việc gửi OA của Test Bot đọc token từ RAM đã phục hồi. Hai tuyến gửi tin vẫn độc lập.
- Nếu PostgreSQL hoặc Portal không xác nhận, cache mới được giữ để recovery và status báo `PENDING_SYNC` hoặc `UNKNOWN`; không refresh lại mù quáng và không báo đồng bộ hoàn tất. Khi khởi động, DB và cache chỉ khôi phục các cặp hoàn chỉnh; cache mới hơn được ưu tiên. Một refresh đang dở được phục hồi thành `UNKNOWN`.
- Bản form Test Bot cũ được lưu trong `backups/zalo-token-legacy/`; backup không được import vào runtime. Modal Test Bot hiện có nút Dán Token dẫn thẳng đến `/call-monitoring/#tokens`.

## Refresh và blocker quyền sở hữu

Test Bot có một scheduler kiểm tra mỗi 30 phút, ngưỡng 18 giờ, nhưng chỉ chạy khi `allowRefresh` đúng và trạng thái cặp token đã `SYNCED`. `refreshOwnershipConfirmed` hiện mặc định `false`, vì patch tùy chọn trong repository cho thấy SMS Service từng có thể refresh token. Mã nguồn Portal/SMS Service production và các deployment Shipbot khác không có trong workspace nên chưa thể xác nhận Test Bot là tiến trình refresh duy nhất. Không tự bật scheduler hoặc chỉnh SMS Service production.

API `/api/zalo/refresh-now` hiện trả HTTP 410 cùng các API token cũ. Việc mở lại API refresh không được thực hiện: auto-review từ chối thao tác này do ranh giới mạng chưa xác minh; API quản trị không được đưa ra Internet. Cần xác nhận quyền sở hữu refresh và giới hạn tầng mạng trước khi bật refresh hoặc mở endpoint quản trị.

Cơ chế retry sau lỗi gửi cũng chưa được bật: chưa xác minh được ý nghĩa của mã Zalo `-216` từ nguồn chính thức truy cập được; retry khi chưa rõ kết quả có thể gây gửi trùng.

## File khôi phục và thay đổi

- Bản nguồn cũ: `backups/zalo-token-legacy/` gồm snapshot `ZaloStatusModal.tsx`, `token-manager.ts`, `state.ts`, `routes.ts`, `portal-token-provider.ts`. ZIP tham chiếu `test_bot(20261210-070714).zip` không có trong workspace; snapshot được lấy từ Git history hiện có và giới hạn này được ghi nhận. Không backup `.env`, token thật, dump PostgreSQL hoặc dữ liệu khách.
- Token manager/state/shared updater, lock, bootstrap DB recovery, route status, Portal writer injection, Call Monitoring token admin, sender/provider, Docker volume và UI/docs đã được cập nhật. Các thay đổi Admin Password đang có từ trước được giữ nguyên; không khôi phục xác thực mật khẩu.
- `.env` của Test Bot và các file `.env` riêng của Call Monitoring vẫn tách biệt. Không thêm hoặc di chuyển thông tin xác thực. `PORTAL_TOKEN_*` của API đọc token chưa xác minh đã được gỡ.

## Kiểm thử

- `npm run lint`: PASS.
- `npm run build`: PASS; Vite báo cảnh báo bundle chính lớn hơn 500 kB.
- `tests/shared-token-manager.test.ts` và `tests/zalo-token-manager.test.ts`: PASS (8 assertions).
- Call Monitoring: 80/80 test PASS.
- Root suite: 244/245 test PASS. Một lỗi nghiệp vụ ngoài phạm vi token đồng bộ: `tests/orchestrator.test.ts` / `Post-quote 4-step phone/payment + parallel VietQR + driver phone completion` mong trạng thái `COLLECTING_RECIPIENT_PHONE`, thực tế `QUOTED_WAITING_CUSTOMER`.
- `docker compose config --quiet`: PASS.
- Unit tests dùng fake token, mock Portal/PostgreSQL và không gọi Zalo OAuth, không gửi OA/ZBS thật, không cập nhật Portal production.

## Giới hạn triển khai

Không deploy. Cần khóa các route cập nhật token ở reverse proxy/firewall trước khi bật trên VPS; không thể xác minh hoặc cấu hình tầng mạng trong source này. Cần xác nhận với chủ SMS Service/Portal rằng không còn tiến trình khác refresh cùng OA/App, sau đó mới bật `refreshOwnershipConfirmed`.
