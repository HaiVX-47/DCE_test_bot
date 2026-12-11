import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { supplierState } from '../src/modules/supplier/state';
import { buildOpsNotificationMessage, sendExpressBasicOpsNotification } from '../src/chatbot/express-basic/ops-notification';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';
import type { ExpressBasicSession } from '../src/chatbot/express-basic/types';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { GEMINI_TIME_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/time-validator';
import type { ExpressBasicAnalysis } from '../src/chatbot/express-basic/types';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { pricingState } from '../src/modules/pricing/state';

function makeSession(mode: 'NORMAL' | 'TEST' = 'NORMAL', channel: 'ZALO' | 'WEB_TEST' = 'ZALO'): ExpressBasicSession {
  return {
    sessionId: `ops-notification-${mode}-${channel}`,
    owner: channel === 'WEB_TEST'
      ? { channel, experimentId: 'local-experiment' }
      : { channel, mode, oaId: 'oa-test', customerId: 'customer-test', recipientUserId: 'customer-test', conversationSessionId: 'conversation-test' },
    formSent: false,
    formToken: null,
    draftVersion: 1,
    status: 'ACTIVE',
    draft: {
      ...createEmptyDraft(),
      pickup: '293 phố Vọng, Hà Nội',
      destination: '123 đường Lạch Tray, Hải Phòng',
      items: [{ id: 'item-1', name: 'Hoa quả', quantity: 2, weight: 5, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: 15 } }],
      deliveryTime: 'Chiều mai',
      notes: 'Gọi trước khi đến',
      senderName: 'Nguyễn Văn An',
    },
    history: [],
    quoteHistory: [],
    pendingUpdateIssues: [],
    quoteDelivery: {},
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

test('production Ops notification uses the linked Ops account and accepted draft fields', async () => {
  const oldOpsUser = supplierState.dceOpsUserId;
  supplierState.dceOpsUserId = 'linked-ops-user';
  try {
    const session = makeSession();
    const calls: Array<{ userId: string; text: string }> = [];
    const result = await sendExpressBasicOpsNotification(session, null, async (userId, text) => {
      calls.push({ userId, text });
      return { success: true };
    });

    assert.equal(result.status, 'ok');
    assert.equal(result.mode, 'PRODUCTION');
    assert.equal(result.orderId, session.sessionId);
    assert.equal(result.recipientCount, 1);
    assert.equal(result.sentCount, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].userId, 'linked-ops-user');
    assert.match(calls[0].text, /Địa chỉ lấy hàng: 293 phố Vọng, Hà Nội/u);
    assert.match(calls[0].text, /Địa chỉ giao hàng: 123 đường Lạch Tray, Hải Phòng/u);
    assert.match(calls[0].text, /2 × Hoa quả — 5 kg, 30 × 20 × 15 cm/u);
    assert.match(calls[0].text, /Báo giá: Chưa có báo giá/u);
    assert.match(calls[0].text, /Khách hàng: Nguyễn Văn An/u);
    assert.match(calls[0].text, /Ghi chú: Gọi trước khi đến/u);
    assert.equal(session.opsNotification?.status, 'SENT');
  } finally {
    supplierState.dceOpsUserId = oldOpsUser;
  }
});

test('#test Ops notification sends the warning prefix before the shared message', async () => {
  const oldOpsUser = supplierState.dceOpsUserId;
  supplierState.dceOpsUserId = 'linked-ops-user';
  try {
    const session = makeSession('TEST');
    let sentText = '';
    const result = await sendExpressBasicOpsNotification(session, null, async (_userId, text) => {
      sentText = text;
      return { success: true };
    });
    assert.equal(result.mode, 'TEST');
    assert.equal(sentText.split('\n')[0], '⚠️ ĐÂY CHỈ LÀ TEST – KHÔNG XỬ LÝ ĐƠN HÀNG');
    assert.ok(sentText.includes('🔔 YÊU CẦU VẬN CHUYỂN MỚI – ĐI CHUNG EXPRESS'));
    assert.equal(session.opsNotification?.status, 'SENT');
  } finally {
    supplierState.dceOpsUserId = oldOpsUser;
  }
});

test('local Web Test never sends an Ops notification', async () => {
  const session = makeSession('NORMAL', 'WEB_TEST');
  let attempts = 0;
  const result = await sendExpressBasicOpsNotification(session, null, async () => {
    attempts++;
    return { success: true };
  });
  assert.equal(result.status, 'skip');
  assert.equal(result.mode, 'WEB_TEST');
  assert.equal(attempts, 0);
  assert.equal(session.opsNotification, undefined);
});

test('concurrent and repeated execution is idempotent for one session', async () => {
  const oldOpsUser = supplierState.dceOpsUserId;
  supplierState.dceOpsUserId = 'linked-ops-user';
  try {
    const session = makeSession();
    let attempts = 0;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const sender = async () => {
      attempts++;
      await blocked;
      return { success: true };
    };
    const first = sendExpressBasicOpsNotification(session, null, sender);
    const concurrent = await sendExpressBasicOpsNotification(session, null, sender);
    assert.equal(concurrent.duplicateSuppressed, true);
    assert.equal(attempts, 1);
    release();
    await first;
    const replay = await sendExpressBasicOpsNotification(session, null, sender);
    assert.equal(replay.duplicateSuppressed, true);
    assert.equal(attempts, 1);
  } finally {
    supplierState.dceOpsUserId = oldOpsUser;
  }
});

test('Zalo send failure is recorded and not retried on replay', async () => {
  const oldOpsUser = supplierState.dceOpsUserId;
  supplierState.dceOpsUserId = 'linked-ops-user';
  try {
    const session = makeSession();
    let attempts = 0;
    const sender = async () => { attempts++; return { success: false }; };
    const result = await sendExpressBasicOpsNotification(session, null, sender);
    const replay = await sendExpressBasicOpsNotification(session, null, sender);
    assert.equal(result.status, 'error');
    assert.equal(result.failedCount, 1);
    assert.equal(session.opsNotification?.status, 'FAILED');
    assert.equal(replay.duplicateSuppressed, true);
    assert.equal(attempts, 1);
  } finally {
    supplierState.dceOpsUserId = oldOpsUser;
  }
});

test('formatter omits unrecorded optional customer and note fields', () => {
  const session = makeSession();
  session.draft.senderName = null;
  session.draft.notes = '';
  const text = buildOpsNotificationMessage(session, null, 'PRODUCTION');
  assert.doesNotMatch(text, /👤 Khách hàng:/u);
  assert.doesNotMatch(text, /📝 Ghi chú:/u);
});

test('Express Basic sends Ops notice only on the incomplete-to-complete transition', async () => {
  const oldOpsUser = supplierState.dceOpsUserId;
  const oldRoutes = pricingState.activeStandardRoutes;
  supplierState.dceOpsUserId = 'linked-ops-user';
  pricingState.activeStandardRoutes = [];
  try {
    const session = makeSession('TEST');
    session.draft.items[0].weight = null;
    session.draft.deliveryTime = '';
    const baseFields: ExpressBasicAnalysis['fields'] = {
      pickup: null,
      destination: null,
      items: [{ operationId: 'update-fruit', operation: 'UPDATE', id: 'item-1', name: 'Hoa quả', quantity: 2, weight: 5, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: 15 } }],
      deliveryTime: 'Chiều mai',
      senderName: null,
      senderPhone: null,
      receiverName: null,
      receiverPhone: null,
      notes: null,
    };
    const analysis: ExpressBasicAnalysis = {
      fields: baseFields,
      unresolvedFields: [],
      requestQuote: false,
      stopRequested: false,
      spamAssessment: { isSpam: false, reason: 'shipping details provided' },
      reply: 'Em đã nhận thông tin.',
    };
    let calls = 0;
    const modelCall: ModelCall = async (system) => {
      if (system === GEMINI_TIME_VALIDATOR_SYSTEM) return { value: { valid: true, reply: 'Thời gian hợp lệ.' }, detail: {} };
      calls++;
      return { value: calls === 1 ? analysis : { reply: 'Em đã cập nhật.' }, detail: {} };
    };
    const sent: string[] = [];
    const options = { opsMessageSender: async (_userId: string, text: string) => { sent.push(text); return { success: true }; } };

    const first = await processExpressBasic(session, 'Bổ sung 5kg hoa quả, chiều mai', modelCall, options);
    assert.equal(first.validation?.status, 'VALID');
    assert.equal(first.quote?.status, 'UNAVAILABLE');
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^⚠️ ĐÂY CHỈ LÀ TEST – KHÔNG XỬ LÝ ĐƠN HÀNG/u);
    assert.equal(session.opsNotification?.status, 'SENT');

    const repeatedAnalysis: ExpressBasicAnalysis = {
      ...analysis,
      fields: { ...baseFields, items: null, deliveryTime: null },
      reply: 'Thông tin đã được ghi nhận.',
    };
    const replayCall: ModelCall = async () => ({ value: repeatedAnalysis, detail: {} });
    await processExpressBasic(session, 'Tôi đã gửi thông tin rồi', replayCall, options);
    assert.equal(sent.length, 1);
  } finally {
    supplierState.dceOpsUserId = oldOpsUser;
    pricingState.activeStandardRoutes = oldRoutes;
  }
});
