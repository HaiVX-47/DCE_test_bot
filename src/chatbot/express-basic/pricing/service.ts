import { createHash } from 'node:crypto';
import { safeDetail } from '../../chains/trace';
import type { AITraceStep } from '../../../shared/types';
import { calculateDCExpressPriceFromShippingInfo } from '../../../modules/pricing/engine';
import { pricingState } from '../../../modules/pricing/state';
import { validateExpressDraft } from '../draft';
import type { ExpressBasicSession } from '../types';
import { adaptExpressDraftToPricing } from './adapter';
import { buildQuoteReply } from './replies';
import type { PublicQuoteRecord, QuoteCalculationInput, QuoteCalculationOutcome, QuoteRecord } from './types';

const hashPricingContext = () => createHash('sha256').update(JSON.stringify(pricingState.activeStandardRoutes)).digest('hex');
const quoteIsUnexpired = (quote: QuoteRecord, now = Date.now()) => quote.expiresAt === null || quote.expiresAt > now;
const mergeIssues = (issues: QuoteCalculationOutcome['validation']['rejected'], pending: ExpressBasicSession['pendingUpdateIssues']) => {
  const seen = new Set<string>();
  return [...issues, ...(pending || [])].filter((issue) => {
    const key = `${issue.field}:${issue.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export function getCurrentValidation(session: ExpressBasicSession) {
  const base = validateExpressDraft(session.draft);
  const rejected = mergeIssues(base.rejected, session.pendingUpdateIssues || []);
  return { status: rejected.length ? 'NEED_CLARIFICATION' as const : 'VALID' as const, accepted: base.accepted, rejected };
}

export function getValidCurrentQuote(session: ExpressBasicSession, now = Date.now()): QuoteRecord | null {
  if (session.status !== 'ACTIVE' || (session.pendingUpdateIssues || []).length) return null;
  const validation = getCurrentValidation(session);
  const quote = session.quoteHistory.at(-1);
  if (validation.status !== 'VALID' || !quote || quote.status !== 'SUCCESS') return null;
  if (quote.draftVersion !== session.draftVersion || quote.pricingContextHash !== hashPricingContext() || !quoteIsUnexpired(quote, now)) return null;
  return quote;
}

export function buildPublicQuoteHistory(session: ExpressBasicSession, limit = 5) {
  return session.quoteHistory.slice(-limit).map((quote) => ({
    quoteVersion: quote.quoteVersion,
    draftVersion: quote.draftVersion,
    status: quote.status,
    source: quote.source,
    services: quote.services.map((service) => ({ ...service })),
    surcharges: quote.surcharges.map((surcharge) => ({ ...surcharge })),
    changedFields: [...quote.changedFields],
    reply: quote.reply,
    createdAt: quote.createdAt,
    expiresAt: quote.expiresAt,
  }));
}

export function toPublicQuote(quote: QuoteRecord): PublicQuoteRecord {
  const { pricingContextHash: _internalFingerprint, draftSnapshot: _snapshot, ...publicQuote } = quote;
  return structuredClone(publicQuote);
}

function changedFieldsFromSnapshot(current: ExpressBasicSession['draft'], previous?: QuoteRecord): string[] {
  if (!previous) return [];
  const fields: string[] = [];
  for (const key of ['pickup', 'destination', 'deliveryTime', 'notes'] as const) {
    if (current[key] !== previous.draftSnapshot[key]) fields.push(key);
  }
  if (JSON.stringify(current.items) !== JSON.stringify(previous.draftSnapshot.items)) fields.push('items');
  return fields;
}

function skipped(session: ExpressBasicSession, validation: QuoteCalculationOutcome['validation'], reason: string, detail: Record<string, unknown> = {}): QuoteCalculationOutcome {
  return {
    quote: null,
    created: false,
    validation,
    traceSteps: [{ node: 'pricing_eligibility', status: 'skip', reason, detail: safeDetail({ draftVersion: session.draftVersion, previousQuoteVersion: session.quoteHistory.at(-1)?.quoteVersion || 0, eligible: false, ...detail }) }],
  };
}

/** Calculate and persist one quote while the caller holds the session lock. Never sends a message. */
export function maybeGenerateQuote(session: ExpressBasicSession, context: QuoteCalculationInput): QuoteCalculationOutcome {
  const validation = getCurrentValidation(session);
  if (session.status !== 'ACTIVE') return skipped(session, validation, 'SESSION_CLOSED');
  if (validation.status !== 'VALID' || validation.rejected.length) return skipped(session, validation, session.pendingUpdateIssues.length ? 'PENDING_UPDATE' : 'DRAFT_INCOMPLETE', { rejectedFields: validation.rejected.map((issue) => issue.field) });

  const contextHash = hashPricingContext();
  const previousQuote = session.quoteHistory.at(-1);
  if (previousQuote && previousQuote.draftVersion === session.draftVersion && previousQuote.pricingContextHash === contextHash && quoteIsUnexpired(previousQuote) && !context.forceRefresh) {
    return {
      quote: previousQuote,
      created: false,
      validation,
      traceSteps: [{ node: 'pricing_eligibility', status: 'skip', reason: 'DRAFT_UNCHANGED', detail: safeDetail({ draftVersion: session.draftVersion, previousQuoteVersion: previousQuote.quoteVersion, eligible: false, reusedCurrentQuote: previousQuote.status === 'SUCCESS' }) }],
    };
  }

  const traceSteps: AITraceStep[] = [{ node: 'pricing_eligibility', status: 'ok', reason: previousQuote && previousQuote.draftVersion === session.draftVersion ? 'PRICING_CONTEXT_CHANGED_OR_REFRESH_REQUESTED' : 'DRAFT_COMPLETE_AND_CHANGED', detail: safeDetail({ draftVersion: session.draftVersion, previousQuoteVersion: previousQuote?.quoteVersion || 0, eligible: true, source: context.source }) }];
  const adapted = adaptExpressDraftToPricing(session.draft);
  if (!adapted.ok) {
    traceSteps.push({ node: 'pricing_adapter', status: 'skip', reason: 'LEGACY_PRICING_INPUT_NOT_EXACTLY_REPRESENTABLE', detail: safeDetail({ reason: adapted.reason, itemCount: session.draft.items.length }) });
    const createdAt = Date.now();
    const record: QuoteRecord = {
      quoteVersion: (previousQuote?.quoteVersion || 0) + 1,
      draftVersion: session.draftVersion,
      status: 'UNAVAILABLE', source: context.source,
      draftSnapshot: structuredClone(session.draft), services: [], surcharges: [],
      changedFields: context.changedFields?.length ? [...context.changedFields] : changedFieldsFromSnapshot(session.draft, previousQuote),
      reply: '', createdAt, expiresAt: null, pricingContextHash: contextHash,
    };
    record.reply = buildQuoteReply(record, [...session.quoteHistory].reverse().find((quote) => quote.status === 'SUCCESS')).reply;
    session.quoteHistory.push(record);
    traceSteps.push({ node: 'pricing_calculation', status: 'skip', reason: 'PRICING_UNAVAILABLE', detail: safeDetail({ status: record.status, reason: adapted.reason }) });
    traceSteps.push({ node: 'quote_history_update', status: 'ok', reason: 'QUOTE_VERSION_RECORDED', detail: { quoteVersion: record.quoteVersion, draftVersion: record.draftVersion, source: record.source, status: record.status } });
    traceSteps.push({ node: 'pricing_reply', status: 'ok', reason: 'PRICE_UNAVAILABLE', detail: safeDetail({ quoteVersion: record.quoteVersion, reply: record.reply }) });
    return { quote: record, created: true, traceSteps, validation };
  }

  traceSteps.push({ node: 'pricing_adapter', status: 'ok', reason: 'EXPRESS_DRAFT_CONVERTED', detail: safeDetail({ itemCount: session.draft.items.length, allWeightsPresent: session.draft.items.every((item) => item.weight !== null), dimensionsPresent: session.draft.items.some((item) => item.dimensions !== null) }) });
  let status: QuoteRecord['status'] = 'ERROR';
  let services: QuoteRecord['services'] = [];
  let surcharges: QuoteRecord['surcharges'] = [];
  let calculationReason: string | undefined;
  try {
    if (!pricingState.activeStandardRoutes.some((route) => route.isActive)) {
      status = 'UNAVAILABLE';
      calculationReason = 'NO_ACTIVE_STANDARD_ROUTES';
    } else {
      const result = calculateDCExpressPriceFromShippingInfo(adapted.shippingInfo, pricingState.activeStandardRoutes);
      surcharges = result.surcharges.map(({ code, label, amountVnd }) => ({ code, label, amountVnd }));
      if (!result.hasStandardPrice || !result.recommendedServices.length) {
        status = 'UNAVAILABLE';
        calculationReason = result.reason || 'STANDARD_PRICE_NOT_FOUND';
      } else if (result.recommendedServices.some((service) => !Number.isFinite(service.customerQuoteVnd) || service.customerQuoteVnd <= 0)) {
        status = 'ERROR';
        calculationReason = 'INVALID_CUSTOMER_QUOTE_FROM_PRICING_ENGINE';
      } else {
        status = 'SUCCESS';
        services = result.recommendedServices.map((service) => ({
          routeCode: service.routeCode,
          serviceCode: service.serviceCode,
          serviceName: service.serviceName,
          customerQuoteVnd: service.customerQuoteVnd,
          estimatedTransitTime: service.estimatedTransitTime,
          chargeableWeightKg: service.chargeableWeightKg,
        }));
      }
    }
  } catch {
    status = 'ERROR';
    calculationReason = 'PRICING_ENGINE_EXCEPTION';
  }

  const createdAt = Date.now();
  const record: QuoteRecord = {
    quoteVersion: (previousQuote?.quoteVersion || 0) + 1,
    draftVersion: session.draftVersion,
    status,
    source: context.source,
    draftSnapshot: structuredClone(session.draft),
    services,
    surcharges,
    changedFields: context.changedFields?.length ? [...context.changedFields] : changedFieldsFromSnapshot(session.draft, previousQuote),
    reply: '',
    createdAt,
    expiresAt: null,
    pricingContextHash: contextHash,
  };
  const previousSuccessful = [...session.quoteHistory].reverse().find((quote) => quote.status === 'SUCCESS');
  record.reply = buildQuoteReply(record, previousSuccessful).reply;
  session.quoteHistory.push(record);
  traceSteps.push({ node: 'pricing_calculation', status: status === 'ERROR' ? 'error' : status === 'UNAVAILABLE' ? 'skip' : 'ok', reason: status === 'SUCCESS' ? 'PRICING_ENGINE_SUCCESS' : status === 'UNAVAILABLE' ? 'PRICING_UNAVAILABLE' : 'PRICING_ERROR', detail: safeDetail({ status, reason: calculationReason, services: services.map((service) => ({ routeCode: service.routeCode, serviceCode: service.serviceCode, customerQuoteVnd: service.customerQuoteVnd, chargeableWeightKg: service.chargeableWeightKg })), surchargeCodes: surcharges.map((item) => item.code) }) });
  traceSteps.push({ node: 'quote_history_update', status: 'ok', reason: 'QUOTE_VERSION_RECORDED', detail: { quoteVersion: record.quoteVersion, draftVersion: record.draftVersion, source: record.source, status: record.status } });
  traceSteps.push({ node: 'pricing_reply', status: 'ok', reason: buildQuoteReply(record, previousSuccessful).kind, detail: safeDetail({ quoteVersion: record.quoteVersion, reply: record.reply }) });
  return { quote: record, created: true, traceSteps, validation };
}

export function isPriceInquiry(message: string): boolean {
  return /(?:báo\s*giá|giá\s*(?:bao\s*nhiêu|thế\s*nào|sao|cước|tiền|dự\s*kiến)|hết\s*(?:bao\s*nhiêu|mấy)|tính\s*(?:giá|tiền)|chi\s*phí)/iu.test(message);
}
