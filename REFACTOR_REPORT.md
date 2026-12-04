# Refactor DCE Shipbot — Conversation & Zalo OA

Nguồn: `test_bot.zip`. Đây là structural refactor; không đổi model, system prompt, tool schema, thuật toán spam hay workflow nghiệp vụ. Không triển khai VPS và không thực hiện gửi tin nhắn thật.

## 1. Kiến trúc sau refactor

```mermaid
flowchart TD
  Z[Zalo OA webhook] --> W[modules/zalo/webhook.ts]
  W --> C[chatbot/conversation/controller.ts]
  P[Web / Playground] --> WR[chatbot/conversation/web-routes.ts]
  C --> H[Session / Human Takeover / Control]
  C --> A[AI pipeline / Express Agent]
  WR --> A
  C --> B[Closing / Conversation Orchestrator]
  B --> N[Messaging notifications]
  C --> N
  F[Idle Follow-up] --> N
  M[CRM / Pricing / Payment / Supplier / Asterisk] --> N
  N --> S[Messaging sender.ts]
  S --> L[Messaging client.ts + policy]
  L --> O[Zalo OA POST /v3.0/oa/message/cs]
  K[GET /api/zalo/status] --> L
```

- `server.ts`: từ 827 xuống 82 dòng, khởi tạo server, router, DB, cache, scheduler và shutdown.
- `src/chatbot/conversation/`: controller, web-routes, closing, follow-up, locks, control, state, service, handover và orchestrator (chuyển từ `src/orchestrator/coordinator.ts`). Các route web/preview/production vẫn giữ các luồng riêng vốn có, không hợp nhất hành vi.
- `src/chatbot/`: toàn bộ code bot, gồm cargo-transport, passenger-transport, common, agents, prompts, rules, tools và workflow.
- `src/modules/zalo/webhook.ts`: HTTP adapter, ACK ngay rồi gọi conversation controller. URL không đổi.
- `src/modules/zalo/messaging/`: điểm tập trung gửi Zalo OA, policy, quyền test, outbound tracking và các nhóm thông báo. Nội dung tin và quyết định nghiệp vụ vẫn nằm ở module sở hữu nghiệp vụ; chỉ phần thực thi gửi được gom lại.
- `src/modules/pricing/money.ts`: tách hàm parse tiền thuần túy để dispatchAgent không cần import module gửi báo giá; quotes.ts giữ re-export tương thích.
- Sửa imports, Dockerfile, docker-compose và CI theo vị trí mới. Session, test unlock, token và playground cache vẫn dùng ROOT_DIR như trước.

## 2. Điểm kiểm soát gửi thật

**`src/modules/zalo/messaging/client.ts`** — duy nhất có HTTP request `POST https://openapi.zalo.me/v3.0/oa/message/cs` trong source runtime. Hàm `postText` không export. Hai hàm gọi:

- `sendZaloOATextRequest`: kiểm tra `canSendZaloOA(userId)` ngay trước request, kể cả retry sau refresh token; đánh dấu bot echo trước khi gửi.
- `probeZaloOAToken`: chỉ hoạt động khi live bật; giữ hành vi probe cũ với người nhận cố định `test_health_check_user`, text `ping`, không nhận customer ID từ caller.

`sender.ts` giữ các hàm `sendZaloOAReply`, `sendZaloOAReplyWithMeta`, xử lý lỗi/refresh token/retry và message ID. `policy.ts` giữ điều kiện `liveZalo || hasTestSendUnlock(userId)`. `test-send-unlock.ts` và `outbound-tracking.ts` giữ nội dung và đường dẫn cache gốc. Một thay đổi bảo vệ có chủ đích: nếu quyền gửi hết hạn hoặc bị tắt trong lúc refresh token, retry bị chặn thay vì tiếp tục gửi. Không thêm biến môi trường override hoặc bỏ quyền #test.

**Chú ý:** cấu hình `runtime.zalo.live` gốc là `true` và được giữ nguyên. Muốn test theo tài khoản độc lập, tắt live bằng cơ chế hiện tại, sau đó dùng `#test` / `#endtest`. #test vẫn là quyền gửi thật 30 phút, không phải mock, không cách ly DB/booking/CRM. Không thêm bước xác thực lệnh #test trong đợt này. Giữ hành vi hiện tại của chức năng này, kể cả các hệ quả bảo mật vốn có.

## 3. Danh mục 36 điểm gửi OA

Tất cả các hàm thông báo dưới đây nằm trong `src/modules/zalo/messaging/notifications/`; các caller truyền người nhận và nội dung như trước. Hàm giữ nguyên kiểu boolean hoặc metadata theo lời gọi cũ.

| Nhóm | File caller | Các hàm gửi tập trung | Số |
|---|---|---|---:|
| Chatbot | `chatbot/conversation/controller.ts` | sendTestStarted, sendTestEnded, sendSessionLimitNotice, sendExpressPreview, sendWorkflowReply, sendClosingReply, sendOpsHandoverNotice, sendPauseNotice, sendChatbotReply | 9 |
| Chatbot | `chatbot/conversation/closing.ts` | sendNegotiationNotice | 1 |
| Chatbot | `chatbot/conversation/follow-up.ts` | sendIdleFollowUp | 1 |
| Customer | `modules/customer/routes.ts` | sendQuoteCompletionPrompt, sendManualCustomerMessage | 2 |
| Customer | `modules/zalo/routes.ts` | sendOrderBill | 1 |
| Pricing | `modules/pricing/quotes.ts` | sendCustomerQuote, sendOpsQuoteAck | 2 |
| Payment | `modules/payment/dispatch.ts` | sendCustomerDispatch, sendOpsDispatch, sendSupplierDispatch | 3 |
| Supplier | `modules/supplier/commands.ts` | sendOpsLinkAck, sendSupplierLinkAck, sendSupplierQuoteAck, sendSupplierQuoteError | 4 |
| Asterisk | `modules/asterisk/routes.ts` | sendCallGreeting, sendCallOpsNotice | 2 |
| Dispatch | `chatbot/conversation/orchestrator.ts` | sendPartnerDispatch, sendOrderCustomerMessage, sendPartnerClarification, sendDriverPhoneAck, sendDriverPhoneRetry, sendPartnerEscalation, sendPartnerRejectionAck, sendPartnerQuestionAck, sendPartnerQuoteAck, sendPartnerAnswerAck, sendPostQuoteOpsNotice | 11 |
| | | Tổng | 36 |

Health probe ngoài 36 lời gọi nghiệp vụ nhưng dùng cùng client. ZNS/ZBS ở `src/modules/asterisk/service.ts` dùng endpoint riêng, nằm ngoài phạm vi refactor OA.

## 4. Kiểm tra đã thực hiện

| Kiểm tra | Kết quả |
|---|---|
| Parse TypeScript/JavaScript và resolve import/export nội bộ, gồm cả assets | 170 file, không có lỗi cú pháp, không có đường dẫn nội bộ thiếu |
| Kiểm tra tĩnh endpoint OA duy nhất | PASS |
| tests/conversation-control.test.ts | 19/19 PASS |
| tests/messaging-boundary.test.ts | 1/1 PASS |
| tests/zalo-messaging.test.ts | 1/1 PASS |
| Tổng số test đã chạy | 21/21 PASS |
| npm ci / full typecheck / build / toàn bộ integration tests | Chưa xác nhận: npm cache thiếu package, thử cài từ registry không hoàn tất trong môi trường chạy |

21 test chạy bằng Node 22 và loader TypeScript tạm thời dùng compiler global; riêng dotenv được mock (không đọc `.env`). Test OA mock toàn bộ `fetch`, mock ghi cache test unlock. Các test này không xác nhận kết nối Gemini, PostgreSQL, Zalo OA thực tế hoặc behavior toàn bộ production. Hai file test mới nằm trong tests/ và sẽ được chạy bằng `npm test` sau khi cài đủ dependency. Không có test nào gọi API thật.

## 5. Kiểm tra tại local trước khi deploy

```bash
npm ci
npm run lint
npm test
npm run build
```

Sau khi backup code/config/cache hiện có, dùng cấu hình test riêng. Kiểm tra `#test` với OA/test account được phép, #endtest, token retry, bot echo/human takeover, các nhánh CRM/pricing/payment/dispatch, webhook attachment, preview Ops và idle follow-up. Chỉ kiểm thử các thao tác có thể tạo đơn/gửi thật trên môi trường được cấp quyền. Không chạy production trước khi regression test đầy đủ.

Bản ZIP không chứa `.git`, `.env`, token cache, session cache, test unlock cache, node_modules hoặc build artifacts. Dùng `.env.example` hoặc cấu hình đã quản lý riêng. Nếu nâng cấp hệ thống đang chạy, giữ các file cache cũ tại root và database cũ; không ghi đè bằng bản ZIP. Không tự động thay đổi cấu hình live trên VPS.
