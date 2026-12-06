# Express Basic Reliability Review

This report documents the reliability changes in Test Bot. Express Basic remains the shared customer-chat core for Web experiments and Zalo. No pricing formula, production project, or AI architecture was changed.

## Findings and fixes

| Area | Finding | Change |
|---|---|---|
| Conversation identity | Date plus a 9,000-value random suffix could collide. | Generate conversation IDs with `crypto.randomUUID()` and retain existing IDs when loading sessions. |
| Express session ownership | Zalo owner key omitted customer identity. | Scope by OA, canonical customer, and conversation ID; verify authenticated alias overlap and reject conflicting owners. |
| Chat/Form races | Web experiment and Form could mutate the same draft under different locks. | Web routes now take Experiment then Express Session locks; Form remains on the shared Session lock. |
| Reset and stale work | Reset could invalidate a session while a delayed operation later committed. | Recheck current session/token/status after awaits, invalidate old tokens and reject stale commits. |
| Paused conversations | Form quote delivery and generic automated sends could ignore spam/message-limit pauses. | Check existing conversation state and Human Pause at delivery and transport boundaries; suppress instead of queueing a later send. |
| Test-send access | `#test` could be granted to arbitrary accounts while global sending was disabled. | Require `ZALO_TEST_ALLOWED_USER_IDS`; persisted unlocks are ignored once an ID is outside the allowlist. |
| Live-send default | New runtime instances could enable live sending by default. | Default to off; preserve the existing runtime admin control and token refresh behavior. |
| Order stop/reset | STOP left the order permanently unusable; `hủy đơn` matched a reset command and reset could clear counters. | Only explicit new transport intent creates a fresh order session; reset commands no longer include cancellation and do not clear conversation controls. |
| Failed outbound history | Bot reply could be recorded before delivery succeeded. | Only record bot text in customer history/CRM after a successful sender result. |
| Intent source selection | Price questions about old quotes could be overridden by current-price heuristics. | Carry `inquiryTarget`; only `CURRENT_QUOTE` invokes the current quote path. |
| Extraction and clarification | Hypothetical language and side questions were under-constrained. | Clarify confirmed-vs-hypothetical data and provide the existing business knowledge to clarification. |
| Runtime configuration | Compose did not pass the admin passcode or test allowlist. | Pass `ADMIN_PASSCODE` and `ZALO_TEST_ALLOWED_USER_IDS`; require explicit `APP_URL`. |

## Legacy review

No legacy source files were deleted. `server.ts` mounts the current Express Basic and operational APIs without registering old chatbot web routes as customer-chat fallbacks. Legacy code remains where references exist from operational modules, tests, or shared helpers. The audit does not treat a directory name alone as proof that code is unused.

Runtime cache files `.zalo_sessions.json`, `.zalo_test_send_unlocks.json`, and `.zalo_token.json` are not tracked by Git. `.dockerignore` excludes their runtime state from images.

## Test status

The regression suite uses mocks for Gemini and Zalo. It does not call live services. The complete `npm test` result and any pre-existing failures are reported with the code review handoff; a passing local suite is not a substitute for VPS or Zalo integration verification.

## Deployment status

No Git push or VPS deployment was performed. Before deploying, configure `APP_URL`, `ADMIN_PASSCODE`, Zalo credentials, and the intended `ZALO_TEST_ALLOWED_USER_IDS` in the Test Bot environment. Keep global Live Send disabled for controlled testing; `#test` is real outbound messaging for allowlisted IDs and remains subordinate to Human Handover and conversation pause.
