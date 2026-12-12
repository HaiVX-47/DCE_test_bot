import { callGemini, recentHistory, ThinkingLevel, type ModelCall } from '../services/gemini-client';
import { chatbotAI } from '../../config/chatbot-ai';
import { ChainError, errorDetail, safeDetail } from '../chains/trace';
import { cleanPhoneNumber, isValidVNPhone } from '../extraction/express';
import type { AITrace, AITraceStep } from '../../shared/types';
import type { FormValidationIssue } from '../../modules/forms/express/types';
import type { ExpressBasicAnalysis, ExpressBasicResponse, ExpressBasicSession, ExpressBasicDraft } from './types';
import { EXPRESS_BASIC_FINAL_SCHEMA, EXPRESS_BASIC_FINAL_SYSTEM, EXPRESS_BASIC_SCHEMA, EXPRESS_BASIC_SYSTEM, getExpressBasicBusinessKnowledge } from './prompt';
import { EXPRESS_REPLIES } from './rules';
import { invalidateFormToken } from './session';
import { sendExpressBasicOpsNotification, type OpsMessageSender } from './ops-notification';
import { createEmptyDraft, clearResolvedPendingUpdateIssues, isCompletenessBlockingIssue, rememberPendingUpdateIssues, updateDraft } from './draft';
import { resolveExpressBasicAddress } from './info/address';
import { validateConversationAnalysis, validateFinalResponse, type IgnoredGeminiField } from './validator';
import { formatVietnamCurrentDateTime, GEMINI_TIME_VALIDATOR_TIMEZONE, validateDeliveryTime } from './time-validator';
import { buildGeminiQuoteContext, getCurrentValidation, getValidCurrentQuote, isPriceInquiry, maybeGenerateQuote, toPublicQuote } from './pricing/service';
import type { QuoteRecord } from './pricing/types';

type GeminiTraceMetrics = Pick<AITrace, 'thinkingLevel' | 'thoughtsTokenCount' | 'promptTokenCount' | 'candidatesTokenCount' | 'totalTokenCount'>;
type TokenTotals = { thoughtsTokenCount: number; promptTokenCount: number; candidatesTokenCount: number; totalTokenCount: number };
const CONTACT_FIELDS = ['senderName', 'senderPhone', 'receiverName', 'receiverPhone'] as const;
const ADDRESS_FIELDS = ['pickup', 'destination'] as const;
const ALLOWED_CONTACT_NAME = /^[\p{L}][\p{L}\s.'’-]{0,70}$/u;
const GENERIC_CONTACT_NAME = /^(?:anh|chị|em|tôi|mình|người gửi|người nhận|chưa xác định|tên)$/iu;

function redactFormToken(value: string): string {
  return value.replace(/([?&]t=)[a-f0-9]{64}(?=[&#\s]|$)/giu, '$1[REDACTED]');
}

function traceDetail(value: unknown, privateValues: string[] = [], depth = 0): unknown {
  if (depth > 9) return '[depth limit]';
  if (typeof value === 'string') {
    let text = redactFormToken(value);
    for (const privateValue of privateValues) if (privateValue.length >= 3) text = text.split(privateValue).join('[REDACTED]');
    return safeDetail(text.replace(/\b(?:\+?84|0)(?:[\s().-]*\d){8,10}\b/gu, '[REDACTED_PHONE]'));
  }
  if (Array.isArray(value)) return value.map((entry) => traceDetail(entry, privateValues, depth + 1));
  if (value && typeof value === 'object') {
    const privateKey = /^(?:senderName|senderPhone|receiverName|receiverPhone)$/u;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key,
      privateKey.test(key) && entry ? '[REDACTED]' : traceDetail(entry, privateValues, depth + 1),
    ]));
  }
  return value;
}

function addUsage(totals: TokenTotals, detail?: Record<string, unknown>): void {
  const metadata = detail?.metadata && typeof detail.metadata === 'object' ? detail.metadata as Record<string, unknown> : {};
  for (const key of ['thoughtsTokenCount', 'promptTokenCount', 'candidatesTokenCount', 'totalTokenCount'] as const) {
    const value = metadata[key];
    if (typeof value === 'number' && Number.isFinite(value)) totals[key] += value;
  }
}

function metrics(totals: TokenTotals): GeminiTraceMetrics {
  return {
    thinkingLevel: ThinkingLevel.MINIMAL,
    thoughtsTokenCount: totals.thoughtsTokenCount,
    promptTokenCount: totals.promptTokenCount,
    candidatesTokenCount: totals.candidatesTokenCount,
    totalTokenCount: totals.totalTokenCount,
  };
}

function makeTrace(startedAt: number, reply: string, steps: AITraceStep[], source: AITrace['source'], replySource: NonNullable<AITrace['replySource']>, traceReason?: string, usage?: GeminiTraceMetrics): AITrace {
  const elapsedMs = Date.now() - startedAt;
  steps.push({ node: 'final', status: source === 'error' ? 'error' : 'ok', reason: traceReason || 'EXPRESS_BASIC_RESPONSE', detail: safeDetail({ architecture: 'EXPRESS_BASIC', replySource, reply: redactFormToken(reply), ...usage, elapsedMs }) });
  return { source, reason: traceReason || 'EXPRESS_BASIC_CONVERSATION', architecture: 'EXPRESS_BASIC', replySource, ...usage, elapsedMs, steps };
}

function response(session: ExpressBasicSession, reply: string, startedAt: number, steps: AITraceStep[], source: AITrace['source'], replySource: NonNullable<AITrace['replySource']>, validation?: ExpressBasicResponse['validation'], traceReason?: string, usage?: GeminiTraceMetrics, quote?: QuoteRecord | null, spamAssessment?: ExpressBasicResponse['spamAssessment'], newOrder = false): ExpressBasicResponse {
  return {
    architecture: 'EXPRESS_BASIC', intent: null, reply, formPath: null,
    formSent: session.formSent, closed: session.status === 'CLOSED',
    ...(newOrder ? { newOrder: true } : {}), draft: session.draft,
    draftVersion: session.draftVersion, ...(validation ? { validation } : {}),
    ...(quote ? { quoteVersion: quote.quoteVersion, quote: toPublicQuote(quote) } : {}),
    ...(spamAssessment ? { spamAssessment } : {}),
    aiTrace: makeTrace(startedAt, reply, steps, source, replySource, traceReason, usage),
  };
}

export interface ExpressBasicProcessOptions { channel?: 'WEB_TEST' | 'ZALO'; deferTokenRegistry?: boolean; shouldContinue?: () => Promise<boolean> | boolean; opsMessageSender?: OpsMessageSender; receivedAt?: number }

const isEmpty = (value: unknown) => value === null || value === undefined || value === '';
function hasCustomerFields(analysis: ExpressBasicAnalysis): boolean {
  return Object.values(analysis.fields).some((value) => Array.isArray(value) ? value.length > 0 : !isEmpty(value));
}

function applyContacts(draft: ExpressBasicDraft, fields: ExpressBasicAnalysis['fields']): { accepted: Record<string, string>; rejected: Array<{ field: string; value: string; code: string; reason: string }> } {
  const accepted: Record<string, string> = {};
  const rejected: Array<{ field: string; value: string; code: string; reason: string }> = [];
  for (const field of CONTACT_FIELDS) {
    const raw = fields[field];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const value = raw.trim();
    if (field.endsWith('Phone')) {
      const normalized = cleanPhoneNumber(value);
      if (!isValidVNPhone(normalized)) {
        rejected.push({ field, value, code: 'PHONE_INVALID', reason: 'Số điện thoại phải là số Việt Nam hợp lệ gồm 10 chữ số.' });
        continue;
      }
      draft[field] = normalized;
      accepted[field] = normalized;
    } else {
      if (!ALLOWED_CONTACT_NAME.test(value) || GENERIC_CONTACT_NAME.test(value)) {
        rejected.push({ field, value, code: 'NAME_INVALID', reason: 'Tên cần có ít nhất một tên riêng hoặc tên đầy đủ hợp lệ.' });
        continue;
      }
      draft[field] = value;
      accepted[field] = value;
    }
  }
  return { accepted, rejected };
}

function currentMissingContactFields(draft: ExpressBasicDraft): string[] {
  return CONTACT_FIELDS.filter((field) => !draft[field]);
}

function labelField(field: string): string {
  const labels: Record<string, string> = {
    pickup: 'địa chỉ lấy hàng', destination: 'địa chỉ giao hàng', items: 'thông tin hàng hóa',
    deliveryTime: 'thời gian giao nhận', senderName: 'tên người gửi', senderPhone: 'số điện thoại người gửi',
    receiverName: 'tên người nhận', receiverPhone: 'số điện thoại người nhận', notes: 'ghi chú',
  };
  return labels[field] || field;
}

function normalizeUnresolved(analysis: ExpressBasicAnalysis, rejected: FormValidationIssue[], draft: ExpressBasicDraft): FormValidationIssue[] {
  const known = new Set(rejected.map((issue) => issue.field));
  return analysis.unresolvedFields
    .filter((field) => !known.has(field))
    .map((field) => ({
      field,
      code: 'NEEDS_CLARIFICATION',
      message: `Cần khách làm rõ ${labelField(field)}.`,
    }))
    // Gemini's unresolved list is advisory; only retain issues that the
    // current draft shows can actually block completeness or a price update.
    .filter((issue) => isCompletenessBlockingIssue(issue, draft));
}

function ignoredRequestedPriceUpdates(
  diagnostics: IgnoredGeminiField[],
  rawOutput: unknown,
  acceptedFields: string[],
): FormValidationIssue[] {
  if (!rawOutput || typeof rawOutput !== 'object' || Array.isArray(rawOutput)) return [];
  const rawFields = (rawOutput as Record<string, unknown>).fields;
  if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) return [];
  const operations = (rawFields as Record<string, unknown>).items;
  if (!Array.isArray(operations)) return [];
  const issues: FormValidationIssue[] = [];
  for (const diagnostic of diagnostics) {
    const match = /^items\[([^\]]+)\]\.(quantity|weight|weightUnit|dimensions)(?:\.|$)/u.exec(diagnostic.field);
    if (!match || diagnostic.code === 'MISSING_FIELD' || diagnostic.code === 'UNSUPPORTED_PROPERTY') continue;
    const [, operationId, field] = match;
    const operation = operations.find((candidate) => candidate && typeof candidate === 'object'
      && !Array.isArray(candidate) && (candidate as Record<string, unknown>).operationId === operationId) as Record<string, unknown> | undefined;
    // A rejected JSON field alone is not proof of intent. Require Gemini to
    // have emitted a targeted UPDATE operation as corroborating semantics.
    if (operation?.operation !== 'UPDATE' || typeof operation.id !== 'string' || !operation.id.trim()) continue;
    const draftField = field === 'weightUnit' ? 'weight' : field;
    if (acceptedFields.includes(`items[${operation.id}].${draftField}`)) continue;
    if (field === 'dimensions' && acceptedFields.includes(`items[${operation.id}].dimensions`)) continue;
    const issueField = `items[${operation.id}].${draftField}`;
    if (!issues.some((issue) => issue.field === issueField)) {
      issues.push({ field: issueField, code: 'INVALID_REQUESTED_UPDATE', message: 'Yêu cầu thay đổi dữ liệu tính giá chưa được áp dụng; cần làm rõ trước khi dùng lại báo giá cũ.' });
    }
  }
  return issues;
}


function collectAcceptedFields(before: ExpressBasicDraft, after: ExpressBasicDraft, patch: ExpressBasicAnalysis['fields'], accepted: string[], changed: string[], acceptedContacts: Record<string, string>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...acceptedContacts };
  for (const field of ['pickup', 'destination', 'deliveryTime', 'notes'] as const) {
    if (accepted.includes(field)) result[field] = after[field];
  }
  const beforeIds = new Set(before.items.map((item) => item.id));
  const added = after.items.filter((item) => !beforeIds.has(item.id));
  let addIndex = 0;
  const acceptedItems = (patch.items || []).flatMap((operation) => {
    if (operation.operation === 'ADD') {
      if (!changed.includes(`items[${operation.operationId}].created`)) return [];
      const item = added[addIndex++];
      return item ? [{ operationId: operation.operationId, operation: 'ADD', id: item.id, name: item.name, quantity: item.quantity, weight: item.weight, weightUnit: item.weightUnit, dimensions: item.dimensions }] : [];
    }
    if (operation.operation === 'REMOVE') return operation.id && accepted.includes(`items[${operation.id}].removed`) ? [{ operationId: operation.operationId, operation: 'REMOVE', id: operation.id }] : [];
    const item = operation.id ? after.items.find((candidate) => candidate.id === operation.id) : after.items.find((candidate) => candidate.name.toLocaleLowerCase('vi-VN') === operation.name?.toLocaleLowerCase('vi-VN'));
    const wasAccepted = item && ['name', 'quantity', 'weight', 'dimensions'].some((field) => accepted.includes(`items[${item.id}].${field}`));
    return item && wasAccepted ? [{ operationId: operation.operationId, operation: 'UPDATE', id: item.id, name: item.name, quantity: item.quantity, weight: item.weight, weightUnit: item.weightUnit, dimensions: item.dimensions }] : [];
  });
  if (acceptedItems.length) result.items = acceptedItems;
  return result;
}

export async function processExpressBasic(session: ExpressBasicSession, message: string, call: ModelCall = callGemini, options: ExpressBasicProcessOptions = {}): Promise<ExpressBasicResponse> {
  const receivedAt = options.receivedAt ?? Date.now();
  const startedAt = Date.now();
  const steps: AITraceStep[] = [];
  const tokenTotals: TokenTotals = { thoughtsTokenCount: 0, promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
  let geminiFailureCode: string | undefined;
  let geminiFailureStage = 'INITIALIZATION';
  let geminiCallCount = 0;
  steps.push({ node: 'express_basic', status: 'info', reason: session.owner.channel === 'ZALO' ? 'ZALO_SHARED_EXPRESS_BASIC' : 'WEB_TEST_EXPRESS_BASIC', detail: safeDetail({ sessionId: session.sessionId, owner: session.owner, status: session.status }) });
  let startedNewOrder = false;
  try {
    const stillCurrent = async (stage: string): Promise<void> => {
      if (options.shouldContinue && !await options.shouldContinue()) {
        steps.push({ node: 'express_basic_generation', status: 'skip', reason: 'HUMAN_HANDOVER_SUPERSEDED', detail: { stage } });
        throw new Error('EXPRESS_BASIC_SUPERSEDED');
      }
    };
    await stillCurrent('BEFORE_CONVERSATION');
    const guardedCall: ModelCall = async (system, input, schema, callOptions) => {
      await stillCurrent('BEFORE_GEMINI_CALL');
      geminiCallCount += 1;
      geminiFailureStage = `GEMINI_CALL_${geminiCallCount}`;
      let result;
      try {
        result = await call(system, input, schema, callOptions);
      } catch (error) {
        if (!(error instanceof Error && error.message === 'EXPRESS_BASIC_SUPERSEDED')) {
          geminiFailureCode = error instanceof ChainError ? error.code : 'GEMINI_ERROR';
        }
        throw error;
      }
      await stillCurrent('AFTER_GEMINI_CALL');
      addUsage(tokenTotals, result.detail);
      return result;
    };
    // Province resolution is a best-effort fallback: keep generation guards
    // and shared token/call accounting, but do not mark a recoverable fallback
    // error as a fatal conversation/final-response Gemini failure.
    const provinceModelCall: ModelCall = async (system, input, schema, callOptions) => {
      await stillCurrent('BEFORE_PROVINCE_EXTRACTION');
      geminiCallCount += 1;
      const result = await call(system, input, schema, callOptions);
      await stillCurrent('AFTER_PROVINCE_EXTRACTION');
      addUsage(tokenTotals, result.detail);
      return result;
    };

    session.quoteHistory ||= [];
    session.pendingUpdateIssues ||= [];
    const oldDraft = session.draft as Partial<ExpressBasicDraft>;
    session.draft = {
      ...createEmptyDraft(),
      ...session.draft,
      senderName: oldDraft.senderName ?? null,
      senderPhone: oldDraft.senderPhone ?? null,
      receiverName: oldDraft.receiverName ?? null,
      receiverPhone: oldDraft.receiverPhone ?? null,
    };
    const history = recentHistory(session.history, message).slice(-7);
    const provinceHistory = [...history, { role: 'user' as const, content: message }].slice(-7);
    const quoteContext = buildGeminiQuoteContext(session);
    const firstInput = {
      message,
      history,
      businessKnowledge: getExpressBasicBusinessKnowledge(),
      currentDraft: session.draft,
      currentValidation: getCurrentValidation(session),
      currentQuote: quoteContext.currentQuote,
      quoteHistory: quoteContext.quoteHistory,
    };
    steps.push({ node: 'draft_read', status: 'info', reason: 'CURRENT_DRAFT_AND_VALIDATION_SENT_TO_GEMINI', detail: traceDetail({ draftVersion: session.draftVersion, currentDraft: session.draft, currentValidation: firstInput.currentValidation }) as Record<string, unknown> });

    const firstStarted = Date.now();
    const firstCall = await guardedCall(EXPRESS_BASIC_SYSTEM, firstInput, EXPRESS_BASIC_SCHEMA, ThinkingLevel.MINIMAL);
    let analysis: ExpressBasicAnalysis;
    try {
      analysis = validateConversationAnalysis(firstCall.value);
    } catch (error) {
      geminiFailureCode = 'GEMINI_INVALID_RESPONSE';
      geminiFailureStage = 'CONVERSATION_RESPONSE_VALIDATION';
      throw new ChainError('GEMINI_INVALID_RESPONSE', errorDetail(error));
    }
    const firstElapsed = Date.now() - firstStarted;
    const knownPrivateValues = [session.draft.senderName, session.draft.receiverName, analysis.fields.senderName, analysis.fields.receiverName].filter((entry): entry is string => Boolean(entry));
    steps.push({ node: 'gemini_conversation', status: 'ok', reason: 'UNIFIED_EXTRACTION_AND_PRELIMINARY_REPLY', elapsedMs: firstElapsed, detail: traceDetail({ input: firstInput, systemPrompt: EXPRESS_BASIC_SYSTEM, jsonSchema: EXPRESS_BASIC_SCHEMA, rawOutput: firstCall.detail?.rawOutput ?? JSON.stringify(firstCall.value), parsedOutput: analysis, requestConfig: { model: chatbotAI.gemini.model, thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: chatbotAI.gemini.timeoutMs }, tokenUsage: firstCall.detail?.metadata || null, elapsedMs: firstElapsed }, knownPrivateValues) as Record<string, unknown> });
    steps.push({
      node: 'json_validation',
      status: analysis.ignoredFields?.length ? 'info' : 'ok',
      reason: analysis.ignoredFields?.length ? 'PARTIAL_VALIDATION_IGNORED_LOCAL_FIELDS' : 'CONVERSATION_OUTPUT_SCHEMA_VALID',
      detail: safeDetail({ fieldsPresent: Object.keys(analysis.fields), unresolvedFields: analysis.unresolvedFields, ignoredFields: analysis.ignoredFields || [] }),
    });

    const extractedDeliveryTime = analysis.fields.deliveryTime;
    let trustedDeliveryTime = false;
    let deliveryTimeIssue: FormValidationIssue | null = null;
    if (extractedDeliveryTime !== null) {
      const currentDeliveryTimeIssue = getCurrentValidation(session).rejected.some((issue) => issue.field === 'deliveryTime');
      const sameAlreadyValidValue = extractedDeliveryTime === session.draft.deliveryTime
        && session.validatedDeliveryTime === extractedDeliveryTime
        && !currentDeliveryTimeIssue;
      if (!sameAlreadyValidValue) {
        const timeInput = {
          currentDateTime: formatVietnamCurrentDateTime(receivedAt),
          timezone: GEMINI_TIME_VALIDATOR_TIMEZONE,
          deliveryTime: extractedDeliveryTime,
        } as const;
        await stillCurrent('BEFORE_TIME_VALIDATION');
        geminiFailureStage = 'TIME_VALIDATION';
        try {
          const timeCall: ModelCall = async (system, input, schema, callOptions) => {
            await stillCurrent('BEFORE_TIME_VALIDATION_CALL');
            geminiCallCount += 1;
            geminiFailureStage = 'TIME_VALIDATION';
            const result = await call(system, input, schema, callOptions);
            addUsage(tokenTotals, result.detail);
            await stillCurrent('AFTER_TIME_VALIDATION_CALL');
            return result;
          };
          const timeResult = await validateDeliveryTime(timeInput, timeCall);
          await stillCurrent('AFTER_TIME_VALIDATION');
          steps.push({ ...timeResult.trace, detail: traceDetail(timeResult.trace.detail) as Record<string, unknown> });
          if (timeResult.output.valid) {
            trustedDeliveryTime = true;
          } else {
            deliveryTimeIssue = {
              field: 'deliveryTime',
              code: 'DELIVERY_TIME_NEED_CLARIFICATION',
              message: timeResult.output.reply || 'Thời gian giao nhận chưa rõ; vui lòng hỏi lại khách hàng.',
            };
          }
        } catch (error) {
          if (error instanceof Error && error.message === 'EXPRESS_BASIC_SUPERSEDED') throw error;
          const failure = error instanceof ChainError ? error : new ChainError('GEMINI_ERROR', errorDetail(error));
          const timeTrace = (failure as ChainError & { timeValidationTrace?: { node: string; status: 'error'; reason: string; elapsedMs: number; detail: Record<string, unknown> } }).timeValidationTrace;
          if (timeTrace) {
            const failedUsage = timeTrace.detail.tokenUsage;
            if (failedUsage && typeof failedUsage === 'object') {
              addUsage(tokenTotals, { metadata: failedUsage as Record<string, unknown> });
            }
            steps.push({ ...timeTrace, detail: traceDetail(timeTrace.detail) as Record<string, unknown> });
          }
          geminiFailureCode = failure.code;
          geminiFailureStage = 'TIME_VALIDATION';
          throw failure;
        }
      } else {
        trustedDeliveryTime = session.validatedDeliveryTime === extractedDeliveryTime;
      }
    }

    if (session.status === 'CLOSED' && !analysis.stopRequested && hasCustomerFields(analysis)) {
      session.formSent = false;
      session.formToken = null;
      session.draftVersion = 0;
      session.status = 'ACTIVE';
      session.draft = createEmptyDraft();
      session.history = [];
      session.quoteHistory = [];
      session.pendingUpdateIssues = [];
      session.validatedDeliveryTime = undefined;
      session.quoteDelivery = {};
      session.opsNotification = undefined;
      session.lastValidation = undefined;
      startedNewOrder = true;
      steps.push({ node: 'express_session_new_order', status: 'info', reason: 'CUSTOMER_PROVIDED_NEW_REQUEST_AFTER_STOP' });
    }

    const beforeDraft = structuredClone(session.draft);
    const beforeValidation = getCurrentValidation(session);
    const draftPatch: Record<string, unknown> = {};
    for (const field of ['pickup', 'destination', 'notes'] as const) if (analysis.fields[field] !== null) draftPatch[field] = analysis.fields[field];
    if (extractedDeliveryTime !== null && !deliveryTimeIssue) draftPatch.deliveryTime = extractedDeliveryTime;
    if (analysis.fields.items !== null) draftPatch.items = analysis.fields.items;
    const addressUpdates: Partial<Record<'pickup' | 'destination', import('../../modules/forms/express/types').ExpressAddressResolutionState>> = {};
    for (const field of ADDRESS_FIELDS) {
      const rawAddress = analysis.fields[field];
      if (typeof rawAddress !== 'string' || !rawAddress.trim()) continue;
      const resolution = await resolveExpressBasicAddress(
        session.draft,
        field,
        rawAddress,
        'CHAT',
        provinceModelCall,
        () => stillCurrent(`ADDRESS_${field.toUpperCase()}`).then(() => true),
        provinceHistory,
      );
      await stillCurrent(`AFTER_ADDRESS_${field.toUpperCase()}`);
      steps.push(...resolution.traceSteps);
      addressUpdates[field] = resolution.state;
      if (resolution.valueToSave) draftPatch[field] = resolution.valueToSave;
      else delete draftPatch[field];
    }

    const draftUpdate = updateDraft(session, draftPatch, 'CHAT', addressUpdates, { trustedDeliveryTime });
    clearResolvedPendingUpdateIssues(session, draftUpdate.acceptedFields);
    const contactUpdate = applyContacts(session.draft as ExpressBasicDraft, analysis.fields);
    // Keep a stale-quote blocker only when the ignored field is corroborated
    // by Gemini's targeted UPDATE operation; diagnostics by themselves are
    // not treated as customer intent.
    const ignoredRequired = ignoredRequestedPriceUpdates(
      analysis.ignoredFields || [], firstCall.value, draftUpdate.acceptedFields,
    );
    const unresolvedFields = normalizeUnresolved(analysis, draftUpdate.rejectedFields, session.draft as ExpressBasicDraft);
    rememberPendingUpdateIssues(session, [...draftUpdate.rejectedFields, ...(deliveryTimeIssue ? [deliveryTimeIssue] : []), ...ignoredRequired, ...unresolvedFields], session.draft as ExpressBasicDraft);
    const rejectedFields = [
      ...draftUpdate.rejectedFields.map((issue) => ({ field: issue.field, value: analysis.fields[issue.field as keyof ExpressBasicAnalysis['fields']] ?? null, code: issue.code, reason: issue.message })),
      ...(deliveryTimeIssue ? [{ field: deliveryTimeIssue.field, value: extractedDeliveryTime, code: deliveryTimeIssue.code, reason: deliveryTimeIssue.message }] : []),
      ...contactUpdate.rejected,
      ...unresolvedFields,
      ...ignoredRequired,
    ];
    const acceptedFields = collectAcceptedFields(beforeDraft as ExpressBasicDraft, session.draft as ExpressBasicDraft, analysis.fields, draftUpdate.acceptedFields, draftUpdate.changedFields, contactUpdate.accepted);
    const fieldsChanged = Object.keys(acceptedFields).length > 0;
    steps.push({ node: 'draft_validation', status: rejectedFields.length || analysis.ignoredFields?.length ? 'info' : 'ok', reason: rejectedFields.length ? 'PARTIAL_VALIDATION_REQUIRES_CLARIFICATION' : 'PARTIAL_VALIDATION_ACCEPTED_VALID_FIELDS', detail: traceDetail({ acceptedFields, rejectedFields, ignoredFields: analysis.ignoredFields || [], missingRequiredFields: getCurrentValidation(session).rejected.map((issue) => issue.field) }, Object.values(contactUpdate.accepted)) as Record<string, unknown> });
    if (draftUpdate.changedFields.length || Object.keys(addressUpdates).length) {
      steps.push({ node: 'draft_update', status: 'ok', reason: draftUpdate.changedFields.length ? 'ACCEPTED_SHIPPING_FIELDS_UPDATED' : 'ADDRESS_RESOLUTION_STATE_UPDATED', detail: traceDetail({ acceptedFields: draftUpdate.acceptedFields, changedFields: draftUpdate.changedFields, rejectedFields: draftUpdate.rejectedFields, versionBefore: draftUpdate.versionBefore, versionAfter: draftUpdate.versionAfter }, Object.values(contactUpdate.accepted)) as Record<string, unknown> });
    } else if (Object.keys(contactUpdate.accepted).length) {
      steps.push({ node: 'draft_update', status: 'ok', reason: 'CONTACT_FIELDS_UPDATED_WITHOUT_SHIPPING_VERSION_CHANGE', detail: traceDetail({ acceptedFields: contactUpdate.accepted, draftVersion: session.draftVersion }, Object.values(contactUpdate.accepted)) as Record<string, unknown> });
    } else {
      steps.push({ node: 'draft_update', status: 'info', reason: 'NO_DRAFT_FIELDS_CHANGED', detail: { draftVersion: session.draftVersion } });
    }

    const validation = getCurrentValidation(session);
    const shippingComplete = validation.status === 'VALID' && validation.rejected.length === 0;
    const explicitPriceRequest = analysis.requestQuote || isPriceInquiry(message);
    const missingFields = validation.rejected.map((issue) => issue.field);
    const missingContactFields = currentMissingContactFields(session.draft as ExpressBasicDraft);
    steps.push({ node: 'order_completeness', status: shippingComplete ? 'ok' : 'info', reason: shippingComplete ? 'SHIPPING_INFORMATION_COMPLETE' : 'SHIPPING_INFORMATION_INCOMPLETE', detail: safeDetail({ shippingComplete, missingFields, status: validation.status }) });
    steps.push({ node: 'contact_completeness', status: missingContactFields.length ? 'info' : 'ok', reason: missingContactFields.length ? 'CONTACT_INFORMATION_INCOMPLETE' : 'CONTACT_INFORMATION_COMPLETE', detail: { missingContactFields } });

    const wasShippingComplete = beforeValidation.status === 'VALID' && beforeValidation.rejected.length === 0;
    const becameShippingComplete = !wasShippingComplete && shippingComplete;
    const pricingFieldsChanged = beforeDraft.pickup !== session.draft.pickup
      || beforeDraft.destination !== session.draft.destination
      || beforeDraft.deliveryTime !== session.draft.deliveryTime
      || JSON.stringify(beforeDraft.items) !== JSON.stringify(session.draft.items);
    let quote: QuoteRecord | null = null;
    let quoteUpdated = false;
    const shouldPrice = session.status === 'ACTIVE' && !analysis.stopRequested && shippingComplete
      && (becameShippingComplete || pricingFieldsChanged || explicitPriceRequest);
    if (shouldPrice) {
      const quoteResult = maybeGenerateQuote(session, { source: 'CHAT', versionBefore: draftUpdate.versionBefore });
      steps.push(...quoteResult.traceSteps);
      quote = quoteResult.quote;
      quoteUpdated = quoteResult.created;
      if (quote) steps.push({ node: 'pricing', status: quote.status === 'SUCCESS' ? 'ok' : quote.status === 'ERROR' ? 'error' : 'info', reason: quoteResult.created ? 'QUOTE_VERSION_UPDATED' : 'CURRENT_QUOTE_REUSED', detail: safeDetail({ quoteVersion: quote.quoteVersion, status: quote.status, created: quoteResult.created, draftVersion: quote.draftVersion }) });
    } else {
      steps.push({ node: 'pricing', status: 'skip', reason: !shippingComplete ? 'SHIPPING_INFORMATION_INCOMPLETE' : analysis.stopRequested ? 'STOP_REQUESTED' : 'NO_PRICE_REQUEST_OR_SHIPPING_CHANGE', detail: safeDetail({ requestQuote: explicitPriceRequest, pricingFieldsChanged, becameShippingComplete, shippingComplete }) });
    }

    if (becameShippingComplete) {
      const notification = await sendExpressBasicOpsNotification(session, quote, options.opsMessageSender);
      steps.push({
        node: 'ops_notification',
        status: notification.status,
        reason: notification.reason,
        detail: safeDetail({
          mode: notification.mode,
          orderId: notification.orderId,
          recipientCount: notification.recipientCount,
          sentCount: notification.sentCount,
          failedCount: notification.failedCount,
          duplicateSuppressed: notification.duplicateSuppressed,
        }),
      });
    }

    if (analysis.stopRequested && session.status !== 'CLOSED') {
      session.status = 'CLOSED';
      invalidateFormToken(session, { register: !options.deferTokenRegistry });
      steps.push({ node: 'express_session_closed', status: 'info', reason: 'CUSTOMER_REQUESTED_STOP' });
    }

    const stateChanged = fieldsChanged || rejectedFields.length > 0 || quoteUpdated || analysis.stopRequested || shippingComplete !== (beforeValidation.status === 'VALID' && beforeValidation.rejected.length === 0);
    let reply = analysis.reply.trim();
    let replySource: NonNullable<AITrace['replySource']> = 'GEMINI';
    let source: AITrace['source'] = 'gemini';
    let finalQuoteContext = buildGeminiQuoteContext(session);
    const shouldCallFinal = stateChanged || explicitPriceRequest;
    steps.push({ node: 'gemini_final_response', status: shouldCallFinal ? 'info' : 'skip', reason: shouldCallFinal ? 'BACKEND_RESULT_REQUIRES_FINAL_RESPONSE' : 'NO_BACKEND_STATE_CHANGE_USE_PRELIMINARY_REPLY', detail: safeDetail({ stateChanged, requestQuote: explicitPriceRequest, quoteUpdated }) });
    if (shouldCallFinal) {
      const finalInput = {
        message,
        history,
        businessKnowledge: getExpressBasicBusinessKnowledge(),
        currentDraft: session.draft,
        acceptedFields,
        rejectedFields,
        missingFields,
        shippingComplete,
        missingContactFields,
        currentQuote: finalQuoteContext.currentQuote,
        quoteHistory: finalQuoteContext.quoteHistory,
        quoteUpdated,
      };
      const finalStarted = Date.now();
      const finalCall = await guardedCall(EXPRESS_BASIC_FINAL_SYSTEM, finalInput, EXPRESS_BASIC_FINAL_SCHEMA, ThinkingLevel.MINIMAL);
      let final;
      try {
        final = validateFinalResponse(finalCall.value);
      } catch (error) {
        geminiFailureCode = 'GEMINI_INVALID_RESPONSE';
        geminiFailureStage = 'FINAL_RESPONSE_VALIDATION';
        throw new ChainError('GEMINI_INVALID_RESPONSE', errorDetail(error));
      }
      const elapsedMs = Date.now() - finalStarted;
      reply = final.reply;
      replySource = 'GEMINI';
      source = 'gemini';
      steps.push({ node: 'gemini_final_response', status: 'ok', reason: 'FINAL_REPLY_FROM_BACKEND_RESULTS', elapsedMs, detail: traceDetail({ input: finalInput, systemPrompt: EXPRESS_BASIC_FINAL_SYSTEM, jsonSchema: EXPRESS_BASIC_FINAL_SCHEMA, rawOutput: finalCall.detail?.rawOutput ?? JSON.stringify(finalCall.value), parsedOutput: final, requestConfig: { model: chatbotAI.gemini.model, thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: chatbotAI.gemini.timeoutMs }, tokenUsage: finalCall.detail?.metadata || null, elapsedMs }, [...knownPrivateValues, ...Object.values(contactUpdate.accepted)]) as Record<string, unknown> });
    }

    if (analysis.stopRequested && !reply) reply = EXPRESS_REPLIES.closing;
    if (!reply) reply = EXPRESS_REPLIES.fallback;
    const conversationReply = reply.trim();
    const mayRepeatCurrentQuote = explicitPriceRequest && shippingComplete && rejectedFields.length === 0;
    const quoteReply = quote && (quoteUpdated || mayRepeatCurrentQuote) ? quote.reply.trim() : '';
    reply = [quoteReply, conversationReply].filter(Boolean).join('\n\n');
    steps.push({
      node: 'reply_composition',
      status: 'ok',
      reason: quoteReply && conversationReply ? 'AUTOMATIC_QUOTE_AND_GEMINI_REPLY' : quoteReply ? 'QUOTE_REPLY_ONLY' : 'GEMINI_REPLY_ONLY',
      detail: safeDetail({ quoteVersion: quote?.quoteVersion ?? null, quoteUpdated, quoteIncluded: Boolean(quoteReply), geminiReplyIncluded: Boolean(conversationReply) }),
    });
    if (quoteReply && conversationReply) replySource = 'RULE_BASE_AND_GEMINI';
    else if (quoteReply) replySource = 'RULE_BASE';
    session.lastIntent = undefined;
    session.lastValidation = validation;
    session.history.push({ role: 'user', content: message }, { role: 'model', content: reply });
    if (session.history.length > 40) session.history.splice(0, session.history.length - 40);
    session.updatedAt = Date.now();
    steps.push({ node: 'session_update', status: 'ok', reason: 'EXPRESS_BASIC_SESSION_UPDATED', detail: { formSent: session.formSent, closed: session.status === 'CLOSED', draftVersion: session.draftVersion } });
    steps.push({ node: 'rule_base_reply', status: quoteReply ? 'ok' : 'info', reason: quoteReply ? 'BACKEND_QUOTE_COMPOSED_WITH_CONVERSATION_REPLY' : shouldCallFinal ? 'FINAL_GEMINI_REPLY_USED' : 'PRELIMINARY_GEMINI_REPLY_USED', detail: safeDetail({ architecture: 'EXPRESS_BASIC', quoteReply: redactFormToken(quoteReply), conversationReply: redactFormToken(conversationReply), replySource }) });
    await stillCurrent('BEFORE_SESSION_RESULT');
    return response(session, reply, startedAt, steps, source, replySource, validation, undefined, metrics(tokenTotals), quote, analysis.spamAssessment, startedNewOrder);
  } catch (error) {
    if (error instanceof Error && error.message === 'EXPRESS_BASIC_SUPERSEDED') {
      return { architecture: 'EXPRESS_BASIC', intent: null, reply: '', formPath: null, formSent: session.formSent, closed: session.status === 'CLOSED', suppressed: true, draft: session.draft, draftVersion: session.draftVersion, aiTrace: makeTrace(startedAt, '', steps, 'rule', 'RULE_BASE', 'HUMAN_HANDOVER_SUPERSEDED', metrics(tokenTotals)) };
    }
    const errorCode = geminiFailureCode || (error instanceof ChainError ? error.code : error instanceof Error && error.message.startsWith('EXPRESS_BASIC_') ? error.message : 'GEMINI_ERROR');
    const elapsedMs = Date.now() - startedAt;
    const structuredError = error instanceof ChainError ? { code: error.code, detail: error.detail } : errorDetail(error);
    const failedFinalCall = geminiFailureStage === 'FINAL_RESPONSE_VALIDATION' || (geminiCallCount >= 2 && !geminiFailureStage.startsWith('ADDRESS_') && geminiFailureStage !== 'TIME_VALIDATION');
    if (geminiFailureStage !== 'TIME_VALIDATION') {
      steps.push({ node: failedFinalCall ? 'gemini_final_response' : 'gemini_conversation', status: 'error', reason: errorCode, elapsedMs, detail: safeDetail({ callStage: geminiFailureStage, callCount: geminiCallCount, systemPrompt: failedFinalCall ? EXPRESS_BASIC_FINAL_SYSTEM : EXPRESS_BASIC_SYSTEM, requestConfig: { model: chatbotAI.gemini.model, thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: chatbotAI.gemini.timeoutMs }, errorCode, error: structuredError }) });
    }
    if (geminiFailureCode) {
      steps.push({ node: 'gemini_failure', status: 'error', reason: geminiFailureCode, detail: { callStage: geminiFailureStage, callCount: geminiCallCount } });
      session.updatedAt = Date.now();
      return { ...response(session, '', startedAt, steps, 'error', 'RULE_BASE', undefined, geminiFailureCode, metrics(tokenTotals)), geminiFailureCode };
    }
    const fallback = EXPRESS_REPLIES.fallback;
    session.history.push({ role: 'user', content: message }, { role: 'model', content: fallback });
    session.updatedAt = Date.now();
    return response(session, fallback, startedAt, steps, 'error', 'RULE_FALLBACK', undefined, errorCode, metrics(tokenTotals));
  }
}
