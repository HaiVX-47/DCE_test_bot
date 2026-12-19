import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';
import { createQuoteWorkflowService, QUOTE_WORKFLOW_WAIT_MS } from '../src/chatbot/express-basic/quote-workflow/service';
import type { QuoteWorkflowState } from '../src/chatbot/express-basic/quote-workflow/types';
import type { ExpressBasicSession } from '../src/chatbot/express-basic/types';

function validSession(sessionId = 'quote-session'): ExpressBasicSession {
  const draft = createEmptyDraft();
  draft.pickup = '10 Đại Cồ Việt, Hà Nội';
  draft.destination = '20 Bạch Đằng, Đà Nẵng';
  draft.items = [{ id: 'cargo-1', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }];
  draft.deliveryTime = 'Sáng mai';
  return {
    sessionId, owner: { channel: 'ZALO', oaId: 'oa-test', customerId: 'customer-test', recipientUserId: 'customer-test', conversationSessionId: 'chat-test' },
    formSent: false, formToken: null, draftVersion: 1, status: 'ACTIVE', draft, history: [], quoteHistory: [],
    pendingUpdateIssues: [], quoteDelivery: {}, createdAt: 0, updatedAt: 0, validatedDeliveryTime: 'Sáng mai',
  };
}

function harness(initialNow = 1_000) {
  let now = initialNow;
  let humanTakenOver = false;
  let saved: QuoteWorkflowState[] = [];
  const sends: Array<{ userId: string; text: string }> = [];
  const service = createQuoteWorkflowService({
    store: { load: () => structuredClone(saved), save: (states) => { saved = structuredClone(states); } },
    now: () => now,
    listOps: async () => ['ops-1', 'bad-id', 'ops-1'],
    listSuppliers: async () => ['shared-id', 'supplier-2', 'shared-id'],
    send: async (userId, text) => {
      sends.push({ userId, text });
      return { success: userId !== 'bad-id' };
    },
    isHumanTakenOver: async () => humanTakenOver,
    isDraftValid: (state) => state.draft.pickup !== 'invalid' && state.draft.destination !== 'invalid' && Boolean(state.draft.items.length && state.draft.deliveryTime),
    createQuote: () => 'Báo giá hệ thống: 100.000 đồng',
  });
  return { service, sends, get now() { return now; }, setNow: (value: number) => { now = value; }, setHumanTakenOver: (value: boolean) => { humanTakenOver = value; }, get saved() { return saved; }, setSaved: (states: QuoteWorkflowState[]) => { saved = structuredClone(states); } };
}

test('requires complete fields, starts one Ops workflow, de-duplicates UIDs within a batch, and isolates send failures', async () => {
  const h = harness();
  const session = validSession();
  await h.service.updateDraft(session, [], false);
  assert.equal(h.service.get(session.sessionId), undefined);
  await h.service.updateDraft(session, [], true);
  const state = h.service.get(session.sessionId)!;
  assert.equal(state.status, 'WAITING_OPS');
  assert.equal(state.deadlineAt, h.now + QUOTE_WORKFLOW_WAIT_MS);
  assert.deepEqual(h.sends.map((sent) => sent.userId), ['ops-1', 'bad-id']);
  assert.ok(h.sends.every(({ text }) => text.includes('THÔNG TIN YÊU CẦU VẬN CHUYỂN')));
  assert.ok(h.sends.every(({ text }) => !/customer-test|Mã đơn|Báo giá hệ thống/u.test(text)));
  assert.deepEqual(state.lastBatchResult, { group: 'OPS', sentCount: 1, failedCount: 1 });
  await h.service.updateDraft(session, [], true);
  assert.equal(h.sends.length, 2);
});

test('runs OPS then SUPPLIER then one system quote at separate five-minute deadlines', async () => {
  const h = harness();
  const session = validSession();
  await h.service.updateDraft(session, [], true);
  const opsDeadline = h.service.get(session.sessionId)!.deadlineAt!;
  h.setNow(opsDeadline - 1);
  await h.service.runDue(opsDeadline - 1);
  assert.equal(h.sends.length, 2);
  h.setNow(opsDeadline);
  await h.service.runDue(opsDeadline);
  assert.equal(h.service.get(session.sessionId)?.status, 'WAITING_SUPPLIER');
  assert.deepEqual(h.sends.slice(2).map((sent) => sent.userId), ['shared-id', 'supplier-2']);
  assert.equal(h.service.get(session.sessionId)?.deadlineAt, opsDeadline + QUOTE_WORKFLOW_WAIT_MS);
  assert.equal(h.sends.filter((sent) => sent.userId === 'shared-id').length, 1);
  const supplierDeadline = h.service.get(session.sessionId)!.deadlineAt!;
  h.setNow(supplierDeadline - 1);
  await h.service.runDue(supplierDeadline - 1);
  assert.equal(h.sends.length, 4);
  h.setNow(supplierDeadline);
  await h.service.runDue(supplierDeadline);
  assert.equal(h.service.get(session.sessionId)?.status, 'SYSTEM_QUOTED');
  assert.match(h.sends.at(-1)!.text, /Báo giá hệ thống/u);
  await h.service.runDue(supplierDeadline + QUOTE_WORKFLOW_WAIT_MS * 2);
  assert.equal(h.sends.filter((sent) => /Báo giá hệ thống/u.test(sent.text)).length, 1);
});

test('customer shipping changes reset current phase; invalid drafts pause and valid drafts resume in that phase', async () => {
  const h = harness();
  const session = validSession();
  await h.service.updateDraft(session, [], true);
  const startDeadline = h.service.get(session.sessionId)!.deadlineAt!;
  h.setNow(startDeadline - 180_000);
  session.draftVersion++;
  session.draft.pickup = '11 phố Huế, Hà Nội';
  await h.service.updateDraft(session, ['pickup'], true);
  assert.equal(h.service.get(session.sessionId)?.deadlineAt, h.now + QUOTE_WORKFLOW_WAIT_MS);
  assert.deepEqual(h.sends.slice(-2).map((sent) => sent.userId), ['ops-1', 'bad-id']);

  const newOpsDeadline = h.service.get(session.sessionId)!.deadlineAt!;
  h.setNow(startDeadline);
  await h.service.runDue(startDeadline); // The old timer must not transition after the reset.
  assert.equal(h.service.get(session.sessionId)?.status, 'WAITING_OPS');
  assert.equal(h.sends.length, 4);
  h.setNow(newOpsDeadline);
  await h.service.runDue(newOpsDeadline);
  assert.equal(h.service.get(session.sessionId)?.status, 'WAITING_SUPPLIER');
  h.setNow(newOpsDeadline + 120_000);
  session.draftVersion++;
  session.draft.items[0].name = 'Bưu phẩm';
  await h.service.updateDraft(session, ['items'], true);
  assert.equal(h.service.get(session.sessionId)?.status, 'WAITING_SUPPLIER');
  assert.equal(h.service.get(session.sessionId)?.deadlineAt, h.now + QUOTE_WORKFLOW_WAIT_MS);
  assert.deepEqual(h.sends.slice(-2).map((sent) => sent.userId), ['shared-id', 'supplier-2']);

  session.draftVersion++;
  session.draft.destination = 'invalid';
  await h.service.updateDraft(session, ['destination'], false);
  assert.equal(h.service.get(session.sessionId)?.status, 'PAUSED');
  assert.equal(h.service.get(session.sessionId)?.resumeStatus, 'WAITING_SUPPLIER');
  assert.equal(h.service.get(session.sessionId)?.deadlineAt, null);
  session.draftVersion++;
  session.draft.destination = '20 Bạch Đằng, Đà Nẵng';
  await h.service.updateDraft(session, ['destination'], true);
  assert.equal(h.service.get(session.sessionId)?.status, 'WAITING_SUPPLIER');
});

test('unchanged data does not reset timer; recovery preserves deadline and attempted recipients', async () => {
  const h = harness();
  const session = validSession();
  await h.service.updateDraft(session, [], true);
  const deadline = h.service.get(session.sessionId)!.deadlineAt;
  await h.service.updateDraft(session, [], true);
  session.draftVersion++;
  session.draft.notes = 'Hàng dễ vỡ';
  await h.service.updateDraft(session, [], true);
  assert.equal(h.service.get(session.sessionId)?.deadlineAt, deadline);
  assert.equal(h.service.get(session.sessionId)?.draftVersion, session.draftVersion);
  const recovered = harness(h.now + 20_000);
  recovered.setSaved(h.saved);
  recovered.service.load();
  assert.equal(recovered.service.get(session.sessionId)?.deadlineAt, deadline);
  recovered.setNow(deadline! - 1);
  await recovered.service.runDue(deadline! - 1);
  assert.equal(recovered.sends.length, 0);
  recovered.setNow(deadline!);
  await recovered.service.runDue(deadline!);
  assert.equal(recovered.service.get(session.sessionId)?.status, 'WAITING_SUPPLIER');
});

test('a live shipping edit invalidates the old snapshot before the next stage can run', async () => {
  let now = 1_000;
  const session = validSession('quote-live-draft-check');
  let saved: QuoteWorkflowState[] = [];
  const sends: string[] = [];
  const service = createQuoteWorkflowService({
    store: { load: () => structuredClone(saved), save: (states) => { saved = structuredClone(states); } },
    now: () => now,
    listOps: async () => ['ops-1'], listSuppliers: async () => ['supplier-1'],
    send: async (userId) => { sends.push(userId); return { success: true }; },
    isHumanTakenOver: async () => false,
    isDraftValid: (state) => state.draft.pickup === session.draft.pickup
      && state.draft.destination === session.draft.destination
      && JSON.stringify(state.draft.items) === JSON.stringify(session.draft.items)
      && state.draft.deliveryTime === session.draft.deliveryTime,
    createQuote: () => 'system quote',
  });
  await service.updateDraft(session, [], true);
  const oldDeadline = service.get(session.sessionId)!.deadlineAt!;
  session.draftVersion++;
  session.draft.destination = '21 Bạch Đằng, Đà Nẵng';
  now = oldDeadline;
  await service.runDue(oldDeadline);
  assert.equal(service.get(session.sessionId)?.status, 'PAUSED');
  assert.deepEqual(sends, ['ops-1']);
  await service.updateDraft(session, ['destination'], true);
  assert.equal(service.get(session.sessionId)?.status, 'WAITING_OPS');
  assert.deepEqual(sends, ['ops-1', 'ops-1']);
});

test('a live cargo edit prevents system pricing from using the previous supplier snapshot', async () => {
  let now = 1_000;
  const session = validSession('quote-live-pricing-check');
  let saved: QuoteWorkflowState[] = [];
  const sends: string[] = [];
  let quoteCount = 0;
  const service = createQuoteWorkflowService({
    store: { load: () => structuredClone(saved), save: (states) => { saved = structuredClone(states); } },
    now: () => now,
    listOps: async () => ['ops-1'], listSuppliers: async () => ['supplier-1'],
    send: async (userId) => { sends.push(userId); return { success: true }; },
    isHumanTakenOver: async () => false,
    isDraftValid: (state) => state.draft.pickup === session.draft.pickup
      && state.draft.destination === session.draft.destination
      && JSON.stringify(state.draft.items) === JSON.stringify(session.draft.items)
      && state.draft.deliveryTime === session.draft.deliveryTime,
    createQuote: () => { quoteCount++; return 'system quote'; },
  });
  await service.updateDraft(session, [], true);
  const opsDeadline = service.get(session.sessionId)!.deadlineAt!;
  now = opsDeadline;
  await service.runDue(opsDeadline);
  const supplierDeadline = service.get(session.sessionId)!.deadlineAt!;
  session.draftVersion++;
  session.draft.items[0].weight = 8;
  now = supplierDeadline;
  await service.runDue(supplierDeadline);
  assert.equal(service.get(session.sessionId)?.status, 'PAUSED');
  assert.equal(quoteCount, 0);
  assert.deepEqual(sends, ['ops-1', 'supplier-1']);
});

test('human takeover cancels workflow and timeout cannot send the next stage or price', async () => {
  const h = harness();
  const session = validSession();
  await h.service.updateDraft(session, [], true);
  const deadline = h.service.get(session.sessionId)!.deadlineAt!;
  await h.service.cancel(session.sessionId);
  await h.service.runDue(deadline + QUOTE_WORKFLOW_WAIT_MS * 2);
  assert.equal(h.service.get(session.sessionId)?.status, 'CANCELLED');
  session.draftVersion++;
  session.draft.pickup = '21 Hàng Bài, Hà Nội';
  await h.service.updateDraft(session, ['pickup'], true);
  assert.equal(h.service.get(session.sessionId)?.status, 'CANCELLED');
  assert.deepEqual(h.sends.map((sent) => sent.userId), ['ops-1', 'bad-id']);
});

test('human takeover at either workflow stage cancels all later sends', async () => {
  for (const takeoverStage of ['WAITING_OPS', 'WAITING_SUPPLIER'] as const) {
    const h = harness();
    const session = validSession(`takeover-${takeoverStage}`);
    await h.service.updateDraft(session, [], true);
    if (takeoverStage === 'WAITING_SUPPLIER') {
      const opsDeadline = h.service.get(session.sessionId)!.deadlineAt!;
      h.setNow(opsDeadline);
      await h.service.runDue(opsDeadline);
      assert.equal(h.service.get(session.sessionId)?.status, 'WAITING_SUPPLIER');
    }
    h.setHumanTakenOver(true);
    const deadline = h.service.get(session.sessionId)!.deadlineAt!;
    h.setNow(deadline);
    await h.service.runDue(deadline);
    assert.equal(h.service.get(session.sessionId)?.status, 'CANCELLED');
    assert.equal(h.sends.some((sent) => /Báo giá hệ thống/u.test(sent.text)), false);
  }
});

test('concurrent unchanged turns create only one workflow and do not reset its timer', async () => {
  const h = harness();
  const session = validSession('quote-concurrent-turns');
  await Promise.all(Array.from({ length: 8 }, () => h.service.updateDraft(session, [], true)));
  assert.equal(h.service.list().length, 1);
  assert.equal(h.service.get(session.sessionId)?.status, 'WAITING_OPS');
  assert.equal(h.sends.length, 2);
});

test('invalid draft pauses at Ops and resumes there with a fresh five-minute deadline', async () => {
  const h = harness();
  const session = validSession('invalid-during-ops');
  await h.service.updateDraft(session, [], true);
  const oldDeadline = h.service.get(session.sessionId)!.deadlineAt!;
  h.setNow(oldDeadline - 60_000);
  session.draftVersion++;
  session.draft.destination = 'invalid';
  await h.service.updateDraft(session, ['destination'], false);
  assert.equal(h.service.get(session.sessionId)?.status, 'PAUSED');
  assert.equal(h.service.get(session.sessionId)?.resumeStatus, 'WAITING_OPS');
  h.setNow(oldDeadline + QUOTE_WORKFLOW_WAIT_MS);
  await h.service.runDue(h.now);
  assert.equal(h.service.get(session.sessionId)?.status, 'PAUSED');
  session.draftVersion++;
  session.draft.destination = '20 Bạch Đằng, Đà Nẵng';
  await h.service.updateDraft(session, ['destination'], true);
  assert.equal(h.service.get(session.sessionId)?.status, 'WAITING_OPS');
  assert.equal(h.service.get(session.sessionId)?.deadlineAt, h.now + QUOTE_WORKFLOW_WAIT_MS);
  assert.equal(h.sends.slice(-2)[0].userId, 'ops-1');
});

test('pricing failure uses a grounded unavailable reply and claims the one quote attempt', async () => {
  const h = harness();
  const session = validSession();
  const noPrice = createQuoteWorkflowService({
    store: { load: () => [], save: (states) => { h.setSaved(states); } }, now: () => h.now,
    listOps: async () => [], listSuppliers: async () => [], send: async (userId, text) => { h.sends.push({ userId, text }); return { success: true }; },
    isHumanTakenOver: async () => false, isDraftValid: () => true, createQuote: () => '',
  });
  await noPrice.updateDraft(session, [], true);
  const opsDeadline = noPrice.get(session.sessionId)!.deadlineAt!;
  h.setNow(opsDeadline);
  await noPrice.runDue(opsDeadline);
  const supplierDeadline = noPrice.get(session.sessionId)!.deadlineAt!;
  h.setNow(supplierDeadline);
  await noPrice.runDue(supplierDeadline);
  assert.match(h.sends.at(-1)!.text, /chưa có báo giá phù hợp/u);
  await noPrice.runDue(supplierDeadline + QUOTE_WORKFLOW_WAIT_MS * 3);
  assert.equal(h.sends.filter((sent) => /chưa có báo giá phù hợp/u.test(sent.text)).length, 1);
});
