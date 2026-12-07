import { randomUUID } from 'node:crypto';
import { ThinkingLevel, type ModelCall } from '../../services/gemini-client';
import { ChainError, errorDetail, safeDetail } from '../../chains/trace';
import type { AITraceStep } from '../../../shared/types';
import type { ExpressFormInput, FormValidationIssue, FormValidationResult, WeightUnit } from '../../../modules/forms/express/types';
import type { ExpressBasicSession } from '../types';
import { clearResolvedPendingUpdateIssues, rememberPendingUpdateIssues, updateDraft, validateExpressDraft } from '../draft';
import { EXPRESS_REPLIES } from '../rules';
import { INFORMATION_EXTRACTION_SCHEMA } from './schema';
import { INFORMATION_EXTRACTION_SYSTEM } from './prompt';
import type { ExtractedInfoFields, InformationExtractionOutcome, InformationExtractionResult, ItemOperation, ValidationFeedback } from './types';
import { clarifyInformation } from './clarification';
import { resolveExpressBasicAddress } from './address';

const MAX_ATTEMPTS = 2;
const MAX_TEXT = 4_000;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const WEIGHT_UNITS = new Set<WeightUnit>(['kg', 'g', 'lạng', 'yến', 'tạ', 'tấn']);
const FIELD_KEYS = ['pickup', 'destination', 'items', 'deliveryTime', 'notes'] as const;
const ITEM_KEYS = ['operationId', 'operation', 'id', 'name', 'quantity', 'weight', 'weightUnit', 'dimensions'];

/** Validate the complete Gemini JSON contract before any draft update. */
export function validateInformationResult(value: unknown): InformationExtractionResult {
  if (!isRecord(value)) throw new Error('INFO_EXTRACTION_RESULT_NOT_OBJECT');
  if (!['DONE', 'NEED_CUSTOMER_INFO'].includes(String(value.status))) throw new Error('INFO_EXTRACTION_INVALID_STATUS');
  const rawFields = value.fields;
  if (!isRecord(rawFields)) throw new Error('INFO_EXTRACTION_INVALID_FIELDS');
  if (!Array.isArray(value.unresolvedFields) || value.unresolvedFields.length > 30 || value.unresolvedFields.some((field) => typeof field !== 'string' || field.length > 100)) throw new Error('INFO_EXTRACTION_INVALID_UNRESOLVED_FIELDS');
  if (Object.keys(value).some((key) => !['status', 'fields', 'unresolvedFields'].includes(key))) throw new Error('INFO_EXTRACTION_UNEXPECTED_RESULT_PROPERTY');
  const allowed = new Set<string>(FIELD_KEYS);
  if (FIELD_KEYS.some((key) => !(key in rawFields)) || Object.keys(rawFields).some((key) => !allowed.has(key))) throw new Error('INFO_EXTRACTION_FIELDS_CONTRACT_MISMATCH');
  const fields = rawFields as unknown as ExtractedInfoFields;
  for (const key of ['pickup', 'destination', 'deliveryTime', 'notes'] as const) {
    const candidate = fields[key];
    if (candidate !== null && typeof candidate !== 'string') throw new Error(`INFO_EXTRACTION_INVALID_${key.toUpperCase()}`);
    if (typeof candidate === 'string' && candidate.length > MAX_TEXT) throw new Error(`INFO_EXTRACTION_${key.toUpperCase()}_TOO_LONG`);
  }
  if (fields.items !== null) {
    if (!Array.isArray(fields.items) || fields.items.length > 20) throw new Error('INFO_EXTRACTION_INVALID_ITEMS');
    for (const item of fields.items) {
      if (!isRecord(item) || Object.keys(item).some((key) => !ITEM_KEYS.includes(key))) throw new Error('INFO_EXTRACTION_INVALID_ITEM');
      if (ITEM_KEYS.some((key) => !(key in item))) throw new Error('INFO_EXTRACTION_ITEM_CONTRACT_MISMATCH');
      if (typeof item.operationId !== 'string' || !item.operationId.trim() || item.operationId.length > 100) throw new Error('INFO_EXTRACTION_INVALID_OPERATION_ID');
      if (!['ADD', 'UPDATE', 'REMOVE'].includes(String(item.operation))) throw new Error('INFO_EXTRACTION_INVALID_ITEM_OPERATION');
      if (item.id !== null && (typeof item.id !== 'string' || item.id.length > 100)) throw new Error('INFO_EXTRACTION_INVALID_ITEM_ID');
      if (item.name !== null && (typeof item.name !== 'string' || item.name.length > 200)) throw new Error('INFO_EXTRACTION_INVALID_ITEM_NAME');
      if (item.quantity !== null && (typeof item.quantity !== 'number' || !Number.isFinite(item.quantity))) throw new Error('INFO_EXTRACTION_INVALID_ITEM_QUANTITY');
      if (item.weight !== null && (typeof item.weight !== 'number' || !Number.isFinite(item.weight))) throw new Error('INFO_EXTRACTION_INVALID_ITEM_WEIGHT');
      if (item.weightUnit !== null && (typeof item.weightUnit !== 'string' || !WEIGHT_UNITS.has(item.weightUnit as WeightUnit))) throw new Error('INFO_EXTRACTION_INVALID_ITEM_WEIGHT_UNIT');
      if (item.dimensions !== null) {
        if (!isRecord(item.dimensions) || ['length', 'width', 'height'].some((key) => !(key in item.dimensions!)) || Object.keys(item.dimensions).some((key) => !['length', 'width', 'height'].includes(key))) throw new Error('INFO_EXTRACTION_INVALID_ITEM_DIMENSIONS');
        for (const key of ['length', 'width', 'height']) {
          const dimension = item.dimensions[key];
          if (dimension !== null && (typeof dimension !== 'number' || !Number.isFinite(dimension))) throw new Error('INFO_EXTRACTION_INVALID_ITEM_DIMENSION');
        }
      }
    }
  }
  const normalizedItems = fields.items === null ? null : fields.items.flatMap((item) => {
    const dimensions = item.dimensions;
    const noDimensions = dimensions !== null && dimensions.length === null && dimensions.width === null && dimensions.height === null;
    const normalizedItem = { ...item, dimensions: noDimensions ? null : dimensions };
    const hasData = normalizedItem.operation === 'REMOVE'
      || normalizedItem.name !== null
      || normalizedItem.quantity !== null
      || normalizedItem.weight !== null
      || normalizedItem.weightUnit !== null
      || normalizedItem.dimensions !== null;
    return hasData ? [normalizedItem] : [];
  });
  const normalizedFields: ExtractedInfoFields = {
    pickup: fields.pickup?.trim() ? fields.pickup : null,
    destination: fields.destination?.trim() ? fields.destination : null,
    items: normalizedItems?.length ? normalizedItems : null,
    deliveryTime: fields.deliveryTime?.trim() ? fields.deliveryTime : null,
    notes: fields.notes?.trim() ? fields.notes : null,
  };
  const operationIds = new Set<string>();
  for (const item of normalizedFields.items || []) {
    if (operationIds.has(item.operationId)) throw new Error('INFO_EXTRACTION_DUPLICATE_OPERATION_ID');
    operationIds.add(item.operationId);
    if (item.operation === 'ADD' && item.id === null) item.id = randomUUID();
  }
  return { status: value.status as InformationExtractionResult['status'], fields: normalizedFields, unresolvedFields: value.unresolvedFields as string[] };
}

function removeNullPatchValues(fields: ExtractedInfoFields): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const key of ['pickup', 'destination', 'deliveryTime', 'notes'] as const) {
    if (fields[key] !== null) patch[key] = fields[key];
  }
  if (Array.isArray(fields.items)) {
    const items = fields.items.flatMap((item) => {
      const next: Record<string, unknown> = {};
      next.operationId = item.operationId;
      next.operation = item.operation;
      if (typeof item.id === 'string') next.id = item.id;
      if (item.name !== null) next.name = item.name;
      if (item.quantity !== null) next.quantity = item.quantity;
      // Weight and unit form one value. Never apply a unit by itself or
      // combine a new weight with an invented/default unit.
      if (item.weight !== null) {
        next.weight = item.weight;
        if (item.weightUnit !== null) next.weightUnit = item.weightUnit;
      }
      if (item.dimensions !== null) {
        const candidate = item.dimensions;
        if (isRecord(candidate)) {
          const dimensions = Object.fromEntries(Object.entries(candidate).filter(([, dimension]) => dimension !== null));
          if (Object.keys(dimensions).length) next.dimensions = dimensions;
        } else next.dimensions = candidate;
      }
      return Object.keys(next).some((key) => key !== 'id') ? [next] : [];
    });
    if (items.length) patch.items = items;
  }
  return patch;
}

function valuesSummary(fields: ExtractedInfoFields): { fieldsWithValue: string[]; fieldsNull: string[] } {
  const fieldsWithValue: string[] = [];
  const fieldsNull: string[] = [];
  for (const key of ['pickup', 'destination', 'items', 'deliveryTime', 'notes'] as const) {
    const value = fields[key];
    if (value === null || (Array.isArray(value) && value.length === 0)) fieldsNull.push(key);
    else fieldsWithValue.push(key);
  }
  return { fieldsWithValue, fieldsNull };
}

function metrics(detail: Record<string, unknown>) {
  const metadata = isRecord(detail.metadata) ? detail.metadata : {};
  const count = (key: string) => typeof metadata[key] === 'number' ? metadata[key] : null;
  return {
    model: detail.model,
    thinkingLevel: ThinkingLevel.MINIMAL,
    thoughtsTokenCount: count('thoughtsTokenCount'),
    promptTokenCount: count('promptTokenCount'),
    candidatesTokenCount: count('candidatesTokenCount'),
    totalTokenCount: count('totalTokenCount'),
  };
}

function errorCode(error: unknown): string {
  return error instanceof ChainError ? error.code : 'GEMINI_ERROR';
}

function getAttemptedValue(fields: ExtractedInfoFields, issue: FormValidationIssue, current: ExpressFormInput): { value: unknown; item?: ExpressFormInput['items'][number] } {
  const itemMatch = /^items\[([^\]]+)\](?:\.(.+))?$/u.exec(issue.field);
  if (!itemMatch) return { value: (fields as unknown as Record<string, unknown>)[issue.field] };
  const [, identity, member] = itemMatch;
  const extractedItems = Array.isArray(fields.items) ? fields.items : [];
  const extractedItem = extractedItems.find((item) => item.operationId === identity || item.id === identity);
  const currentItem = current.items.find((item) => item.id === extractedItem?.id || item.id === identity);
  let value: unknown = extractedItem;
  if (member && extractedItem) value = member === 'weight' ? { weight: extractedItem.weight, weightUnit: extractedItem.weightUnit } : extractedItem[member as keyof typeof extractedItem];
  return { value, ...(currentItem ? { item: currentItem } : {}) };
}

function toFeedback(issues: FormValidationIssue[], fields: ExtractedInfoFields, current: ExpressFormInput): ValidationFeedback[] {
  return issues.map((issue) => {
    const target = getAttemptedValue(fields, issue, current);
    const itemMatch = /^items\[([^\]]+)\]/u.exec(issue.field);
    const extractedItem = itemMatch ? fields.items?.find((item) => item.operationId === itemMatch[1] || item.id === itemMatch[1]) : undefined;
    return {
      field: issue.field,
      rejectedValue: target.value,
      code: issue.code,
      reason: issue.message,
      condition: issue.message,
      ...(extractedItem || target.item ? { relatedContext: {
        ...(extractedItem ? { operationId: extractedItem.operationId, itemOperation: extractedItem.operation, itemId: typeof extractedItem.id === 'string' ? extractedItem.id : undefined, itemName: extractedItem.name || undefined } : {}),
        ...(target.item ? { itemId: target.item.id, itemName: target.item.name, acceptedQuantity: target.item.quantity, acceptedWeight: target.item.weight, acceptedWeightUnit: target.item.weightUnit, acceptedDimensions: target.item.dimensions } : {}),
      } } : {}),
    };
  });
}

function filterRepairFields(result: InformationExtractionResult, feedback: ValidationFeedback[], current: ExpressFormInput): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  const allowedScalars = new Set(feedback.map((item) => item.field).filter((field) => ['pickup', 'destination', 'deliveryTime', 'notes'].includes(field)));
  for (const field of allowedScalars) {
    const candidate = (result.fields as unknown as Record<string, unknown>)[field];
    if (candidate !== null && candidate !== undefined) output[field] = candidate;
  }
  const repairOperations = new Map<string, { operation: ItemOperation; itemId?: string; fields: Set<string> }>();
  for (const item of feedback) {
    const operationId = item.relatedContext?.operationId;
    const operation = item.relatedContext?.itemOperation;
    if (typeof operationId === 'string' && operation && ['ADD', 'UPDATE', 'REMOVE'].includes(operation)) {
      const currentOperation = repairOperations.get(operationId) || { operation, fields: new Set<string>() };
      if (typeof item.relatedContext?.itemId === 'string') currentOperation.itemId = item.relatedContext.itemId;
      const member = /^items\[[^\]]+\]\.(name|quantity|weight|weightUnit|dimensions)$/u.exec(item.field)?.[1];
      if (member === 'weight' || member === 'weightUnit') { currentOperation.fields.add('weight'); currentOperation.fields.add('weightUnit'); }
      else if (member) currentOperation.fields.add(member);
      repairOperations.set(operationId, currentOperation);
    }
  }
  const repairedItems = Array.isArray(result.fields.items) ? result.fields.items.flatMap((item) => {
    const original = repairOperations.get(item.operationId);
    if (!original) return [];
    // Gemini must preserve the rejected operation's meaning in REPAIR.
    if (item.operation !== original.operation) return [];
    // An ambiguous target cannot be repaired by Gemini guessing an ID. Only a
    // later customer message can disambiguate an UPDATE/REMOVE target.
    if (feedback.some((issue) => issue.code === 'ITEM_TARGET_UNCLEAR' && issue.relatedContext?.operationId === item.operationId)) return [];
    const existingId = original.itemId && current.items.some((draftItem) => draftItem.id === original.itemId)
      ? original.itemId
      : typeof item.id === 'string' && current.items.some((draftItem) => draftItem.id === item.id) ? item.id : undefined;
    // Preserve ADD in Gemini's repair contract, but apply a partial ADD as an
    // UPDATE to its already-created draft item so it cannot create a duplicate.
    const operation: ItemOperation = original.operation === 'ADD' && existingId ? 'UPDATE' : original.operation;
    const id = operation === 'ADD' ? original.itemId || (typeof item.id === 'string' ? item.id : null) : existingId || (typeof item.id === 'string' ? item.id : null);
    const repaired: Record<string, unknown> = { operationId: item.operationId, operation, id };
    for (const key of original.fields) {
      const candidate = item[key as keyof typeof item];
      if (candidate !== null && candidate !== undefined) repaired[key] = candidate;
    }
    return Object.keys(repaired).some((key) => !['operationId', 'operation', 'id'].includes(key)) ? [repaired as unknown as typeof item] : [];
  }) : [];
  if (repairedItems.length) output.items = repairedItems;
  return output;
}

function draftForRepair(draft: ExpressFormInput, feedback: ValidationFeedback[]): Partial<ExpressFormInput> {
  const partial: Partial<ExpressFormInput> = {};
  for (const field of ['pickup', 'destination', 'deliveryTime', 'notes'] as const) {
    if (feedback.some((issue) => issue.field === field)) partial[field] = draft[field];
  }
  const itemIds = new Set(feedback.map((issue) => issue.relatedContext?.itemId).filter((id): id is string => typeof id === 'string'));
  if (itemIds.size) {
    // Include only the failed item(s); the rest of each item is adjacent context.
    partial.items = draft.items.filter((item) => itemIds.has(item.id)).map((item) => ({ ...item }));
  }
  return partial;
}

function mergeIssues(...groups: FormValidationIssue[][]): FormValidationIssue[] {
  const seen = new Set<string>();
  return groups.flat().filter((issue) => {
    const key = `${issue.field}:${issue.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function makeFailureOutcome(session: ExpressBasicSession, traceSteps: AITraceStep[], validation: FormValidationResult, attempts: { extract: number; repair: number }): InformationExtractionOutcome {
  const rejected = mergeIssues(validation.rejected, session.pendingUpdateIssues || []);
  const currentValidation: FormValidationResult = {
    status: rejected.length ? 'NEED_CLARIFICATION' : validation.status,
    accepted: validation.accepted,
    rejected,
  };
  session.lastValidation = structuredClone(currentValidation);
  return { status: 'SYSTEM_ERROR', complete: false, replySource: 'RULE_FALLBACK', draft: session.draft, validation: currentValidation, reply: EXPRESS_REPLIES.fallback, traceSteps, attempts };
}

export async function processInformationExtraction(
  session: ExpressBasicSession,
  customerMessage: string,
  history: Array<{ role: string; content: string }>,
  call: ModelCall,
): Promise<InformationExtractionOutcome> {
  const traceSteps: AITraceStep[] = [];
  const attempts = { extract: 0, repair: 0 };
  const initialDraftValidation = validateExpressDraft(session.draft);
  const initialRejected = mergeIssues(initialDraftValidation.rejected, session.pendingUpdateIssues || []);
  const initialValidation: FormValidationResult = {
    status: initialRejected.length ? 'NEED_CLARIFICATION' : initialDraftValidation.status,
    accepted: initialDraftValidation.accepted,
    rejected: initialRejected,
  };
  let pendingFailedIssues: FormValidationIssue[] = [...(session.pendingUpdateIssues || [])];

  const invoke = async (mode: 'EXTRACT' | 'REPAIR', validationFeedback: ValidationFeedback[] = [], currentDraft?: Partial<ExpressFormInput>) => {
    const originalOperations = mode === 'REPAIR'
      ? [...new Map(validationFeedback.flatMap((feedback) => {
        const operationId = feedback.relatedContext?.operationId;
        const operation = feedback.relatedContext?.itemOperation;
        if (typeof operationId !== 'string' || !operation) return [];
        return [[operationId, { operationId, operation, itemId: feedback.relatedContext?.itemId ?? null } as const]];
      })).values()]
      : undefined;
    const input = { mode, ...(originalOperations ? { originalOperations } : {}), customerMessage, history, currentDraft: currentDraft ?? session.draft, ...(mode === 'REPAIR' ? { validationFeedback } : {}) };
    const started = Date.now();
    if (mode === 'EXTRACT') attempts.extract++;
    else attempts.repair++;
    let rawOutput: unknown = null;
    try {
      const output = await call(INFORMATION_EXTRACTION_SYSTEM, input, INFORMATION_EXTRACTION_SCHEMA, ThinkingLevel.MINIMAL);
      const elapsedMs = Date.now() - started;
      rawOutput = typeof output.detail.rawOutput === 'string' ? output.detail.rawOutput : output.value;
      const parsed = validateInformationResult(output.value);
      traceSteps.push({
        node: mode === 'EXTRACT' ? 'info_extraction' : 'info_repair',
        status: 'ok',
        reason: `INFO_${mode}_DONE`,
        elapsedMs,
        detail: safeDetail({
          input,
          systemPrompt: INFORMATION_EXTRACTION_SYSTEM,
          jsonSchema: JSON.stringify(INFORMATION_EXTRACTION_SCHEMA),
          rawOutput,
          parsedOutput: parsed,
          ...valuesSummary(parsed.fields),
          ...metrics(output.detail),
          elapsedMs,
        }),
      });
      return parsed;
    } catch (error) {
      const elapsedMs = Date.now() - started;
      const code = errorCode(error);
      const errorDetailValue = error instanceof ChainError ? error.detail : {};
      const failedRawOutput = rawOutput ?? (typeof errorDetailValue.rawOutput === 'string' ? errorDetailValue.rawOutput : null);
      traceSteps.push({ node: mode === 'EXTRACT' ? 'info_extraction' : 'info_repair', status: 'error', reason: code, elapsedMs, detail: safeDetail({ input, systemPrompt: INFORMATION_EXTRACTION_SYSTEM, jsonSchema: JSON.stringify(INFORMATION_EXTRACTION_SCHEMA), rawOutput: failedRawOutput, errorCode: code, error: error instanceof ChainError ? { code: error.code, detail: error.detail } : errorDetail(error), ...metrics(errorDetailValue), elapsedMs }) });
      throw error;
    }
  };

  try {
    const extracted = await invoke('EXTRACT');
    const resolvedFields = removeNullPatchValues(extracted.fields);
    const addressUpdates: Partial<Record<'pickup' | 'destination', import('../../../modules/forms/express/types').ExpressAddressResolutionState>> = {};
    for (const field of ['pickup', 'destination'] as const) {
      const raw = resolvedFields[field];
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const resolution = await resolveExpressBasicAddress(session.draft, field, raw, 'CHAT', call);
      traceSteps.push(...resolution.traceSteps);
      addressUpdates[field] = resolution.state;
      if (resolution.valueToSave) resolvedFields[field] = resolution.valueToSave;
      else delete resolvedFields[field];
    }
    const first = updateDraft(session, resolvedFields, 'CHAT', addressUpdates);
    clearResolvedPendingUpdateIssues(session, first.acceptedFields);
    rememberPendingUpdateIssues(session, first.rejectedFields);
    const unresolvedQuantity = extracted.unresolvedFields.filter((field) => /(?:items?|quantity|weight|package|kiện|cân nặng)/iu.test(field));
    if (unresolvedQuantity.length) {
      const targetItem = (extracted.fields.items || []).find((item) => item.operation === 'UPDATE' && typeof item.id === 'string' && session.draft.items.some((draftItem) => draftItem.id === item.id));
      const issue: FormValidationIssue = {
        field: targetItem?.id ? `items[${targetItem.id}].quantity` : 'items[unresolved].quantity',
        code: 'QUANTITY_REQUIRED',
        message: 'Vui lòng cho biết số kiện và cân nặng là của mỗi kiện hay của cả nhóm ạ.',
      };
      rememberPendingUpdateIssues(session, [issue]);
    }
    pendingFailedIssues = [...(session.pendingUpdateIssues || [])];
    traceSteps.push({ node: 'info_validation', status: first.rejectedFields.length ? 'info' : 'ok', reason: first.rejectedFields.length ? 'EXTRACT_FIELDS_REJECTED_BY_RULE_BASE' : 'EXTRACT_FIELDS_VALIDATED', detail: safeDetail({ status: first.rejectedFields.length ? 'FAIL' : first.acceptedFields.length ? 'PASS' : 'MISSING', accepted: first.acceptedFields, rejected: first.rejectedFields, versionBefore: first.versionBefore, versionAfter: first.versionAfter }) });
    traceSteps.push({ node: 'draft_update', status: first.changedFields.length ? 'ok' : 'info', reason: first.changedFields.length ? 'EXTRACT_PASS_FIELDS_SAVED' : 'EXTRACT_NO_ACCEPTED_CHANGE', detail: safeDetail({ acceptedFields: first.acceptedFields, changedFields: first.changedFields, rejectedFields: first.rejectedFields, versionBefore: first.versionBefore, versionAfter: first.versionAfter }) });

    const addressFailures = first.rejectedFields.filter((issue) => {
      const field = issue.field;
      if (field !== 'pickup' && field !== 'destination') return false;
      const state = addressUpdates[field] || session.draft.addressResolution?.[field];
      return Boolean(state && state.status !== 'RESOLVED');
    });
    const repairableIssues = first.rejectedFields.filter((issue) => !addressFailures.includes(issue));
    if (repairableIssues.length && attempts.repair < MAX_ATTEMPTS) {
      const feedback = toFeedback(repairableIssues, extracted.fields, session.draft);
      const repairDraft = draftForRepair(session.draft, feedback);
      traceSteps.push({ node: 'info_validation', status: 'info', reason: 'REPAIR_FEEDBACK_PREPARED', detail: safeDetail({ validationFeedback: feedback, repairDraft }) });
      try {
        const repaired = await invoke('REPAIR', feedback, repairDraft);
        const repairPatch = filterRepairFields(repaired, feedback, session.draft);
        const second = updateDraft(session, repairPatch, 'CHAT');
        clearResolvedPendingUpdateIssues(session, second.acceptedFields);
        rememberPendingUpdateIssues(session, mergeIssues(addressFailures, second.rejectedFields));
        pendingFailedIssues = [...(session.pendingUpdateIssues || [])];
        traceSteps.push({ node: 'info_repair_validation', status: second.rejectedFields.length ? 'info' : 'ok', reason: second.rejectedFields.length ? 'REPAIR_FIELDS_STILL_FAIL' : Object.keys(repairPatch).length ? 'REPAIR_FIELDS_VALIDATED' : 'REPAIR_NO_ALLOWED_FIELD_RETURNED', detail: safeDetail({ status: second.rejectedFields.length ? 'FAIL' : Object.keys(repairPatch).length ? 'PASS' : 'MISSING', allowedRepairFields: feedback.map((item) => item.field), appliedRepairFields: second.acceptedFields, rejected: second.rejectedFields, draftVersion: second.versionAfter }) });
        traceSteps.push({ node: 'draft_update', status: second.changedFields.length ? 'ok' : 'info', reason: second.changedFields.length ? 'REPAIR_PASS_FIELDS_SAVED' : 'REPAIR_NO_DRAFT_CHANGE', detail: safeDetail({ acceptedFields: second.acceptedFields, changedFields: second.changedFields, rejectedFields: second.rejectedFields, versionBefore: second.versionBefore, versionAfter: second.versionAfter }) });
      } catch {
        // A failed REPAIR never rolls back fields accepted in EXTRACT.
        rememberPendingUpdateIssues(session, mergeIssues(addressFailures, repairableIssues));
        pendingFailedIssues = [...(session.pendingUpdateIssues || [])];
      }
    }
  } catch {
    return makeFailureOutcome(session, traceSteps, initialValidation, attempts);
  }

  const finalDraftValidation = validateExpressDraft(session.draft);
  pendingFailedIssues = [...(session.pendingUpdateIssues || pendingFailedIssues)];
  const requiredClarifications = mergeIssues(pendingFailedIssues, finalDraftValidation.rejected);
  const complete = finalDraftValidation.status === 'VALID' && requiredClarifications.length === 0;
  const validation: FormValidationResult = { status: complete ? 'VALID' : 'NEED_CLARIFICATION', accepted: finalDraftValidation.accepted, rejected: requiredClarifications };
  session.lastValidation = structuredClone(validation);
  traceSteps.push({ node: 'order_completeness', status: complete ? 'ok' : 'info', reason: complete ? 'ORDER_DRAFT_COMPLETE_FOR_QUOTE' : 'ORDER_DRAFT_NEEDS_CUSTOMER_INFO', detail: safeDetail({ status: complete ? 'PASS' : 'MISSING', complete, draft: session.draft, validation }) });

  if (complete) {
    return { status: 'DONE', complete: true, replySource: 'RULE_BASE', draft: session.draft, validation, reply: '', traceSteps, attempts };
  }

  const clarification = await clarifyInformation({ customerMessage, history, draft: session.draft, issues: requiredClarifications, call });
  traceSteps.push(...clarification.traceSteps);
  return { status: clarification.systemError ? 'SYSTEM_ERROR' : 'NEED_CUSTOMER_INFO', complete: false, replySource: clarification.systemError ? 'RULE_BASE' : 'GEMINI', draft: session.draft, validation, reply: clarification.reply || buildRuleBaseClarification(requiredClarifications), traceSteps, attempts };
}

export function buildRuleBaseClarification(issues: FormValidationIssue[]): string {
  const messages = [...new Set(issues.map((issue) => issue.message).filter(Boolean))];
  return messages.length
    ? `Để tiếp tục hỗ trợ, anh/chị vui lòng bổ sung hoặc chỉnh lại thông tin sau:\n${messages.map((message) => `• ${message}`).join('\n')}`
    : 'Để tiếp tục hỗ trợ, anh/chị vui lòng bổ sung thông tin vận chuyển còn thiếu ạ.';
}
