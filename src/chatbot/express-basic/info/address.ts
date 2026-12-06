import { ChainError, safeDetail } from '../../chains/trace';
import type { AITraceStep } from '../../../shared/types';
import { normalizeAddress } from '../../services/address';
import { resolveAgentAddress } from '../../services/agent-address';
import { callGemini, ThinkingLevel, type ModelCall } from '../../services/gemini-client';
import { validateExpressForm } from '../../../modules/forms/express/validator';
import { extractGoogleMapsMetadata, parseGoogleMapsLocation, removeVietnameseDiacritics, type GoogleMapsMetadata } from '../../../shared/data/vnAdministrative';
import { isNotValidAddress } from '../../extraction/express';
import { resolveAddressForDraft } from '../../validation/field-check';
import type { ExpressAddressResolutionState, ExpressFormInput, FormValidationIssue } from '../../../modules/forms/express/types';

export type ExpressAddressField = 'pickup' | 'destination';
export type ExpressAddressSource = 'CHAT' | 'FORM';

export interface ExpressAddressResolution {
  field: ExpressAddressField;
  state: ExpressAddressResolutionState;
  valueToSave: string | null;
  traceSteps: AITraceStep[];
  geminiCalls: number;
  tokenUsage: { promptTokenCount: number; candidatesTokenCount: number; totalTokenCount: number };
}

const isUrl = (value: string) => /https?:\/\//iu.test(value);
const isCoordinate = (value: string) => /(?:@|q=|loc:)?-?\d{1,2}\.\d{3,8}[,\s]+-?\d{1,3}\.\d{3,8}/iu.test(value);
const isTooGeneric = (value: string) => /^(?:khu vực|trung tâm)\b/iu.test(value.trim());
const genericPlaceWords = new Set(['benh', 'vien', 'hospital', 'truong', 'hoc', 'school', 'hotel', 'khach', 'san', 'landmark', 'center', 'centre', 'mall', 'building', 'tower', 'residence', 'residences', 'ben', 'xe', 'airport', 'international', 'quoc', 'te', 'phuong', 'xa', 'thi', 'tran', 'quan', 'huyen', 'tinh', 'thanh', 'ha', 'noi', 'ho', 'chi', 'minh', 'hai', 'phong', 'da', 'nang']);
function preservesMapsPlaceName(address: string, placeName: string): boolean {
  const tokens = removeVietnameseDiacritics(placeName).toLowerCase().match(/[a-z0-9]+/gu) || [];
  const distinctive = tokens.filter((token) => (token.length >= 3 || /^\d{2,}$/u.test(token)) && !genericPlaceWords.has(token));
  if (!distinctive.length) return false;
  const normalizedAddress = removeVietnameseDiacritics(address).toLowerCase();
  const matched = distinctive.filter((token) => new RegExp(`(?:^|[^a-z0-9])${token.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:$|[^a-z0-9])`, 'u').test(normalizedAddress));
  return matched.length >= Math.min(2, distinctive.length);
}
const issueFor = (field: ExpressAddressField, raw: string, code = 'ADDRESS_NEED_CLARIFICATION'): FormValidationIssue => ({
  field,
  code,
  message: `Chưa xác định được ${field === 'pickup' ? 'địa chỉ lấy hàng' : 'địa chỉ giao hàng'} đủ cụ thể. Vui lòng gửi địa chỉ bằng chữ, gồm tên đường hoặc địa điểm cụ thể.`,
});

function makeMinCall(call: ModelCall, usage: ExpressAddressResolution['tokenUsage'], counter: { value: number }): ModelCall {
  return async (system, input, schema) => {
    counter.value++;
    const output = await call(system, input, schema, ThinkingLevel.MINIMAL);
    const metadata = output.detail?.metadata && typeof output.detail.metadata === 'object'
      ? output.detail.metadata as Record<string, unknown>
      : {};
    for (const key of ['promptTokenCount', 'candidatesTokenCount', 'totalTokenCount'] as const) {
      const value = metadata[key];
      if (typeof value === 'number' && Number.isFinite(value)) usage[key] += value;
    }
    return output;
  };
}

/**
 * Shared address adapter for Express Basic chat and linked form updates.
 * Keeps the original input as a reference and only returns a value for the
 * OrderDraft after existing address Rule Base checks accept the candidate.
 */
export async function resolveExpressBasicAddress(
  currentDraft: ExpressFormInput,
  field: ExpressAddressField,
  rawAddress: string,
  source: ExpressAddressSource,
  call: ModelCall = callGemini,
  shouldContinue?: () => Promise<boolean> | boolean,
): Promise<ExpressAddressResolution> {
  const started = Date.now();
  const traceSteps: AITraceStep[] = [];
  const usage = { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
  const callCounter = { value: 0 };
  const normalizedInput = rawAddress.trim();
  const inputType = isUrl(normalizedInput) || isCoordinate(normalizedInput) ? 'GOOGLE_MAPS' : 'TEXT';
  traceSteps.push({ node: 'address_resolution_start', status: 'info', reason: 'ADDRESS_RESOLUTION_STARTED', detail: safeDetail({ source, field, inputType, rawAddress: normalizedInput }) });

  const existing = currentDraft.addressResolution?.[field];
  if (existing?.status === 'RESOLVED' && (existing.rawAddress.trim() === normalizedInput || existing.normalizedAddress === normalizedInput)) {
    traceSteps.push({ node: 'address_resolution_result', status: existing.status === 'RESOLVED' ? 'ok' : 'info', reason: 'ADDRESS_UNCHANGED_SKIP_RESOLUTION', detail: safeDetail({ source, field, inputType, rawAddress: normalizedInput, normalizedAddress: existing.normalizedAddress, previousStatus: existing.status, elapsedMs: Date.now() - started, geminiCalls: 0 }) });
    return { field, state: existing, valueToSave: existing.status === 'RESOLVED' ? existing.normalizedAddress : null, traceSteps, geminiCalls: 0, tokenUsage: usage };
  }
  if (currentDraft[field].trim() === normalizedInput && existing?.status !== 'UNRESOLVED' && existing?.status !== 'ERROR') {
    const state: ExpressAddressResolutionState = { rawAddress: normalizedInput, normalizedAddress: currentDraft[field], status: 'RESOLVED', source: 'UNCHANGED_DRAFT', reason: 'ADDRESS_ALREADY_ACCEPTED' };
    traceSteps.push({ node: 'address_resolution_result', status: 'ok', reason: 'ADDRESS_UNCHANGED_SKIP_RESOLUTION', detail: safeDetail({ source, field, inputType, rawAddress: normalizedInput, normalizedAddress: currentDraft[field], elapsedMs: Date.now() - started, geminiCalls: 0 }) });
    return { field, state, valueToSave: currentDraft[field], traceSteps, geminiCalls: 0, tokenUsage: usage };
  }

  let candidate = normalizedInput;
  let resolutionSource = 'LEGACY_NORMALIZE_ADDRESS';
  let failureReason = '';
  let mapsContext: GoogleMapsMetadata | undefined;
  let needsMapsEnrichment = false;
  const addressTrace: AITraceStep[] = [];
  const minCall = makeMinCall(async (system, input, schema, level) => {
    if (shouldContinue && !await shouldContinue()) throw new Error('EXPRESS_BASIC_SUPERSEDED');
    const result = await call(system, input, schema, level);
    if (shouldContinue && !await shouldContinue()) throw new Error('EXPRESS_BASIC_SUPERSEDED');
    return result;
  }, usage, callCounter);
  try {
    if (inputType === 'GOOGLE_MAPS') {
      if (isUrl(normalizedInput)) {
        const maps = await resolveAgentAddress(normalizedInput, field);
        const finalUrl = typeof maps.mapsResolution?.finalUrl === 'string' ? maps.mapsResolution.finalUrl : normalizedInput;
        const metadata = extractGoogleMapsMetadata(finalUrl);
        const parsed = parseGoogleMapsLocation(finalUrl);
        traceSteps.push({ node: 'google_maps_parsing', status: maps.mapsResolution?.parserMatched ? 'ok' : 'info', reason: maps.reason, detail: safeDetail({ source, field, rawAddress: normalizedInput, finalUrl, parserMatched: maps.mapsResolution?.parserMatched ?? false, metadata, mapsResolution: maps.mapsResolution, parsedAddress: parsed?.address || maps.address }) });
        if (!maps.mapsResolution) failureReason = maps.reason || 'MAPS_URL_NOT_ALLOWLISTED';
        else if (metadata.placeName) {
          candidate = metadata.placeName;
          mapsContext = metadata;
          resolutionSource = 'DCE_MAPS_PLACE_NAME';
          const explicitWard = /(?:^|[,\s])(?:phường|xã|thị trấn|p\.|x\.)\s+[\p{L}\d]/iu.test(candidate);
          const specific = resolveAddressForDraft(candidate).addressReady && !isNotValidAddress(candidate);
          needsMapsEnrichment = !explicitWard || !specific || isTooGeneric(candidate);
        } else {
          // Local coordinate polygons describe a broad area, not an exact collection/delivery point.
          failureReason = 'MAPS_COORDINATES_NEED_PLACE_NAME';
        }
      } else {
        const parsed = parseGoogleMapsLocation(normalizedInput);
        const metadata = extractGoogleMapsMetadata(normalizedInput);
        traceSteps.push({ node: 'google_maps_parsing', status: 'info', reason: 'COORDINATE_IS_NOT_AN_EXACT_ADDRESS', detail: safeDetail({ source, field, rawAddress: normalizedInput, parsedAddress: parsed?.address || null, metadata, hasWardCommune: parsed?.hasWardCommune ?? false, apiVerified: false }) });
        failureReason = 'MAPS_COORDINATES_NEED_PLACE_NAME';
      }
    }

    if (!failureReason) {
      const normalized = await normalizeAddress(candidate, minCall, (step) => addressTrace.push(step), field, mapsContext ? { forceGemini: needsMapsEnrichment, mapsContext } : undefined);
      traceSteps.push(...addressTrace.map((step) => ({ ...step, detail: safeDetail({ source, field, ...((step.detail && typeof step.detail === 'object') ? step.detail as Record<string, unknown> : {}) }) })));
      traceSteps.push({ node: 'address_lookup', status: addressTrace.some((step) => ['DCE_LOOKUP', 'DCE_LOCAL_LOOKUP_MATCH'].includes(step.reason || '')) ? 'ok' : 'info', reason: addressTrace.find((step) => step.node === 'address_enrichment')?.reason || resolutionSource, detail: safeDetail({ source, field, rawAddress: normalizedInput, lookupCandidate: candidate, lookupMethod: resolutionSource, apiVerified: false }) });
      const next = typeof normalized.resolvedAddress === 'string' && normalized.resolvedAddress.trim()
        ? normalized.resolvedAddress.trim()
        : normalized.address.trim();
      const normalizationError = addressTrace.find((step) => step.status === 'error');
      traceSteps.push({ node: 'address_normalization', status: normalizationError ? 'error' : next ? 'ok' : 'info', reason: normalizationError?.reason || normalized.addressResolution || 'ADDRESS_NORMALIZATION_RETURNED_RAW', detail: safeDetail({ source, field, rawAddress: normalizedInput, normalizedAddress: next || null, method: resolutionSource, hasWardCommune: normalized.hasWardCommune, addressReady: normalized.addressReady, geminiCalls: callCounter.value, tokenUsage: usage }) });
      if (normalizationError) failureReason = normalizationError.reason || 'ADDRESS_NORMALIZATION_ERROR';
      else if (!next || isTooGeneric(next)) failureReason = 'ADDRESS_RESULT_TOO_GENERIC';
      else if (mapsContext?.placeName && !preservesMapsPlaceName(next, mapsContext.placeName)) failureReason = 'MAPS_PLACE_NAME_NOT_PRESERVED';
      else candidate = next;
    }
  } catch (error) {
    failureReason = error instanceof Error && error.message === 'EXPRESS_BASIC_SUPERSEDED'
      ? 'HUMAN_PAUSE_SUPERSEDED'
      : error instanceof ChainError && error.code === 'GEMINI_TIMEOUT'
      ? 'GEMINI_TIMEOUT'
      : /timeout/iu.test(error instanceof Error ? `${error.name} ${error.message}` : String(error)) ? 'GEMINI_TIMEOUT' : 'ADDRESS_RESOLUTION_ERROR';
    traceSteps.push({ node: 'address_normalization', status: 'error', reason: failureReason, elapsedMs: Date.now() - started, detail: safeDetail({ source, field, rawAddress: normalizedInput, error: error instanceof Error ? { name: error.name, message: error.message } : String(error), thinkingLevel: ThinkingLevel.MINIMAL, geminiCalls: callCounter.value, tokenUsage: usage }) });
  }

  if (!failureReason) {
    const validation = validateExpressForm({ ...currentDraft, [field]: candidate });
    const issue = validation.rejected.find((item) => item.field === field);
    traceSteps.push({ node: 'address_validation', status: issue ? 'info' : 'ok', reason: issue?.code || 'ADDRESS_ACCEPTED_BY_RULE_BASE', detail: safeDetail({ source, field, inputType, rawAddress: normalizedInput, normalizedAddress: candidate, accepted: !issue, issue: issue || null }) });
    if (issue) failureReason = issue.code;
  }

  if (failureReason) {
    const status = failureReason === 'GEMINI_TIMEOUT' || failureReason.endsWith('_ERROR') ? 'ERROR' : 'UNRESOLVED';
    const issue = issueFor(field, normalizedInput, failureReason);
    const state: ExpressAddressResolutionState = { rawAddress: normalizedInput, normalizedAddress: null, status, source: resolutionSource, reason: failureReason, issue };
    traceSteps.push({ node: 'address_validation', status: 'info', reason: failureReason, detail: safeDetail({ source, field, inputType, rawAddress: normalizedInput, normalizedAddress: null, accepted: false, issue }) });
    traceSteps.push({ node: 'address_resolution_result', status: status === 'ERROR' ? 'error' : 'info', reason: failureReason, elapsedMs: Date.now() - started, detail: safeDetail({ source, field, inputType, rawAddress: normalizedInput, normalizedAddress: null, status, method: resolutionSource, geminiCalls: callCounter.value, tokenUsage: usage }) });
    return { field, state, valueToSave: null, traceSteps, geminiCalls: callCounter.value, tokenUsage: usage };
  }

  const state: ExpressAddressResolutionState = { rawAddress: normalizedInput, normalizedAddress: candidate, status: 'RESOLVED', source: resolutionSource, reason: 'ADDRESS_ACCEPTED_BY_RULE_BASE' };
  traceSteps.push({ node: 'address_resolution_result', status: 'ok', reason: state.reason!, elapsedMs: Date.now() - started, detail: safeDetail({ source, field, inputType, rawAddress: normalizedInput, normalizedAddress: candidate, status: state.status, method: resolutionSource, geminiCalls: callCounter.value, tokenUsage: usage }) });
  return { field, state, valueToSave: candidate, traceSteps, geminiCalls: callCounter.value, tokenUsage: usage };
}

