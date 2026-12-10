# Test Bot — Project Overview

## Active customer chatbot

Express Basic is the only active customer-chat processing core in this Test Bot. The Web experiment and authenticated Zalo webhook call the same `processExpressBasic()` implementation. The Web experiment has isolated in-memory sessions; Zalo sessions are scoped by OA, authenticated customer identity/aliases, and the active 24-hour conversation session.

```text
Zalo webhook ─┐
              ├─ Express Basic → Order Draft → Rule Base validation → Pricing
Web experiment┘                                      │
Express Form ────────────────────────────────────────┘
                                                      └─ guarded Zalo delivery
```

- Intent classification, information extraction/repair, clarification, draft updates, quote history, and reply generation live under `src/chatbot/express-basic/`.
- The Express Form reads and updates the same draft through its session token. Form changes are serialized with chat updates using the Express session lock.
- Pricing is computed from validated draft data. A Form quote is sent only through the outbound guard; a quote calculated from chat is returned through the current chat response.
- Express sessions and Form tokens are process-local. Restarting the app loses them; this work does not add a new persistence service.

## Session ownership, reset, and handover

- Conversation IDs use UUIDs to avoid collisions. Older IDs remain readable from existing session records.
- Zalo Express sessions are scoped to the OA, canonical customer ID, authenticated aliases, and conversation session ID. A conflicting owner is rejected and logged as `EXPRESS_SESSION_OWNER_CONFLICT`.
- Experiment, session, and Form operations acquire locks in a consistent order. Reset invalidates old Form tokens and in-flight work cannot commit to a replaced session.
- A customer STOP closes the current order and invalidates its Form token. A later explicit SERVICE_REQUEST or PROVIDE_INFO starts a fresh order session; a greeting does not reopen the order.
- Human Handover remains a separate 30-minute conversation pause. It takes priority over `#test`, blocks AI delivery, and invalidates in-flight AI results. Spam and message-limit pauses also block automated replies and Form quote delivery.

## Zalo sending controls

- Global live sending defaults to off. The existing admin control can change this at runtime.
- `#test` grants a 30-minute scoped outbound exception only to IDs listed in `ZALO_TEST_ALLOWED_USER_IDS`. `#endtest` revokes it. Neither command bypasses Human Handover or conversation pause.
- Admin UI/API has no application password; deployment must keep administrative routes private at the network or reverse-proxy layer.
- Token refresh remains independent of the live-send switch. Automated sends are rechecked at the transport layer, including after token refresh.

## Legacy modules and operational subsystems

Legacy chatbot, playground, dispatch, booking, supplier, CRM, payment, Asterisk, and other modules remain in the repository where they are referenced by operational services, tests, or shared business functionality. They are not registered as fallback customer-chat pipelines by `server.ts`. No legacy module was removed as part of this review.

Independent operational APIs such as CRM, supplier, pricing, payment, booking, dispatch, and Zalo administration remain available according to their existing routes and access guard.

## Deployment configuration

- Test Bot Compose maps host port `2701` to app port `2700`.
- `APP_URL` is required and must be the Test Bot's public HTTPS origin in production. It is not set to the production domain by this change.
- `ZALO_TEST_ALLOWED_USER_IDS` is a comma-separated list of authorized Zalo user IDs; an empty list disables `#test` unlocks.
- CI/CD configuration, webhook registration, DNS/TLS, and VPS firewall rules are separate deployment responsibilities. This code change does not push or deploy.

## Automated checks

Use `npm run lint`, `npm test`, and `npm run build`. The tests mock Gemini and Zalo boundaries; they do not verify live external APIs.
