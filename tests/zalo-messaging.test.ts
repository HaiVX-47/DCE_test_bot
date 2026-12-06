import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setZaloLive } from '../src/config/env';
import { sendZaloOATextRequest, probeZaloOAToken } from '../src/modules/zalo/messaging/client';
import { grantTestSendUnlock, revokeTestSendUnlock, hasTestSendUnlock, TEST_SEND_UNLOCK_MS } from '../src/modules/zalo/messaging/test-send-unlock';
import { wasRecentlySentByBot } from '../src/modules/zalo/messaging/outbound-tracking';
import { setHumanPauseUntil, clearHumanPause } from '../src/chatbot/conversation/handover/pause';
import { ensureActiveChatSession } from '../src/chatbot/conversation/service';
import { zaloUserSessions } from '../src/chatbot/conversation/state';

// Never send a real request; never persist a test unlock to disk.
test('OA client gates all HTTP sends while preserving #test / #endtest and the fixed status probe', async (t) => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const user = `unit-${randomUUID()}`;
  const other = `unit-${randomUUID()}`;
  const originalAllowlist = process.env.ZALO_TEST_ALLOWED_USER_IDS;
  process.env.ZALO_TEST_ALLOWED_USER_IDS = user;
  t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ error: 0 }), { status: 200 });
  });
  try {
    setZaloLive(false);
    await assert.rejects(sendZaloOATextRequest('fake', user, 'blocked'), /ZALO_OA_SEND_BLOCKED/);
    await assert.rejects(probeZaloOAToken('fake'), /ZALO_OA_STATUS_PROBE_BLOCKED/);
    assert.equal(calls.length, 0);
    const now = Date.now();
    assert.equal(grantTestSendUnlock([user], now), now + TEST_SEND_UNLOCK_MS);
    assert.equal(hasTestSendUnlock(user), true);
    await sendZaloOATextRequest('fake', user, 'test message');
    await assert.rejects(sendZaloOATextRequest('fake', other, 'blocked'), /ZALO_OA_SEND_BLOCKED/);
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { recipient: { user_id: user }, message: { text: 'test message' } });
    assert.equal(calls[0].init?.method, 'POST');
    assert.equal(wasRecentlySentByBot([user], 'test message'), true);
    revokeTestSendUnlock([user]);
    await assert.rejects(sendZaloOATextRequest('fake', user, 'ended'), /ZALO_OA_SEND_BLOCKED/);
    grantTestSendUnlock([user], Date.now() - TEST_SEND_UNLOCK_MS - 1000);
    await assert.rejects(sendZaloOATextRequest('fake', user, 'expired'), /ZALO_OA_SEND_BLOCKED/);
    setZaloLive(true);
    await sendZaloOATextRequest('fake', other, 'live message');
    await probeZaloOAToken('fake');
    assert.equal(calls.length, 3);
    assert.ok(calls.every(c => c.url === 'https://openapi.zalo.me/v3.0/oa/message/cs'));
    assert.deepEqual(JSON.parse(String(calls[2].init?.body)), { recipient: { user_id: 'test_health_check_user' }, message: { text: 'ping' } });
  } finally {
    revokeTestSendUnlock([user, other]);
    setZaloLive(false);
    if (originalAllowlist === undefined) delete process.env.ZALO_TEST_ALLOWED_USER_IDS;
    else process.env.ZALO_TEST_ALLOWED_USER_IDS = originalAllowlist;
  }
});

test('human pause blocks every automatic purpose but allows an explicit CRM operator message', async (t) => {
  const user = `pause-${randomUUID()}`;
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: 0 }), { status: 200 }));
  setZaloLive(true);
  await setHumanPauseUntil([user], Date.now() + 60_000);
  try {
    await assert.rejects(sendZaloOATextRequest('fake', user, 'AI reply', 'AI_REPLY'), /ZALO_HUMAN_PAUSE_BLOCKED/);
    await assert.rejects(sendZaloOATextRequest('fake', user, 'follow up', 'AI_FOLLOW_UP'), /ZALO_HUMAN_PAUSE_BLOCKED/);
    await assert.rejects(sendZaloOATextRequest('fake', user, 'test control', 'TEST_CONTROL'), /ZALO_HUMAN_PAUSE_BLOCKED/);
    await assert.rejects(sendZaloOATextRequest('fake', user, 'business notice', 'BUSINESS_NOTIFICATION'), /ZALO_HUMAN_PAUSE_BLOCKED/);
    await assert.doesNotReject(sendZaloOATextRequest('fake', user, 'manual CRM', 'MANUAL_CRM'));
  } finally {
    await clearHumanPause([user]);
    setZaloLive(false);
  }
});

test('conversation spam/message pause blocks AI replies at the transport boundary', async (t) => {
  const user = `conversation-pause-${randomUUID()}`;
  const { session } = ensureActiveChatSession(user, { linkedIds: [user] });
  session.isPaused = true;
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (...args: unknown[]) => {
    calls.push(args);
    return new Response(JSON.stringify({ error: 0 }), { status: 200 });
  });
  setZaloLive(true);
  try {
    await assert.rejects(sendZaloOATextRequest('fake', user, 'AI reply', 'AI_REPLY'), /ZALO_CONVERSATION_PAUSED/);
    await assert.rejects(sendZaloOATextRequest('fake', user, 'follow up', 'AI_FOLLOW_UP'), /ZALO_CONVERSATION_PAUSED/);
    assert.equal(calls.length, 0);
  } finally {
    zaloUserSessions.delete(user);
    setZaloLive(false);
  }
});

test('persisted test unlocks are ineffective outside the explicit allowlist', (t) => {
  const user = `allowlist-${randomUUID()}`;
  const originalAllowlist = process.env.ZALO_TEST_ALLOWED_USER_IDS;
  t.mock.method(fs, 'writeFileSync', () => {});
  try {
    delete process.env.ZALO_TEST_ALLOWED_USER_IDS;
    grantTestSendUnlock([user]);
    assert.equal(hasTestSendUnlock(user), false);
    process.env.ZALO_TEST_ALLOWED_USER_IDS = user;
    grantTestSendUnlock([user]);
    assert.equal(hasTestSendUnlock(user), true);
    process.env.ZALO_TEST_ALLOWED_USER_IDS = `someone-else,${user}-other`;
    assert.equal(hasTestSendUnlock(user), false);
  } finally {
    revokeTestSendUnlock([user]);
    if (originalAllowlist === undefined) delete process.env.ZALO_TEST_ALLOWED_USER_IDS;
    else process.env.ZALO_TEST_ALLOWED_USER_IDS = originalAllowlist;
  }
});
