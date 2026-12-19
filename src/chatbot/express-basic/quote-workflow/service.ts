import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../../../config/paths';
import { databaseState } from '../../../database/connection';
import { listOpsAccounts } from '../../../modules/supplier/ops-registration';
import { listSupplierAccounts } from '../../../modules/supplier/supplier-registration';
import { sendChatbotReply, sendOpsShippingNotice } from '../../../modules/zalo/messaging/notifications/chatbot';
import { getHumanPauseUntil } from '../../conversation/handover/pause';
import { inMemoryCustomers } from '../../../modules/customer/state';
import { findExistingConversationSession } from '../../conversation/service';
import { getCurrentValidation, maybeGenerateQuote } from '../pricing/service';
import { getSession, withSessionLock } from '../session';
import { setFlowStage } from '../flow';
import { saveSessionsCache } from '../../conversation/service';
import type { ExpressBasicSession } from '../types';
import type { ExpressBasicDraft, ExpressSessionOwner } from '../types';
import type { QuoteRecord } from '../pricing/types';
import type { QuoteWorkflowPhase, QuoteWorkflowRecipientGroup, QuoteWorkflowState } from './types';

export const QUOTE_WORKFLOW_WAIT_MS = 5 * 60 * 1000;
type WorkflowStore = { load: () => QuoteWorkflowState[]; save: (states: QuoteWorkflowState[]) => void };
type WorkflowDependencies = {
  store: WorkflowStore;
  now: () => number;
  listOps: () => Promise<string[]>;
  listSuppliers: () => Promise<string[]>;
  send: (userId: string, text: string, purpose: 'BUSINESS_NOTIFICATION' | 'AI_REPLY') => Promise<{ success: boolean }>;
  isHumanTakenOver: (state: QuoteWorkflowState) => Promise<boolean>;
  isDraftValid: (state: QuoteWorkflowState) => boolean;
  createQuote: (state: QuoteWorkflowState) => string | { reply: string; quote?: QuoteRecord };
};

function workflowFilePath() {
  return process.env.EXPRESS_BASIC_QUOTE_WORKFLOW_FILE?.trim()
    || path.join(ROOT_DIR, '.express_basic_quote_workflows.json');
}

function createFileStore(file: string): WorkflowStore {
  return {
    load() {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(parsed) ? parsed as QuoteWorkflowState[] : [];
      } catch { return []; }
    },
    save(states) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(states), { mode: 0o600 });
      fs.chmodSync(temp, 0o600);
      fs.renameSync(temp, file);
      fs.chmodSync(file, 0o600);
    },
  };
}

function shippingMessage(state: QuoteWorkflowState): string {
  const items = state.draft.items.map((item) => {
    const quantity = typeof item.quantity === 'number' && item.quantity > 1 ? `${item.quantity} × ` : '';
    const weight = typeof item.weight === 'number' && item.weightUnit ? ` — ${item.weight} ${item.weightUnit}` : '';
    const dimensions = item.dimensions && [item.dimensions.length, item.dimensions.width, item.dimensions.height].every((n) => typeof n === 'number' && n > 0)
      ? ` (${item.dimensions.length} × ${item.dimensions.width} × ${item.dimensions.height} cm)` : '';
    return `• ${quantity}${item.name}${weight}${dimensions}`;
  }).join('\n');
  return [
    'THÔNG TIN YÊU CẦU VẬN CHUYỂN',
    '',
    `- Địa chỉ lấy hàng: ${state.draft.pickup}`,
    `- Địa chỉ giao hàng: ${state.draft.destination}`,
    `- Hàng hóa: ${items}`,
    `- Thời gian giao nhận: ${state.draft.deliveryTime}`,
  ].join('\n');
}

function makeSession(state: QuoteWorkflowState): ExpressBasicSession {
  const current = getSession(state.sessionId);
  if (current) return structuredClone(current);
  return {
    sessionId: state.sessionId, owner: state.owner, formSent: false, formToken: null,
    draftVersion: state.draftVersion, status: 'ACTIVE', draft: structuredClone(state.draft),
    history: [], quoteHistory: [], pendingUpdateIssues: [], quoteDelivery: {},
    validatedDeliveryTime: state.validatedDeliveryTime, createdAt: state.updatedAt, updatedAt: state.updatedAt,
  };
}

async function applyDeliveredQuote(state: QuoteWorkflowState): Promise<void> {
  const quote = state.quoteRecord;
  if (!quote || quote.status !== 'SUCCESS' || state.customerDeliveryStatus !== 'SENT') return;
  await withSessionLock(state.sessionId, () => {
    const session = getSession(state.sessionId);
    if (!session || session.status !== 'ACTIVE') return;
    const quoteStillMatches = quote.draftSnapshot.pickup === session.draft.pickup
      && quote.draftSnapshot.destination === session.draft.destination
      && JSON.stringify(quote.draftSnapshot.items) === JSON.stringify(session.draft.items)
      && quote.draftSnapshot.deliveryTime === session.draft.deliveryTime;
    if (!quoteStillMatches) return;
    const deliveredQuote = { ...structuredClone(quote), draftVersion: session.draftVersion, draftSnapshot: structuredClone(session.draft) };
    if (!session.quoteHistory.some((entry) => entry.quoteVersion === quote.quoteVersion)) session.quoteHistory.push(deliveredQuote);
    session.quoteDelivery[String(quote.quoteVersion)] = 'SENT';
    session.flow ||= { stage: 'COLLECTING_SHIPPING', confirmationVersion: null, confirmedShippingVersion: null, acceptedQuoteVersion: null };
    session.flow.confirmationVersion = session.draftVersion;
    session.flow.confirmedShippingVersion = session.draftVersion;
    session.flow.acceptedQuoteVersion = null;
    setFlowStage(session, 'WAITING_PRICE_ACCEPTANCE');
    session.updatedAt = Date.now();
    saveSessionsCache();
  });
}

function currentChangedFields(before: ExpressBasicDraft, after: ExpressBasicDraft): string[] {
  const changed: string[] = [];
  for (const field of ['pickup', 'destination', 'items', 'deliveryTime'] as const) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) changed.push(field);
  }
  return changed;
}

export function createQuoteWorkflowService(dependencies: WorkflowDependencies) {
  const states = new Map<string, QuoteWorkflowState>();
  const locks = new Map<string, Promise<void>>();
  let timer: ReturnType<typeof setInterval> | undefined;

  const persist = () => dependencies.store.save([...states.values()]);
  const withLock = async <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
    const prior = locks.get(sessionId) || Promise.resolve();
    let release!: () => void;
    const marker = new Promise<void>((resolve) => { release = resolve; });
    locks.set(sessionId, marker);
    await prior;
    try { return await task(); }
    finally { release(); if (locks.get(sessionId) === marker) locks.delete(sessionId); }
  };

  const active = (state: QuoteWorkflowState) => states.get(state.sessionId) === state &&
    (state.status === 'WAITING_OPS' || state.status === 'WAITING_SUPPLIER');

  async function sendGroup(state: QuoteWorkflowState, group: QuoteWorkflowRecipientGroup): Promise<void> {
    if (active(state) && !dependencies.isDraftValid(state)) {
      state.resumeStatus = state.status === 'WAITING_SUPPLIER' ? 'WAITING_SUPPLIER' : 'WAITING_OPS';
      state.status = 'PAUSED';
      state.deadlineAt = null;
      state.updatedAt = dependencies.now();
      persist();
      return;
    }
    if (!active(state) || await dependencies.isHumanTakenOver(state)) {
      if (active(state)) { state.status = 'CANCELLED'; state.deadlineAt = null; state.updatedAt = dependencies.now(); persist(); }
      return;
    }
    let recipients: string[] = [];
    let lookupFailed = false;
    try { recipients = group === 'OPS' ? await dependencies.listOps() : await dependencies.listSuppliers(); }
    catch { lookupFailed = true; }
    const distinct = [...new Set(recipients.map((id) => id.trim()).filter(Boolean))];
    const attempted = state.attemptedRecipients[group];
    let sentCount = 0;
    let failedCount = lookupFailed ? 1 : 0;
    const message = shippingMessage(state);
    for (const userId of distinct) {
      if (!active(state) || !dependencies.isDraftValid(state)) {
        if (active(state)) {
          state.resumeStatus = state.status === 'WAITING_SUPPLIER' ? 'WAITING_SUPPLIER' : 'WAITING_OPS';
          state.status = 'PAUSED';
          state.deadlineAt = null;
          state.updatedAt = dependencies.now();
          persist();
        }
        return;
      }
      if (!active(state) || await dependencies.isHumanTakenOver(state)) {
        if (active(state)) { state.status = 'CANCELLED'; state.deadlineAt = null; state.updatedAt = dependencies.now(); persist(); }
        return;
      }
      if (attempted.includes(userId)) continue;
      attempted.push(userId);
      state.updatedAt = dependencies.now();
      persist();
      try {
        if ((await dependencies.send(userId, message, 'BUSINESS_NOTIFICATION')).success) sentCount++;
        else failedCount++;
      } catch { failedCount++; }
    }
    state.lastBatchResult = { group, sentCount, failedCount };
    if (active(state)) state.deadlineAt = dependencies.now() + QUOTE_WORKFLOW_WAIT_MS;
    state.updatedAt = dependencies.now();
    persist();
  }

  async function begin(owner: Extract<ExpressSessionOwner, { channel: 'ZALO' }>, sessionId: string, draft: ExpressBasicDraft, draftVersion: number, validatedDeliveryTime?: string, generation = 1) {
    const now = dependencies.now();
    const state: QuoteWorkflowState = {
      sessionId, owner, status: 'WAITING_OPS', draft: structuredClone(draft), draftVersion,
      validatedDeliveryTime, deadlineAt: now + QUOTE_WORKFLOW_WAIT_MS, updatedAt: now,
      generation, batch: 1, attemptedRecipients: { OPS: [], SUPPLIER: [] }, quoteAttempted: false,
    };
    states.set(sessionId, state);
    persist();
    await sendGroup(state, 'OPS');
    return state;
  }

  async function updateDraft(session: ExpressBasicSession, _changedFields: string[], valid: boolean): Promise<void> {
    const owner = session.owner;
    if (owner.channel !== 'ZALO' || owner.mode === 'TEST' || session.status !== 'ACTIVE') return;
    await withLock(session.sessionId, async () => {
      let state = states.get(session.sessionId);
      if (!state) {
        if (valid) await begin(owner, session.sessionId, session.draft, session.draftVersion, session.validatedDeliveryTime);
        return;
      }
      if (state.status === 'CANCELLED') return;
      const phase: QuoteWorkflowPhase = state.status === 'PAUSED'
        ? state.resumeStatus || 'WAITING_OPS'
        : state.status === 'WAITING_SUPPLIER' ? 'WAITING_SUPPLIER' : 'WAITING_OPS';
      const priorDraft = state.draft;
      const actualChanged = currentChangedFields(priorDraft, session.draft);
      const isActive = state.status === 'WAITING_OPS' || state.status === 'WAITING_SUPPLIER';
      const validityChanged = (isActive && !valid) || (state.status === 'PAUSED' && valid);
      if (!actualChanged.length && !validityChanged) {
        if (state.draftVersion !== session.draftVersion) {
          state.draft = structuredClone(session.draft);
          state.draftVersion = session.draftVersion;
          state.validatedDeliveryTime = session.validatedDeliveryTime;
          state.updatedAt = dependencies.now();
          persist();
        }
        return;
      }
      state.draft = structuredClone(session.draft);
      state.draftVersion = session.draftVersion;
      state.validatedDeliveryTime = session.validatedDeliveryTime;
      state.updatedAt = dependencies.now();
      state.batch++;
      state.attemptedRecipients[phase === 'WAITING_OPS' ? 'OPS' : 'SUPPLIER'] = [];
      if (!valid) {
        state.resumeStatus = phase;
        state.status = 'PAUSED';
        state.deadlineAt = null;
        persist();
        return;
      }
      if (state.status === 'SYSTEM_QUOTED') {
        await begin(owner, session.sessionId, session.draft, session.draftVersion, session.validatedDeliveryTime, state.generation + 1);
        return;
      }
      state.status = phase;
      state.resumeStatus = undefined;
      state.deadlineAt = dependencies.now() + QUOTE_WORKFLOW_WAIT_MS;
      persist();
      await sendGroup(state, phase === 'WAITING_OPS' ? 'OPS' : 'SUPPLIER');
    });
  }

  async function cancel(sessionId: string): Promise<void> {
    await withLock(sessionId, async () => {
      const state = states.get(sessionId);
      if (!state || state.status === 'CANCELLED' || state.status === 'SYSTEM_QUOTED') return;
      state.status = 'CANCELLED';
      state.deadlineAt = null;
      state.updatedAt = dependencies.now();
      persist();
    });
  }

  async function finishSystemQuote(state: QuoteWorkflowState): Promise<void> {
    if (!active(state) || state.status !== 'WAITING_SUPPLIER' || state.quoteAttempted) return;
    if (await dependencies.isHumanTakenOver(state)) {
      state.status = 'CANCELLED'; state.deadlineAt = null; state.updatedAt = dependencies.now(); persist(); return;
    }
    if (!dependencies.isDraftValid(state)) {
      state.resumeStatus = 'WAITING_SUPPLIER'; state.status = 'PAUSED'; state.deadlineAt = null; state.updatedAt = dependencies.now(); persist(); return;
    }
    state.quoteAttempted = true;
    state.status = 'SYSTEM_QUOTED';
    state.deadlineAt = null;
    state.updatedAt = dependencies.now();
    persist(); // Claim the one permitted quote attempt before calculation or outbound delivery.
    let reply = '';
    try {
      const result = dependencies.createQuote(state);
      if (typeof result === 'string') reply = result;
      else { reply = result.reply; state.quoteRecord = result.quote ? structuredClone(result.quote) : undefined; }
    }
    catch { reply = ''; }
    if (!dependencies.isDraftValid(state)) {
      state.quoteAttempted = false;
      state.quoteRecord = undefined;
      state.quoteReply = undefined;
      state.resumeStatus = 'WAITING_SUPPLIER';
      state.status = 'PAUSED';
      state.deadlineAt = null;
      state.updatedAt = dependencies.now();
      persist();
      return;
    }
    state.quoteReply = reply;
    state.updatedAt = dependencies.now();
    persist();
    if (states.get(state.sessionId) !== state || state.status !== 'SYSTEM_QUOTED' || await dependencies.isHumanTakenOver(state)) return;
    const message = reply || 'Hiện chưa có báo giá phù hợp cho thông tin vận chuyển này. Nhân viên Đi Chung sẽ hỗ trợ anh/chị tiếp tục ạ.';
    try {
      const delivered = await dependencies.send(state.owner.recipientUserId, message, 'AI_REPLY');
      state.customerDeliveryStatus = delivered.success ? 'SENT' : 'FAILED';
      state.updatedAt = dependencies.now();
      persist();
      if (delivered.success) await applyDeliveredQuote(state);
    } catch {
      state.customerDeliveryStatus = 'FAILED';
      state.updatedAt = dependencies.now();
      persist();
    }
  }

  async function runDue(now = dependencies.now()): Promise<void> {
    for (const candidate of [...states.values()]) {
      if (!active(candidate) || candidate.deadlineAt === null || candidate.deadlineAt > now) continue;
      await withLock(candidate.sessionId, async () => {
        const state = states.get(candidate.sessionId);
        if (!state || state !== candidate || !active(state) || state.deadlineAt === null || state.deadlineAt > now) return;
        if (await dependencies.isHumanTakenOver(state)) {
          state.status = 'CANCELLED'; state.deadlineAt = null; state.updatedAt = dependencies.now(); persist(); return;
        }
        if (!dependencies.isDraftValid(state)) {
          state.resumeStatus = state.status === 'WAITING_SUPPLIER' ? 'WAITING_SUPPLIER' : 'WAITING_OPS'; state.status = 'PAUSED'; state.deadlineAt = null; state.updatedAt = dependencies.now(); persist(); return;
        }
        if (state.status === 'WAITING_OPS') {
          state.status = 'WAITING_SUPPLIER';
          state.deadlineAt = dependencies.now() + QUOTE_WORKFLOW_WAIT_MS;
          state.updatedAt = dependencies.now();
          state.batch++;
          state.attemptedRecipients.SUPPLIER = [];
          persist();
          await sendGroup(state, 'SUPPLIER');
        } else await finishSystemQuote(state);
      });
    }
  }

  return {
    load() {
      states.clear();
      for (const state of dependencies.store.load()) {
        if (state?.sessionId) states.set(state.sessionId, state);
      }
      for (const state of states.values()) if (state.customerDeliveryStatus === 'SENT') void applyDeliveredQuote(state);
    },
    start(intervalMs = 1_000) { if (!timer) { timer = setInterval(() => { void runDue().catch((error) => console.error('[QUOTE_WORKFLOW_SCHEDULER_FAILED]', error?.message || error)); }, intervalMs); timer.unref?.(); } },
    stop() { if (timer) clearInterval(timer); timer = undefined; },
    updateDraft,
    cancel,
    runDue,
    get(sessionId: string) { const state = states.get(sessionId); return state ? structuredClone(state) : undefined; },
    list() { return [...states.values()].map((state) => structuredClone(state)); },
  };
}

const productionService = createQuoteWorkflowService({
  store: createFileStore(workflowFilePath()),
  now: Date.now,
  listOps: async () => (await listOpsAccounts(databaseState)).map((account) => account.userId),
  listSuppliers: async () => (await listSupplierAccounts(databaseState)).map((account) => account.userId),
  send: async (userId, text, purpose) => {
    const result = purpose === 'AI_REPLY'
      ? await sendChatbotReply(userId, text)
      : await sendOpsShippingNotice(userId, text);
    return { success: typeof result === 'boolean' ? result : result.success };
  },
  isHumanTakenOver: async (state) => {
    const ids = [...new Set([state.owner.recipientUserId, state.owner.customerId, ...(state.owner.customerAliases || [])])];
    const conversation = findExistingConversationSession(ids, state.owner.conversationSessionId);
    if (conversation?.humanTakeover || conversation?.isPaused || ids.some((id) => inMemoryCustomers.get(id)?.human_takeover)) return true;
    const pauseUntil = await getHumanPauseUntil(ids);
    return Boolean(pauseUntil && pauseUntil > Date.now());
  },
  isDraftValid: (state) => {
    const current = getSession(state.sessionId);
    if (!current || current.status !== 'ACTIVE'
      || currentChangedFields(state.draft, current.draft).length) return false;
    return getCurrentValidation(current).status === 'VALID';
  },
  createQuote: (state) => {
    const outcome = maybeGenerateQuote(makeSession(state), { source: 'CHAT', forceRefresh: true });
    return { reply: outcome.quote?.reply || '', quote: outcome.quote || undefined };
  },
});

export const quoteWorkflow = {
  ...productionService,
  storagePath: workflowFilePath,
};

export { shippingMessage };
