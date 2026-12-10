# Đi Chung Express Test Bot

Test Bot uses **Express Basic** as its customer conversation core for both the Web experiment and authenticated Zalo OA messages. The two channels share processing rules and pricing code, but never share session data. This repository is separate from `DCE_shipbot` production; this guide and its commands apply only to Test Bot.

## Runtime design

```text
Web experiment ─┐
                ├─ Express Basic → shared OrderDraft → validation → pricing
Zalo webhook ───┘                                  ├─ Web response
                                                    └─ Zalo sender + outbound guard
Express Form ────────────────┘
```

- `src/chatbot/express-basic/` owns intent classification, extraction, draft updates, quote history, and response generation.
- A Web experiment is keyed by its experiment ID. A Zalo session is keyed by a private internal session ID and authenticated OA/customer/conversation identity. The public playground APIs can only read or reset Web sessions.
- The linked Form token resolves to the same session draft. Form `GET` only reads; `PATCH` saves explicit changes. A quote created from a Form is sent to Zalo only for its Zalo-owned session and only through the common sender guard.
- Express Basic sessions, draft, quote history, and Form tokens are held in process memory. A container restart loses them. CRM and Human Pause data remain governed by the existing database persistence.
- Zalo customer messages are recorded in CRM. A bot reply is added to CRM/history only after the sender reports successful delivery.

## Human Handover and sending controls

When a verified Ops/admin message takes over a customer conversation, Human Pause takes priority over `#test`, session limits, intent handling, Forms delivery, and outbound replies. It is published to memory before database persistence, invalidates in-flight AI generations, and lasts 30 minutes from the latest eligible customer/Ops activity. Customer messages during the pause are recorded but do not invoke Gemini or trigger automatic replies. The first customer message after expiry can resume the bot.

`#test` grants the sender a temporary 30-minute test-send unlock when the global outbound switch is off. It does not bypass Human Pause. `#endtest` revokes the unlock. The global live-send switch remains off by default; do not enable it for general customers during initial VPS verification.

## Web workspaces

The UI contains two chat areas:

1. **Chat chính · Zalo thật** — CRM view of real Zalo conversations; replies use the guarded Zalo sender.
2. **Chat chính thử nghiệm · Express Basic** — isolated Web experiment; calls only `/api/express-basic/playground` and never sends Zalo messages.

The removed service sandboxes and legacy chat endpoints are not fallback paths. Unknown `/api/*` routes return 404. The dispatch monitor and operational booking, pricing, supplier, payment, CRM, and Zalo administration APIs remain independent operational modules.

## Main endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/api/zalo/webhook` | Receive and verify Zalo events |
| `POST` | `/api/express-basic/playground` | Run one Web experiment turn |
| `GET` | `/api/express-basic/session/:experimentId` | Read that Web experiment's draft/context |
| `POST` | `/api/express-basic/session/reset` | Reset a Web experiment only |
| `GET` | `/form/express` | Render the Express Form |
| `GET` | `/api/forms/express/session/:token` | Read the linked session draft |
| `PATCH` | `/api/forms/express/session/:token` | Save explicit Form edits and validate/reprice |
| `GET` | `/api/health` | Health check |

Legacy `/api/chat`, passenger/cargo sandbox, and multi-party playground routes are not registered. There is no fallback to the legacy chatbot if Express Basic fails.

## Environment configuration

Copy `.env.example` to `.env` and set values for the Test Bot deployment. Never commit `.env` or paste keys into logs/issues.

Required or relevant settings:

- `PORT=2700`, `HOST=0.0.0.0`, `NODE_ENV=production`.
- `APP_URL`: public HTTPS base URL for Test Bot Forms/OAuth. Do not use the production domain or a temporary tunnel as a permanent deployment URL.
- Admin UI/API no longer uses an application password. Restrict dashboard and admin API access at the network/proxy layer (VPN, SSH tunnel, or private network) before deployment.
- `GEMINI_API_KEY`: Gemini API credential.
- `DATABASE_URL` or the Compose PostgreSQL variables when database-backed CRM/Human Pause persistence is needed.
- `ZALO_APP_ID`, `ZALO_APP_SECRET`, `ZALO_OA_ACCESS_TOKEN`, `ZALO_REFRESH_TOKEN`: Test Bot's own Zalo credentials. Do not copy production credentials unless intentionally configuring the same OA and accepting the resulting webhook/send behavior.
- `ZALO_TEST_ALLOWED_USER_IDS`: comma-separated Zalo user IDs permitted to use the 30-minute `#test` send unlock. Empty means nobody can unlock test sending.
- Zalo live-send control: it defaults to disabled; `#test` is a real outbound-send exception for allowlisted users, not a dry run. Human Handover and conversation pause still block it.

Docker Compose publishes host port `2701` to container port `2700`; it does not change the application port. Test Bot's domain, DNS, TLS, reverse proxy, and webhook registration are deployment-side settings and are not modified by this code change.

## Local development and checks

```bash
npm ci
cp .env.example .env
# Set GEMINI_API_KEY and other required local values in .env
npm run dev
```

Open the app at `http://localhost:2700/`. The linked Form is at `http://localhost:2700/form/express`.

```bash
npm run lint
npm test
npm run build
```

The standard automated suite must not send real Zalo messages or call live Gemini. Tests mock both boundaries. Use a separately controlled manual check for real Gemini/Zalo behavior.

## Deploying this Test Bot

The GitHub Actions workflow currently watches `main` and deploys this **Test Bot** repository to `~/dichung-ai-stack/DCE_test_bot` on its configured VPS. A push to that branch can therefore deploy; this implementation has not pushed or deployed anything.

Before a planned deployment, confirm that the GitHub Actions secrets, target directory, `.env`, Compose project name, port, `APP_URL`, and Zalo credentials all belong to Test Bot. Then observe the workflow result and check the app health/logs on the VPS. Do not point this deployment at the production `DCE_shipbot` directory.

Example VPS checks (run only after you choose to deploy):

```bash
cd ~/dichung-ai-stack/DCE_test_bot
docker compose -p dce-test ps
curl -fsS http://127.0.0.1:2701/api/health
docker compose -p dce-test logs --since=10m app
```

For rollback, redeploy the previously known-good image tag or revert the Test Bot commit, then verify `/api/health` and the Test Bot logs. Do not alter production containers as part of a Test Bot rollback.

## Known limitations

- Express Basic session state is process-local and is not shared across multiple app instances.
- A restart clears the active draft, quote history, and in-memory Form tokens; a previously opened Form will then expire.
- If a Zalo send request times out after it has reached Zalo, delivery may be uncertain. The system avoids blind automatic retry to reduce duplicate messages.
- The runtime cannot retract a Zalo message already accepted before an Ops takeover event arrives; generation and outbound guards prevent later work where possible.
