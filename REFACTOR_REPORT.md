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
| Test-send access | A user-level test unlock could also authorize NORMAL sends. | Replace it with a RAM-only Test Sandbox Session; outbound exceptions require the exact active test-session context. |
| Live-send default | New runtime instances could enable live sending by default. | Default to off; preserve the existing runtime admin control and token refresh behavior. |
| Order stop/reset | STOP left the order permanently unusable; `hủy đơn` matched a reset command and reset could clear counters. | Only explicit new transport intent creates a fresh order session; reset commands no longer include cancellation and do not clear conversation controls. |
| Failed outbound history | Bot reply could be recorded before delivery succeeded. | Only record bot text in customer history/CRM after a successful sender result. |
| INQUIRY response ownership | Rule Base could select a quote subtype, run Pricing again, and overwrite Gemini's direct answer. | Treat INQUIRY as one intent; provide draft, validation and up to five quote records to Gemini, then preserve its reply without invoking Pricing. |
| Extraction and clarification | Hypothetical language and side questions were under-constrained. | Clarify confirmed-vs-hypothetical data and provide the existing business knowledge to clarification. |
| Runtime configuration | Compose did not pass the admin passcode or public Test Sandbox switch. | Pass `ADMIN_PASSCODE` and `ZALO_TEST_OPEN` (default false); require explicit `APP_URL`. |

## Legacy review

No legacy source files were deleted. `server.ts` mounts the current Express Basic and operational APIs without registering old chatbot web routes as customer-chat fallbacks. Legacy code remains where references exist from operational modules, tests, or shared helpers. The audit does not treat a directory name alone as proof that code is unused.

Runtime cache files `.zalo_sessions.json`, `.zalo_test_send_unlocks.json`, and `.zalo_token.json` are not tracked by Git. `.dockerignore` excludes their runtime state from images.

## Test status

The regression suite uses mocks for Gemini and Zalo. It does not call live services. The complete `npm test` result and any pre-existing failures are reported with the code review handoff; a passing local suite is not a substitute for VPS or Zalo integration verification.

## Deployment status

No Git push or VPS deployment was performed. Before deploying, configure `APP_URL`, `ADMIN_PASSCODE`, Zalo credentials, and set `ZALO_TEST_OPEN=true` only when public sandbox sessions are intended. Keep global Live Send disabled for controlled testing; `#test` sends real outbound messages only through an active, session-scoped Test Sandbox and remains subordinate to Human Handover.
