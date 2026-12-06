import './setup';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import express from 'express';
import test from 'node:test';
import { createZaloWebhookRouter } from '../src/modules/zalo/webhook';
import { clearHumanPause, getHumanPauseUntil } from '../src/chatbot/conversation/handover/pause';
import { zaloUserSessions } from '../src/chatbot/conversation/state';
import { inMemoryCustomers } from '../src/modules/customer/state';
import { hasTestSendUnlock, revokeTestSendUnlock } from '../src/modules/zalo/messaging/test-send-unlock';
import { runtime } from '../src/config/runtime';
import { getOAuthRedirectUri } from '../src/modules/zalo/routes';
import { accessGuard } from '../src/shared/access-guard';

const APP_ID = 'test-zalo-app-id';
const APP_SECRET = 'test-zalo-app-secret';

function signedEvent(event: Record<string, unknown>) {
  const body = Buffer.from(JSON.stringify(event));
  const appId = String(event.app_id);
  const timestamp = String(event.timestamp);
  const mac = createHash('sha256').update(appId + body.toString('utf8') + timestamp + APP_SECRET).digest('hex');
  return { body, signature: `mac=${mac}` };
}

async function withWebhook<T>(run: (base: string) => Promise<T>, options: Parameters<typeof createZaloWebhookRouter>[0] = {}) {
  const app = express();
  app.use(express.json({
    verify: (req, _res, buffer) => { (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer); },
  }));
  app.use(createZaloWebhookRouter({ appId: () => APP_ID, appSecret: () => APP_SECRET, ...options }));
  app.use((_req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function postEvent(base: string, event: Record<string, unknown>, signatureOverride?: string) {
  const { body, signature } = signedEvent(event);
  return fetch(`${base}/api/zalo/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(signatureOverride === undefined ? { 'x-zevent-signature': signature } : signatureOverride ? { 'x-zevent-signature': signatureOverride } : {}),
    },
    body,
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('Timed out waiting for webhook processing');
}

test('a valid customer webhook is authenticated before dispatch and receives HTTP 200', async () => {
  let dispatched: unknown;
  let authenticated = false;
  let finish!: () => void;
  const received = new Promise<void>((resolve) => { finish = resolve; });
  const event = {
    app_id: APP_ID, event_name: 'user_send_text', timestamp: String(Date.now()),
    sender: { id: 'customer-direct-1' }, user_id_by_app: 'customer-direct-1',
    recipient: { id: 'test-oa' }, message: { msg_id: 'direct-message-1', text: 'Xin chào' },
  };
  await withWebhook(async (base) => {
    const response = await postEvent(base, event);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { error: 0, message: 'Received' });
    await received;
  }, {
    processEvent: (payload, auth) => { dispatched = payload; authenticated = auth.authenticated; finish(); },
  });
  assert.deepEqual(dispatched, event);
  assert.equal(authenticated, true);
});

test('invalid, missing, or wrong-app signatures are rejected without dispatch', async () => {
  let dispatched = 0;
  const event = { app_id: APP_ID, event_name: 'user_send_text', timestamp: String(Date.now()) };
  await withWebhook(async (base) => {
    assert.equal((await postEvent(base, event, '0'.repeat(64))).status, 401);
    assert.equal((await postEvent(base, event, '')).status, 401);
    assert.equal((await postEvent(base, { ...event, app_id: 'different-app' })).status, 401);
  }, { processEvent: () => { dispatched++; } });
  assert.equal(dispatched, 0);
});

test('a signed employee OA message reaches the authenticated Human Handover path', async () => {
  const customerId = `direct-handover-${Date.now()}`;
  const event = {
    app_id: APP_ID, event_name: 'oa_send_text', timestamp: String(Date.now()),
    sender: { id: 'test-oa', admin_id: 'staff-direct-1' },
    recipient: { id: customerId },
    message: { msg_id: `staff-message-${customerId}`, text: 'Nhân viên đang tiếp quản' },
  };
  await withWebhook(async (base) => {
    const response = await postEvent(base, event);
    assert.equal(response.status, 200);
    await waitFor(async () => Boolean(await getHumanPauseUntil([customerId])));
  });
  assert.equal(zaloUserSessions.get(customerId)?.humanTakeover, true);
  assert.ok((await getHumanPauseUntil([customerId]))! > Date.now());
  await clearHumanPause([customerId]);
  zaloUserSessions.delete(customerId);
  inMemoryCustomers.delete(customerId);
});

test('duplicate signed #test message IDs do not reapply the command after a later #endtest', async () => {
  const customerId = `direct-dedupe-${Date.now()}`;
  const originalAllowlist = process.env.ZALO_TEST_ALLOWED_USER_IDS;
  process.env.ZALO_TEST_ALLOWED_USER_IDS = customerId;
  const event = {
    app_id: APP_ID, event_name: 'user_send_text', timestamp: String(Date.now()),
    sender: { id: customerId }, user_id_by_app: customerId,
    recipient: { id: 'test-oa' }, message: { msg_id: `dedupe-${customerId}`, text: '#test' },
  };
  await withWebhook(async (base) => {
    assert.equal((await postEvent(base, event)).status, 200);
    await waitFor(() => hasTestSendUnlock(customerId));

    const endTestEvent = {
      ...event,
      timestamp: String(Date.now()),
      message: { msg_id: `endtest-${customerId}`, text: '#endtest' },
    };
    assert.equal((await postEvent(base, endTestEvent)).status, 200);
    await waitFor(() => !hasTestSendUnlock(customerId));

    // Replaying the original signed message must not restore the test unlock.
    assert.equal((await postEvent(base, event)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(hasTestSendUnlock(customerId), false);
  });
  revokeTestSendUnlock([customerId]);
  zaloUserSessions.delete(customerId);
  inMemoryCustomers.delete(customerId);
  if (originalAllowlist === undefined) delete process.env.ZALO_TEST_ALLOWED_USER_IDS;
  else process.env.ZALO_TEST_ALLOWED_USER_IDS = originalAllowlist;
});

test('signed bot outbound events are acknowledged and ignored instead of looping into chat', async () => {
  const customerId = `direct-outbound-${Date.now()}`;
  const event = {
    app_id: APP_ID, event_name: 'oa_send_text', timestamp: String(Date.now()),
    sender: { id: 'test-oa', admin_id: 0 }, recipient: { id: customerId },
    message: { msg_id: `bot-out-${customerId}`, text: 'Phản hồi của bot' },
  };
  await withWebhook(async (base) => {
    assert.equal((await postEvent(base, event)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  assert.equal(zaloUserSessions.has(customerId), false);
});

test('webhook receiving remains enabled with OA outbound live switch disabled', async () => {
  assert.equal(runtime.zalo.live, false);
  let dispatched = false;
  const event = { app_id: APP_ID, event_name: 'user_received_message', timestamp: String(Date.now()) };
  await withWebhook(async (base) => {
    const response = await postEvent(base, event);
    assert.equal(response.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }, { processEvent: () => { dispatched = true; } });
  assert.equal(dispatched, true);
});

test('the old internal relay endpoint is no longer registered', async () => {
  await withWebhook(async (base) => {
    const response = await fetch(`${base}/api/internal/zalo/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(response.status, 404);
  });
});

test('Compose uses its default app/PostgreSQL network and deploy no longer creates the relay network', async () => {
  const compose = await readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  const deploy = await readFile(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  assert.match(compose, /"2701:2700"/u);
  assert.match(compose, /pg_data:/u);
  assert.match(compose, /@postgres:2732/u);
  assert.match(compose, /ADMIN_PASSCODE: \$\{ADMIN_PASSCODE:-\}/u);
  assert.match(compose, /APP_URL: \$\{APP_URL:\?APP_URL must be configured\}/u);
  assert.match(compose, /GEMINI_API_KEY: \$\{GEMINI_API_KEY:-\}/u);
  assert.match(compose, /ZALO_APP_ID: \$\{ZALO_APP_ID:-\}/u);
  assert.match(compose, /ZALO_APP_SECRET: \$\{ZALO_APP_SECRET:-\}/u);
  assert.match(compose, /ZALO_OA_ACCESS_TOKEN: \$\{ZALO_OA_ACCESS_TOKEN:-\}/u);
  assert.match(compose, /ZALO_REFRESH_TOKEN: \$\{ZALO_REFRESH_TOKEN:-\}/u);
  assert.match(compose, /ZALO_TEST_ALLOWED_USER_IDS: \$\{ZALO_TEST_ALLOWED_USER_IDS:-\}/u);
  assert.doesNotMatch(compose, /dce-webhook-relay|ZALO_WEBHOOK_RELAY/u);
  assert.doesNotMatch(deploy, /dce-webhook-relay|docker network create/u);
  assert.match(deploy, /cd ~\/dichung-ai-stack\/DCE_test_bot[\s\S]*?\[ ! -f \.env \]/u);
  assert.match(deploy, /ADMIN_PASSCODE: MISSING/u);
  assert.match(deploy, /ADMIN_PASSCODE: CONFIGURED/u);
  assert.doesNotMatch(deploy, /cp\s+.*\.env|scp\s+.*\.env/u);
});

test('public URLs derive from APP_URL and production admin APIs fail closed without authorization', () => {
  const previousAppUrl = process.env.APP_URL;
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.APP_URL = 'https://test.example.invalid';
  process.env.NODE_ENV = 'production';
  try {
    assert.equal(getOAuthRedirectUri({} as express.Request), 'https://test.example.invalid/api/zalo/oauth/callback');
    let statusCode = 0;
    const req = { path: '/api/crm/customers', query: {}, get: () => '' } as any;
    const res = { status(code: number) { statusCode = code; return this; }, json() { return this; } } as any;
    accessGuard(req, res, () => assert.fail('Admin API must not pass without authentication in production'));
    assert.ok(statusCode === 401 || statusCode === 503);
  } finally {
    if (previousAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previousAppUrl;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});
