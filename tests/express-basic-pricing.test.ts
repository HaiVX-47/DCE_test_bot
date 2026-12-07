import './setup';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import test from 'node:test';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { createEmptyDraft, updateDraft, rememberPendingUpdateIssues } from '../src/chatbot/express-basic/draft';
import { clearExpressBasicSessionsForTests, getOrCreateSession, getOrCreateZaloSession, withSessionLock } from '../src/chatbot/express-basic/session';
import { getCurrentValidation, getValidCurrentQuote, maybeGenerateQuote } from '../src/chatbot/express-basic/pricing/service';
import { adaptExpressDraftToPricing } from '../src/chatbot/express-basic/pricing/adapter';
import { pricingState } from '../src/modules/pricing/state';
import type { ExpressBasicAnalysis, ExpressBasicSession } from '../src/chatbot/express-basic/types';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { formsRouter } from '../src/modules/forms/routes';
import { deliverFormQuoteLocked } from '../src/chatbot/express-basic/delivery';
import { zaloUserSessions } from '../src/chatbot/conversation/state';

const fullDraft = (weights: Array<{ weight: number | null; weightUnit: 'kg' | 'g'; quantity?: number; dimensions?: { length: number; width: number; height: number } | null }>) => ({
  pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
  destination: '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
  deliveryTime: 'Chiều mai khoảng 14h',
  notes: '',
  items: weights.map((item, index) => ({ id: `cargo-${index + 1}`, name: index ? 'Thùng sách' : 'Hồ sơ', quantity: item.quantity ?? 1, weight: item.weight, weightUnit: item.weightUnit, dimensions: item.dimensions ?? null })),
});

function readySession(id: string): ExpressBasicSession {
  const session = getOrCreateSession(id);
  const result = updateDraft(session, fullDraft([{ weight: 1, weightUnit: 'kg' }]), 'FORM');
  assert.equal(result.validation.status, 'VALID');
  session.lastValidation = result.validation;
  return session;
}

async function withFormsServer(run: (base: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use(formsRouter);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

const analysis = (intent: ExpressBasicAnalysis['intent'], reply = ''): ExpressBasicAnalysis => ({ intent, matchedIntents: [intent], reason: 'mock test', reply, spamAssessment: { isSpam: false, reason: 'valid test message' } });

test('incomplete draft is not priced', () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('quote-incomplete');
  const result = maybeGenerateQuote(session, { source: 'CHAT' });
  assert.equal(result.quote, null);
  assert.equal(result.created, false);
  assert.ok(['DRAFT_INCOMPLETE', 'PENDING_UPDATE'].includes(result.traceSteps[0].reason || ''));
  clearExpressBasicSessionsForTests();
});

test('complete draft creates quote version 1 with only customer-facing fields', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-first');
  const result = maybeGenerateQuote(session, { source: 'CHAT' });
  assert.equal(result.quote?.quoteVersion, 1);
  assert.equal(result.quote?.status, 'SUCCESS');
  assert.equal(result.quote?.source, 'CHAT');
  assert.equal(result.quote?.services[0].routeCode, 'HN-HP-ROAD');
  assert.ok(result.quote?.reply.includes('156.000'));
  assert.doesNotMatch(JSON.stringify(result.quote), /baseCostVnd|marginPercent|marginAmountVnd|negotiatedQuote/u);
  assert.ok(result.traceSteps.some((step) => step.node === 'pricing_calculation'));
  clearExpressBasicSessionsForTests();
});

test('a valid data edit generates the next quote version', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-edited');
  const first = maybeGenerateQuote(session, { source: 'FORM' });
  updateDraft(session, { items: [{ id: 'cargo-1', weight: 6, weightUnit: 'kg' }] }, 'FORM');
  const second = maybeGenerateQuote(session, { source: 'FORM', changedFields: ['items[cargo-1].weight'] });
  assert.equal(first.quote?.quoteVersion, 1);
  assert.equal(second.quote?.quoteVersion, 2);
  assert.equal(second.quote?.status, 'SUCCESS');
  assert.deepEqual(second.quote?.changedFields, ['items[cargo-1].weight']);
  clearExpressBasicSessionsForTests();
});

test('ADD of another cargo item preserves the existing item and automatically reprices the complete draft', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-add-item');
  session.draft.items = [{ id: 'fruit-5kg', name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null }];
  session.draftVersion += 1;
  const first = maybeGenerateQuote(session, { source: 'CHAT' });
  assert.equal(first.quote?.quoteVersion, 1);
  const startingVersion = session.draftVersion;
  const call: ModelCall = async (_system, input) => {
    if ((input as any).message !== undefined) {
      return { value: analysis('PROVIDE_INFO'), detail: { model: 'mock-gemini' } };
    }
    return {
      value: {
        status: 'DONE',
        fields: {
          pickup: null, destination: null,
          items: [{ operationId: 'add-clothes', operation: 'ADD', id: null, name: 'Quần áo', quantity: 1, weight: 10, weightUnit: 'kg', dimensions: null }],
          deliveryTime: null, notes: null,
        },
        unresolvedFields: [],
      },
      detail: { model: 'mock-gemini' },
    };
  };
  const response = await processExpressBasic(session, 'Mình muốn thêm 10 cân quần áo', call);
  assert.equal(response.draftVersion, startingVersion + 1);
  assert.deepEqual(response.draft.items.map(({ name, weight, weightUnit }) => ({ name, weight, weightUnit })), [
    { name: 'Hoa quả', weight: 5, weightUnit: 'kg' },
    { name: 'Quần áo', weight: 10, weightUnit: 'kg' },
  ]);
  assert.equal(response.draft.items.reduce((sum, item) => sum + (item.weight === null ? 0 : item.weightUnit === 'g' ? item.weight / 1000 : item.weight), 0), 15);
  assert.equal(response.quoteVersion, 2);
  assert.equal(response.quote?.status, 'SUCCESS');
  assert.ok(response.aiTrace?.steps.some((step) => step.node === 'pricing_calculation' && step.reason === 'PRICING_ENGINE_SUCCESS'));
  assert.ok(response.aiTrace?.steps.some((step) => step.node === 'quote_history_update' && (step.detail as any).quoteVersion === 2));
  clearExpressBasicSessionsForTests();
});

test('quantity-only draft change increments version and passes group total weight to pricing exactly once', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quantity-pricing-adapter');
  updateDraft(session, {
    pickup: session.draft.pickup,
    destination: session.draft.destination,
    deliveryTime: session.draft.deliveryTime,
    items: [{ id: 'cargo-1', name: 'Ô mai', quantity: 7, weight: 11, weightUnit: 'kg', dimensions: null }],
  }, 'FORM');
  const beforeVersion = session.draftVersion;
  const changed = updateDraft(session, { items: [{ id: 'cargo-1', quantity: 8 }] }, 'FORM');
  assert.equal(changed.versionAfter, beforeVersion + 1);
  assert.deepEqual(changed.changedFields, ['items[cargo-1].quantity']);
  const adapted = adaptExpressDraftToPricing(session.draft);
  assert.equal(adapted.ok, true);
  if (adapted.ok) {
    assert.equal(adapted.shippingInfo.cargo.weightKg, 88);
    assert.equal(adapted.shippingInfo.cargo.items?.[0].weight, '88 kg');
  }
  const unchanged = updateDraft(session, { items: [{ id: 'cargo-1', quantity: 8 }] }, 'FORM');
  assert.equal(unchanged.versionAfter, changed.versionAfter);
  assert.deepEqual(unchanged.changedFields, []);
  const dims = adaptExpressDraftToPricing({ ...session.draft, items: [{ ...session.draft.items[0], quantity: 2, dimensions: { length: 30, width: 20, height: 10 } }] });
  assert.deepEqual(dims, { ok: false, reason: 'LEGACY_ENGINE_CANNOT_REPRESENT_MULTIPLE_PACKAGE_DIMENSIONS' });
  clearExpressBasicSessionsForTests();
});

test('six-turn item operation regression batches mixed changes and answers total weight without another quote', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('item-operation-six-turn-regression');
  const turns = [
    'Gửi 5kg hoa quả. Lấy tại 293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội; giao tại 123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng. Lấy chiều mai khoảng 14h.',
    'Mình muốn thêm 10 cân quần áo',
    'Hoa quả đổi thành 7kg',
    'Bỏ quần áo, thêm 500g giấy',
    'Giấy đổi thành 2kg',
    'Tổng khối lượng tôi đang gửi bao nhiêu cân?',
  ];
  const expectedWeights = [5, 15, 17, 7.5, 9];
  const operations: Array<Array<{ operation: 'ADD' | 'UPDATE' | 'REMOVE'; name: string; weight?: number; weightUnit?: 'kg' | 'g'; target?: string }>> = [
    [{ operation: 'ADD', name: 'Hoa quả', weight: 5, weightUnit: 'kg' }],
    [{ operation: 'ADD', name: 'Quần áo', weight: 10, weightUnit: 'kg' }],
    [{ operation: 'UPDATE', name: 'Hoa quả', target: 'Hoa quả', weight: 7, weightUnit: 'kg' }],
    [{ operation: 'REMOVE', name: 'Quần áo', target: 'Quần áo' }, { operation: 'ADD', name: 'Giấy', weight: 500, weightUnit: 'g' }],
    [{ operation: 'UPDATE', name: 'Giấy', target: 'Giấy', weight: 2, weightUnit: 'kg' }],
  ];
  for (let index = 0; index < turns.length; index++) {
    const turnIndex = index;
    const call: ModelCall = async (_system, input) => {
      if (typeof (input as any).address === 'string') return { value: { address: (input as any).address }, detail: { model: 'mock-gemini' } };
      if ((input as any).message !== undefined) {
        return { value: analysis(turnIndex === 5 ? 'INQUIRY' : 'PROVIDE_INFO', turnIndex === 5 ? 'Tổng khối lượng hiện tại là 9 kg.' : ''), detail: { model: 'mock-gemini' } };
      }
      if ((input as any).mode !== 'EXTRACT') throw new Error('Regression case should not need repair or another model round.');
      if (turnIndex === 5) throw new Error('Weight inquiry must not invoke information extraction.');
      const items = operations[turnIndex].map((operation, opIndex) => {
        const target = operation.target ? session.draft.items.find((item) => item.name === operation.target) : undefined;
        return {
          operationId: `turn-${turnIndex + 1}-operation-${opIndex + 1}`,
          operation: operation.operation,
          id: operation.operation === 'ADD' ? null : target?.id ?? null,
          name: operation.name,
          quantity: operation.operation === 'ADD' ? 1 : null,
          weight: operation.weight ?? null,
          weightUnit: operation.weightUnit ?? null,
          dimensions: null,
        };
      });
      const fields = turnIndex === 0
        ? { pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội', destination: '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng', deliveryTime: 'Chiều mai khoảng 14h', notes: null, items }
        : { pickup: null, destination: null, deliveryTime: null, notes: null, items };
      return { value: { status: 'DONE', fields, unresolvedFields: [] }, detail: { model: 'mock-gemini' } };
    };
    const beforeQuoteCount = session.quoteHistory.length;
    const beforeVersion = session.draftVersion;
    const result = await processExpressBasic(session, turns[index], call);
    if (index < 5) {
      assert.equal(result.draftVersion, beforeVersion + 1, `turn ${index + 1} should apply one atomic draft update`);
      assert.equal(session.quoteHistory.length, beforeQuoteCount + 1, `turn ${index + 1} should create exactly one quote`);
      assert.equal(result.quoteVersion, index + 1);
      assert.equal(result.quote?.source, 'CHAT');
      const total = session.draft.items.reduce((sum, item) => sum + (item.weight === null ? 0 : item.weightUnit === 'g' ? item.weight / 1000 : item.weight) * (item.quantity ?? 0), 0);
      assert.equal(total, expectedWeights[index]);
    } else {
      assert.match(result.reply, /9 kg/u);
      assert.equal(result.quoteVersion, undefined);
      assert.equal(result.quote, undefined);
      assert.equal(result.draftVersion, beforeVersion);
      assert.equal(session.quoteHistory.length, beforeQuoteCount);
    }
  }
  assert.deepEqual(session.draft.items.map(({ name, weight, weightUnit }) => ({ name, weight, weightUnit })), [
    { name: 'Hoa quả', weight: 7, weightUnit: 'kg' },
    { name: 'Giấy', weight: 2, weightUnit: 'kg' },
  ]);
  assert.deepEqual(session.quoteHistory.map((quote) => quote.quoteVersion), [1, 2, 3, 4, 5]);
  assert.equal(session.quoteHistory.filter((quote) => quote.source === 'CHAT').length, 5);
  clearExpressBasicSessionsForTests();
});

test('new quote version states price unchanged when edited weight remains in the same tier', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-unchanged');
  const first = maybeGenerateQuote(session, { source: 'FORM' });
  updateDraft(session, { items: [{ id: 'cargo-1', weight: 2, weightUnit: 'kg' }] }, 'FORM');
  const second = maybeGenerateQuote(session, { source: 'FORM' });
  assert.equal(second.quote?.quoteVersion, 2);
  assert.equal(second.quote?.services[0].customerQuoteVnd, first.quote?.services[0].customerQuoteVnd);
  assert.match(second.quote?.reply || '', /giá dự kiến vẫn giữ nguyên/iu);
  clearExpressBasicSessionsForTests();
});

test('unchanged draft reuses current quote and an explicit refresh creates a new version', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-repeat');
  const first = maybeGenerateQuote(session, { source: 'CHAT' });
  const repeated = maybeGenerateQuote(session, { source: 'CHAT' });
  const refreshed = maybeGenerateQuote(session, { source: 'CHAT', forceRefresh: true });
  assert.equal(first.quote?.quoteVersion, 1);
  assert.equal(repeated.created, false);
  assert.equal(repeated.quote?.quoteVersion, 1);
  assert.equal(refreshed.quote?.quoteVersion, 2);
  clearExpressBasicSessionsForTests();
});

test('pending invalid edit blocks current quote and never reuses the preceding price', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-invalid-edit');
  const previous = maybeGenerateQuote(session, { source: 'CHAT' }).quote;
  updateDraft(session, { items: [{ operationId: 'update-cargo', operation: 'UPDATE', id: 'cargo-1', weight: -4, weightUnit: 'kg' }] }, 'CHAT');
  rememberPendingUpdateIssues(session, [{ field: 'items[cargo-1].weight', code: 'INVALID_WEIGHT', message: 'Cân nặng không hợp lệ.' }]);
  assert.equal(getCurrentValidation(session).status, 'NEED_CLARIFICATION');
  assert.equal(getValidCurrentQuote(session), null);
  const result = maybeGenerateQuote(session, { source: 'CHAT' });
  assert.equal(result.quote, null);
  assert.equal(session.quoteHistory.at(-1)?.quoteVersion, previous?.quoteVersion);
  clearExpressBasicSessionsForTests();
});

test('INQUIRY receives no stale quote after a failed change and Gemini gets current validation', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-inquiry-invalid');
  maybeGenerateQuote(session, { source: 'CHAT' });
  rememberPendingUpdateIssues(session, [{ field: 'items[cargo-1].weight', code: 'INVALID_WEIGHT', message: 'Cân nặng không hợp lệ.' }]);
  let inputSeen: any;
  const call: ModelCall = async (_system, input) => {
    inputSeen = input;
    return { value: analysis('INQUIRY', 'Đơn đang thiếu cân nặng hợp lệ.'), detail: {} };
  };
  const response = await processExpressBasic(session, 'Tôi còn thiếu thông tin gì?', call);
  assert.equal(inputSeen.currentQuote, null);
  assert.ok(inputSeen.currentValidation.rejected.some((issue: any) => issue.code === 'INVALID_WEIGHT'));
  assert.equal(response.reply, 'Đơn đang thiếu cân nặng hợp lệ.');
  clearExpressBasicSessionsForTests();
});

test('Form patch that completes draft calculates once and returns a quote for the form UI', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('quote-form-patch');
  session.formSent = true;
  const { ensureFormToken } = await import('../src/chatbot/express-basic/session');
  const token = ensureFormToken(session);
  await withFormsServer(async (base) => {
    const response = await fetch(`${base}/api/forms/express/session/${token}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 0, patch: fullDraft([{ weight: 1, weightUnit: 'kg' }]) }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.quoteVersion, 1);
    assert.equal(body.quote.status, 'SUCCESS');
    assert.equal(body.quote.source, 'FORM');
    assert.equal(body.quoteHistory.length, 1);
    assert.equal(session.quoteHistory.length, 1);
    assert.doesNotMatch(JSON.stringify(body.quote), /draftSnapshot|pricingContextHash|marginPercent|baseCostVnd/u);
  });
  clearExpressBasicSessionsForTests();
});

test('Form quote is suppressed and never backfilled when its Zalo conversation is paused', async () => {
  clearExpressBasicSessionsForTests();
  const owner = { channel: 'ZALO' as const, oaId: 'oa-form-pause', customerId: 'form-pause-customer', recipientUserId: 'form-pause-customer', conversationSessionId: 'form-pause-chat' };
  const session = getOrCreateZaloSession(owner, [owner.customerId]).session;
  const draftResult = updateDraft(session, fullDraft([{ weight: 1, weightUnit: 'kg' }]), 'FORM');
  assert.equal(draftResult.validation.status, 'VALID');
  const quote = maybeGenerateQuote(session, { source: 'FORM' }).quote;
  assert.ok(quote);
  zaloUserSessions.set(owner.customerId, {
    sessionId: owner.conversationSessionId,
    canonicalCustomerId: owner.customerId,
    sessionStartedAt: Date.now(),
    history: [],
    currentInfo: {},
    lastActive: Date.now(),
    consecutiveSpamCount: 3,
    customerMessageCount: 3,
    isPaused: true,
    pauseReason: 'SPAM_THRESHOLD',
    pausedAt: new Date().toISOString(),
    processedCustomerMessageIds: [],
  });
  try {
    const result = await deliverFormQuoteLocked(session, quote.quoteVersion);
    assert.equal(result.status, 'SUPPRESSED');
    assert.equal(session.quoteDelivery[String(quote.quoteVersion)], 'SUPPRESSED');
  } finally {
    zaloUserSessions.delete(owner.customerId);
    clearExpressBasicSessionsForTests();
  }
});

test('concurrent source updates serialize and do not duplicate an identical quote', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-concurrent');
  const outcomes = await Promise.all([
    withSessionLock(session.sessionId, () => maybeGenerateQuote(session, { source: 'CHAT' })),
    withSessionLock(session.sessionId, () => maybeGenerateQuote(session, { source: 'FORM' })),
  ]);
  assert.equal(session.quoteHistory.length, 1);
  assert.equal(outcomes.filter((outcome) => outcome.created).length, 1);
  clearExpressBasicSessionsForTests();
});

test('multiple weights in kg and g are aggregated safely; multi-item sizes are unavailable', () => {
  const weightedDraft = fullDraft([{ weight: 1, weightUnit: 'kg' }, { weight: 500, weightUnit: 'g' }]);
  const weighted = adaptExpressDraftToPricing(weightedDraft);
  assert.equal(weighted.ok, true);
  if (weighted.ok) assert.equal(weighted.shippingInfo.cargo.weightKg, 1.5);

  const sizedDraft = fullDraft([
    { weight: 1, weightUnit: 'kg', dimensions: { length: 10, width: 10, height: 10 } },
    { weight: 2, weightUnit: 'kg', dimensions: { length: 20, width: 20, height: 20 } },
  ]);
  const sized = adaptExpressDraftToPricing(sizedDraft);
  assert.equal(sized.ok, false);
  if (!sized.ok) assert.equal(sized.reason, 'LEGACY_ENGINE_SUPPORTS_ONE_SHARED_DIMENSIONS_TUPLE');
});

test('one item with dimensions and no weight is priced by the legacy volumetric calculation', () => {
  const draft = fullDraft([{ weight: null, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: 15 } }]);
  const adapted = adaptExpressDraftToPricing(draft);
  assert.equal(adapted.ok, true);
  if (adapted.ok) {
    assert.equal(adapted.shippingInfo.cargo.weightKg, null);
    assert.deepEqual(adapted.shippingInfo.cargo.dimensions, { length: 30, width: 20, height: 15, raw: '30 x 20 x 15 cm' });
  }
});

test('INQUIRY uses Gemini reply without recreating or replaying the quote', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-price-inquiry');
  const quote = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
  const draftBefore = structuredClone(session.draft);
  const versionBefore = session.draftVersion;
  const quotesBefore = structuredClone(session.quoteHistory);
  const deliveryBefore = structuredClone(session.quoteDelivery);
  const geminiReply = 'Dạ, đây là mức giá dự kiến hiện tại ạ.';
  let calls = 0;
  const call: ModelCall = async (_system, input) => {
    calls++;
    assert.equal((input as any).currentQuote.quoteVersion, quote.quoteVersion);
    return { value: analysis('INQUIRY', geminiReply), detail: {} };
  };
  const response = await processExpressBasic(session, 'Báo giá hiện tại bao nhiêu?', call);
  assert.equal(response.intent, 'INQUIRY');
  assert.equal(response.reply, geminiReply);
  assert.equal(response.aiTrace?.replySource, 'GEMINI');
  assert.equal(calls, 1);
  assert.equal(response.quoteVersion, undefined);
  assert.equal(session.draftVersion, versionBefore);
  assert.deepEqual(session.draft, draftBefore);
  assert.deepEqual(session.quoteHistory, quotesBefore);
  assert.deepEqual(session.quoteDelivery, deliveryBefore);
  assert.ok(!response.aiTrace?.steps.some((step) => step.node === 'pricing_calculation' || step.node === 'quote_history_update'));
  assert.equal(session.quoteHistory.length, 1);
  clearExpressBasicSessionsForTests();
});

test('Gemini receives only the last five quote records without truncating session history', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-context-limit');
  for (let index = 0; index < 7; index++) {
    maybeGenerateQuote(session, { source: 'CHAT', forceRefresh: true });
  }
  assert.equal(session.quoteHistory.length, 7);

  const call: ModelCall = async (_system, input) => {
    const context = input as any;
    assert.equal(context.quoteHistory.length, 5);
    assert.deepEqual(context.quoteHistory.map((quote: any) => quote.quoteVersion), [3, 4, 5, 6, 7]);
    return { value: analysis('INQUIRY', 'Dạ, em xin giải thích về các báo giá ạ.'), detail: {} };
  };
  await processExpressBasic(session, 'Tại sao giá lại thay đổi?', call);
  assert.equal(session.quoteHistory.length, 7);
  clearExpressBasicSessionsForTests();
});

test('expired current quote is null in Gemini context; INQUIRY does not refresh pricing', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-inquiry-expired');
  const quote = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
  quote.expiresAt = Date.now() - 1;
  const quoteCountBefore = session.quoteHistory.length;
  let calls = 0;
  const call: ModelCall = async (_system, input) => {
    calls++;
    assert.equal((input as any).currentQuote, null);
    assert.equal((input as any).quoteHistory.at(-1).quoteVersion, quote.quoteVersion);
    return { value: analysis('INQUIRY', 'Dạ, hiện em chưa có báo giá còn hiệu lực để xác nhận ạ.'), detail: {} };
  };
  const response = await processExpressBasic(session, 'Giá hiện tại bao nhiêu?', call);
  assert.equal(response.reply, 'Dạ, hiện em chưa có báo giá còn hiệu lực để xác nhận ạ.');
  assert.equal(response.quoteVersion, undefined);
  assert.equal(calls, 1);
  assert.equal(session.quoteHistory.length, quoteCountBefore);
  assert.ok(!response.aiTrace?.steps.some((step) => step.node === 'pricing_calculation'));
  clearExpressBasicSessionsForTests();
});

test('unpriced route is recorded without inventing price and active route changes invalidate current quote', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-route-state');
  const originalRoutes = structuredClone(pricingState.activeStandardRoutes);
  try {
    session.draft.destination = '12 đường Mậu Thân, Phường Xuân Khánh, Quận Ninh Kiều, Cần Thơ';
    session.draftVersion++;
    const unavailable = maybeGenerateQuote(session, { source: 'CHAT' });
    assert.equal(unavailable.quote?.status, 'UNAVAILABLE');
    assert.equal(unavailable.quote?.services.length, 0);
    session.draft.destination = fullDraft([{ weight: 1, weightUnit: 'kg' }]).destination;
    session.draftVersion++;
    const first = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
    const route = pricingState.activeStandardRoutes.find((item) => item.routeCode === 'HN-HP-ROAD')!;
    route.tiers[0].baseCostVnd += 10_000;
    assert.equal(getValidCurrentQuote(session), null);
    const refreshed = maybeGenerateQuote(session, { source: 'CHAT' });
    assert.equal(refreshed.quote?.quoteVersion, first.quoteVersion + 1);
    assert.ok(refreshed.quote!.services[0].customerQuoteVnd > first.services[0].customerQuoteVnd);
  } finally {
    pricingState.activeStandardRoutes = originalRoutes;
    clearExpressBasicSessionsForTests();
  }
});

test('Phase 2 after complete chat extraction calls only intent and extraction, not another Gemini quote call', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('quote-no-gemini-phase2');
  const fields = fullDraft([{ weight: 1, weightUnit: 'kg' }]);
  let calls = 0;
  const call: ModelCall = async (_system, input) => {
    calls++;
    if ((input as any).message) return { value: analysis('PROVIDE_INFO'), detail: {} };
    if ((input as any).mode === 'EXTRACT') return { value: { status: 'DONE', fields: { pickup: fields.pickup, destination: fields.destination, items: fields.items.map((item, index) => ({ operationId: `add-${index}`, operation: 'ADD', id: null, name: item.name, quantity: 1, weight: item.weight, weightUnit: item.weightUnit, dimensions: item.dimensions })), deliveryTime: fields.deliveryTime, notes: '' }, unresolvedFields: [] }, detail: {} };
    throw new Error('Phase 2 must not call Gemini.');
  };
  const response = await processExpressBasic(session, 'Gửi 1kg hồ sơ từ Hà Nội đến Hải Phòng chiều mai', call);
  assert.equal(response.validation?.status, 'VALID');
  assert.equal(response.quoteVersion, 1);
  assert.equal(response.quote?.status, 'SUCCESS');
  assert.equal(calls, 2);
  assert.equal(session.quoteHistory.length, 1);
  assert.equal(session.history.filter((entry) => entry.role === 'model').length, 1);
  clearExpressBasicSessionsForTests();
});

test('resetting a session resets its quote history', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-reset');
  maybeGenerateQuote(session, { source: 'CHAT' });
  assert.equal(session.quoteHistory.length, 1);
  clearExpressBasicSessionsForTests();
  assert.equal(getOrCreateSession('quote-reset').quoteHistory.length, 0);
});
