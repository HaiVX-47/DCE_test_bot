import { callGemini, recentHistory, ThinkingLevel, type ModelCall } from '../services/gemini-client';
import { chatbotAI } from '../../config/chatbot-ai';
import { ChainError, errorDetail, safeDetail } from '../chains/trace';
import type { AITrace, AITraceStep } from '../../shared/types';
import type { ExpressBasicAnalysis, ExpressBasicResponse, ExpressBasicSession } from './types';
import { EXPRESS_BASIC_SCHEMA, EXPRESS_BASIC_SYSTEM } from './prompt';
import { EXPRESS_BUSINESS_KNOWLEDGE } from './knowledge';
import { EXPRESS_FORM_PATH, EXPRESS_REPLIES, getExpressFormBaseUrl, INTENT_PRIORITY, resolveIntentPriority } from './rules';
import { validateAnalysis } from './validator';
import { ensureFormToken, invalidateFormToken } from './session';
import { createEmptyDraft } from './draft';
import { processInformationExtraction } from './info/extraction';
import { buildPublicQuoteHistory, getCurrentValidation, getValidCurrentQuote, isPriceInquiry, maybeGenerateQuote, toPublicQuote } from './pricing/service';
import type { QuoteRecord } from './pricing/types';

type GeminiTraceMetrics = Pick<AITrace, 'thinkingLevel' | 'thoughtsTokenCount' | 'promptTokenCount' | 'candidatesTokenCount' | 'totalTokenCount'>;

function redactFormToken(value: string): string {
  return value.replace(/([?&]t=)[a-f0-9]{64}(?=[&#\s]|$)/giu, '$1[REDACTED]');
}

function makeTrace(startedAt: number, intent: string | null, reply: string, steps: AITraceStep[], source: AITrace['source'], replySource: NonNullable<AITrace['replySource']>, traceReason?: string, metrics?: GeminiTraceMetrics): AITrace {
  const elapsedMs = Date.now() - startedAt;
  steps.push({ node: 'final', status: source === 'error' ? 'error' : 'ok', reason: traceReason || 'EXPRESS_BASIC_RESPONSE', detail: safeDetail({ architecture: 'EXPRESS_BASIC', intent, replySource, reply: redactFormToken(reply), ...metrics, elapsedMs }) });
  return { source, reason: traceReason || `EXPRESS_BASIC_${intent || 'ERROR'}`, architecture: 'EXPRESS_BASIC', ...(intent ? { intent } : {}), replySource, ...metrics, elapsedMs, steps };
}
function response(session: ExpressBasicSession, intent: ExpressBasicResponse['intent'], reply: string, formPath: string | null, startedAt: number, steps: AITraceStep[], source: AITrace['source'], validation?: ExpressBasicResponse['validation'], replySource: NonNullable<AITrace['replySource']> = source === 'rule_fallback' ? 'RULE_FALLBACK' : source === 'gemini' ? 'GEMINI' : 'RULE_BASE', traceReason?: string, metrics?: GeminiTraceMetrics, quote?: QuoteRecord | null, spamAssessment?: ExpressBasicResponse['spamAssessment'], newOrder = false): ExpressBasicResponse {
  return { architecture: 'EXPRESS_BASIC', intent, reply, formPath, formSent: session.formSent, closed: session.status === 'CLOSED', ...(newOrder ? { newOrder: true } : {}), draft: session.draft, draftVersion: session.draftVersion, ...(validation ? { validation } : {}), ...(quote ? { quoteVersion: quote.quoteVersion, quote: toPublicQuote(quote) } : {}), ...(spamAssessment ? { spamAssessment } : {}), aiTrace: makeTrace(startedAt, intent, reply, steps, source, replySource, traceReason, metrics) };
}

export interface ExpressBasicProcessOptions { channel?: 'WEB_TEST' | 'ZALO'; deferTokenRegistry?: boolean; shouldContinue?: () => Promise<boolean> | boolean }

export async function processExpressBasic(session: ExpressBasicSession, message: string, call: ModelCall = callGemini, options: ExpressBasicProcessOptions = {}): Promise<ExpressBasicResponse> {
  const startedAt = Date.now();
  const steps: AITraceStep[] = [];
  steps.push({ node: 'express_basic', status: 'info', reason: session.owner.channel === 'ZALO' ? 'ZALO_SHARED_EXPRESS_BASIC' : 'WEB_TEST_EXPRESS_BASIC', detail: safeDetail({ sessionId: session.sessionId, owner: session.owner, status: session.status }) });
  let startedNewOrder = false;
  try {
    const stillCurrent = async (stage: string): Promise<void> => {
      if (options.shouldContinue && !await options.shouldContinue()) {
        steps.push({ node: 'express_basic_generation', status: 'skip', reason: 'HUMAN_HANDOVER_SUPERSEDED', detail: { stage } });
        throw new Error('EXPRESS_BASIC_SUPERSEDED');
      }
    };
    await stillCurrent('BEFORE_INTENT');
    const guardedCall: ModelCall = async (system, input, schema, level) => {
      await stillCurrent('BEFORE_GEMINI_CALL');
      const result = await call(system, input, schema, level);
      await stillCurrent('AFTER_GEMINI_CALL');
      return result;
    };
    session.quoteHistory ||= [];
    session.pendingUpdateIssues ||= [];
    const currentQuote = getValidCurrentQuote(session);
    const currentValidation = getCurrentValidation(session);
    steps.push({ node: 'draft_read', status: 'info', reason: 'LATEST_SESSION_DRAFT_SENT_TO_EXPRESS_BASIC', detail: safeDetail({ draftVersion: session.draftVersion, draft: session.draft }) });
    const output = await guardedCall(EXPRESS_BASIC_SYSTEM, {
      message,
      history: recentHistory(session.history, message),
      currentInfo: session.draft,
      currentValidation,
      currentQuote: currentQuote ? { quoteVersion: currentQuote.quoteVersion, draftVersion: currentQuote.draftVersion, status: currentQuote.status, services: currentQuote.services, surcharges: currentQuote.surcharges, changedFields: currentQuote.changedFields, reply: currentQuote.reply } : null,
      quoteHistory: buildPublicQuoteHistory(session),
      businessKnowledge: EXPRESS_BUSINESS_KNOWLEDGE,
    }, EXPRESS_BASIC_SCHEMA, ThinkingLevel.MINIMAL);
    const rawOutput = output.value;
    const analysis: ExpressBasicAnalysis = validateAnalysis(rawOutput);
    await stillCurrent('AFTER_INTENT');
    const rawMatchedIntents = rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)
      ? (rawOutput as Record<string, unknown>).matchedIntents
      : undefined;
    const finalIntent = resolveIntentPriority(analysis.matchedIntents);
    const rawCandidates = Array.isArray(rawMatchedIntents) ? rawMatchedIntents : [];
    const invalidMatchedIntents = rawCandidates.filter((candidate) => typeof candidate !== 'string' || !(INTENT_PRIORITY as readonly string[]).includes(candidate));
    const metadata = (output.detail?.metadata || {}) as Record<string, unknown>;
    const metrics: GeminiTraceMetrics = {
      thinkingLevel: ThinkingLevel.MINIMAL,
      thoughtsTokenCount: typeof metadata.thoughtsTokenCount === 'number' ? metadata.thoughtsTokenCount : null,
      promptTokenCount: typeof metadata.promptTokenCount === 'number' ? metadata.promptTokenCount : null,
      candidatesTokenCount: typeof metadata.candidatesTokenCount === 'number' ? metadata.candidatesTokenCount : null,
      totalTokenCount: typeof metadata.totalTokenCount === 'number' ? metadata.totalTokenCount : null,
    };
    const geminiElapsedMs = Date.now() - startedAt;
    steps.push({ node: 'gemini_intent', status: 'ok', reason: 'GEMINI_DETECTED_MATCHED_INTENTS', elapsedMs: geminiElapsedMs,
      detail: safeDetail({ systemPrompt: EXPRESS_BASIC_SYSTEM, ...metrics, elapsedMs: geminiElapsedMs, input: { message, currentInfo: session.draft }, output: rawOutput }) });
    if (!finalIntent) {
      steps.push({ node: 'intent_priority_resolution', status: 'error', reason: 'INVALID_INTENT_OUTPUT', detail: safeDetail({ geminiIntent: analysis.intent, matchedIntents: rawMatchedIntents, recognizedMatchedIntents: analysis.matchedIntents, invalidMatchedIntents, finalIntent: null, overridden: false }) });
      const fallback = EXPRESS_REPLIES.fallback;
      session.history.push({ role: 'user', content: message }, { role: 'model', content: fallback });
      if (session.history.length > 40) session.history.splice(0, session.history.length - 40);
      session.updatedAt = Date.now();
      return response(session, null, fallback, null, startedAt, steps, 'error', undefined, 'RULE_FALLBACK', 'INVALID_INTENT_OUTPUT', metrics);
    }
    const overridden = finalIntent !== analysis.intent;
    if (session.status === 'CLOSED') {
      if (finalIntent !== 'SERVICE_REQUEST' && finalIntent !== 'PROVIDE_INFO') {
        steps.push({ node: 'express_session_closed', status: 'info', reason: 'CLOSED_ORDER_NOT_REOPENED', detail: safeDetail({ finalIntent }) });
      } else {
        session.formSent = false;
        session.formToken = null;
        session.draftVersion = 0;
        session.status = 'ACTIVE';
        session.draft = createEmptyDraft();
        session.history = [];
        session.quoteHistory = [];
        session.pendingUpdateIssues = [];
        session.quoteDelivery = {};
        session.lastValidation = undefined;
        startedNewOrder = true;
        steps.push({ node: 'express_session_new_order', status: 'info', reason: 'CUSTOMER_STARTED_NEW_REQUEST_AFTER_STOP', detail: { previousSessionClosed: true } });
      }
    }
    const replyAllowed = finalIntent === 'INQUIRY' || finalIntent === 'SUPPORT' || finalIntent === 'STOP';
    const usableGeminiReply = replyAllowed && !overridden ? analysis.reply.trim() : '';
    const geminiReplyDiscarded = Boolean(analysis.reply.trim()) && (!replyAllowed || overridden);
    steps.push({ node: 'intent_priority_resolution', status: 'ok', reason: overridden ? 'INTENT_PRIORITY_OVERRIDDEN' : 'INTENT_PRIORITY_CONFIRMED', detail: safeDetail({ geminiIntent: analysis.intent, matchedIntents: analysis.matchedIntents, invalidMatchedIntents, finalIntent, overridden, replyAllowed, geminiReplyDiscarded }) });
    session.lastIntent = finalIntent;
    let reply = '';
    let formPath: string | null = null;
    let validation: ExpressBasicResponse['validation'];
    let source: AITrace['source'] = 'gemini';
    let replySource: NonNullable<AITrace['replySource']> = 'RULE_BASE';
    let quoteForResponse: QuoteRecord | null = null;
    let informationExtractionCompleted = true;
    steps.push({ node: 'intent_handler', status: 'ok', reason: `HANDLE_${finalIntent}` });
    switch (finalIntent) {
      case 'GREETING': reply = EXPRESS_REPLIES.greeting; break;
      case 'SERVICE_REQUEST': {
        const complete = getCurrentValidation(session).status === 'VALID';
        reply = complete
          ? EXPRESS_REPLIES.informationAccepted
          : session.formSent
            ? EXPRESS_REPLIES.formAlreadySent
            : EXPRESS_REPLIES.serviceRequest;
        source = 'rule';
        break;
      }
      case 'PROVIDE_INFO': {
        const versionBefore = session.draftVersion;
        const info = await processInformationExtraction(session, message, recentHistory(session.history, message), guardedCall);
        await stillCurrent('AFTER_INFORMATION_EXTRACTION');
        validation = info.validation;
        reply = info.reply;
        informationExtractionCompleted = info.status !== 'SYSTEM_ERROR';
        steps.push(...info.traceSteps);
        if (info.status === 'SYSTEM_ERROR') {
          source = 'rule_fallback';
        } else {
          source = 'rule';
        }
        replySource = info.replySource;
        session.lastValidation = structuredClone(info.validation);
        if (info.status === 'DONE' && info.complete) {
          const quoteResult = maybeGenerateQuote(session, { source: 'CHAT', versionBefore });
          steps.push(...quoteResult.traceSteps);
          quoteForResponse = quoteResult.quote;
          if (quoteResult.quote && (quoteResult.created || isPriceInquiry(message))) {
            reply = quoteResult.quote.reply;
            source = 'rule';
            replySource = 'RULE_BASE';
          } else if (quoteResult.quote && quoteResult.quote.status === 'SUCCESS') {
            reply = 'Dạ, em đã cập nhật thông tin vận chuyển ạ.';
            source = 'rule';
            replySource = 'RULE_BASE';
            quoteForResponse = null;
          } else if (quoteResult.quote) {
            reply = quoteResult.quote.reply;
            source = 'rule';
            replySource = 'RULE_BASE';
          } else {
            reply = 'Dạ, thông tin vận chuyển của mình vẫn được giữ nguyên ạ.';
            source = 'rule';
            replySource = 'RULE_BASE';
          }
        }
        break;
      }
      case 'INQUIRY': {
        if (!overridden && analysis.inquiryTarget === 'CURRENT_QUOTE') {
          const quoteResult = maybeGenerateQuote(session, { source: 'CHAT', forceRefresh: !currentQuote });
          steps.push(...quoteResult.traceSteps);
          quoteForResponse = quoteResult.quote;
        }
        if (quoteForResponse) {
          reply = quoteForResponse.reply;
          source = 'rule';
          replySource = 'RULE_BASE';
        } else {
          reply = usableGeminiReply || EXPRESS_REPLIES.fallback;
          source = usableGeminiReply ? 'gemini' : 'rule';
          replySource = usableGeminiReply ? 'GEMINI' : 'RULE_BASE';
        }
        steps.push({ node: 'express_knowledge_reply', status: 'ok', reason: quoteForResponse ? 'INQUIRY_ANSWERED_FROM_CURRENT_QUOTE' : 'GEMINI_REPLY_FROM_PROVIDED_CONTEXT', detail: safeDetail({ intent: finalIntent, overridden, quoteVersion: quoteForResponse?.quoteVersion || null, reply }) });
        break;
      }
      case 'SUPPORT': reply = usableGeminiReply || EXPRESS_REPLIES.fallback; source = usableGeminiReply ? 'gemini' : 'rule'; replySource = usableGeminiReply ? 'GEMINI' : 'RULE_BASE'; steps.push({ node: 'express_knowledge_reply', status: 'ok', reason: 'GEMINI_REPLY_FROM_PROVIDED_KNOWLEDGE', detail: safeDetail({ intent: finalIntent, overridden, reply }) }); break;
      case 'STOP': reply = usableGeminiReply || EXPRESS_REPLIES.closing; replySource = usableGeminiReply ? 'GEMINI' : 'RULE_BASE'; session.status = 'CLOSED'; invalidateFormToken(session, { register: !options.deferTokenRegistry }); steps.push({ node: 'express_session_closed', status: 'info', reason: 'STOP_INTENT_CLOSED_SESSION' }); source = usableGeminiReply ? 'gemini' : 'rule'; break;
      case 'UNKNOWN': reply = EXPRESS_REPLIES.unknown; break;
    }

    const shouldConsiderForm = finalIntent === 'SERVICE_REQUEST' || finalIntent === 'PROVIDE_INFO';
    if (shouldConsiderForm && informationExtractionCompleted && session.status === 'ACTIVE') {
      const latestValidation = getCurrentValidation(session);
      const isDraftComplete = latestValidation.status === 'VALID' && latestValidation.rejected.length === 0;
      const shouldSendForm = !isDraftComplete && !session.formSent;

      if (shouldSendForm) {
        try {
          // Validate the configured public base before creating/reusing a token.
          const baseUrl = getExpressFormBaseUrl();
          const token = ensureFormToken(session, { register: !options.deferTokenRegistry });
          formPath = `${EXPRESS_FORM_PATH}?t=${encodeURIComponent(token)}`;
          const formUrl = new URL(formPath, baseUrl).toString();
          reply = [reply.trim(), `${EXPRESS_REPLIES.formSuggestion}\n${formUrl}`].filter(Boolean).join('\n\n');
          // Zalo commits this only after Outbound Guard and successful API delivery.
          if (options.channel !== 'ZALO') session.formSent = true;
          source = 'rule';
          replySource = 'RULE_BASE';
          steps.push({ node: 'express_form_sent', status: 'info', reason: 'FORM_OFFERED_FOR_INCOMPLETE_DRAFT', detail: { intent: finalIntent, formSent: true, draftVersion: session.draftVersion } });
        } catch (error) {
          const reason = error instanceof Error && error.message.startsWith('EXPRESS_FORM_') ? error.message : 'EXPRESS_FORM_URL_INVALID';
          steps.push({ node: 'express_form_sent', status: 'error', reason, detail: { intent: finalIntent, formSent: false, draftVersion: session.draftVersion } });
        }
      } else if (!isDraftComplete && session.formSent) {
        steps.push({ node: 'express_form_already_sent', status: 'info', reason: 'FORM_ALREADY_OFFERED_THIS_SESSION', detail: { intent: finalIntent, formSent: true, draftVersion: session.draftVersion } });
      }
    }

    session.history.push({ role: 'user', content: message }, { role: 'model', content: reply });
    if (session.history.length > 40) session.history.splice(0, session.history.length - 40);
    session.updatedAt = Date.now();
    steps.push({ node: 'session_update', status: 'ok', reason: 'RAM_ONLY_EXPERIMENT_SESSION_UPDATED', detail: { formSent: session.formSent, closed: session.status === 'CLOSED', draftVersion: session.draftVersion } });
    steps.push({ node: 'rule_base_reply', status: 'info', reason: `REPLY_SOURCE_${replySource}`, detail: safeDetail({ architecture: 'EXPRESS_BASIC', intent: finalIntent, replySource, reply: redactFormToken(reply) }) });
    await stillCurrent('BEFORE_SESSION_RESULT');
    return response(session, finalIntent, reply, formPath, startedAt, steps, source, validation, replySource, undefined, metrics, quoteForResponse, analysis.spamAssessment, startedNewOrder);
  } catch (error) {
    if (error instanceof Error && error.message === 'EXPRESS_BASIC_SUPERSEDED') {
      return { architecture: 'EXPRESS_BASIC', intent: null, reply: '', formPath: null, formSent: session.formSent, closed: session.status === 'CLOSED', suppressed: true, draft: session.draft, draftVersion: session.draftVersion, aiTrace: makeTrace(startedAt, null, '', steps, 'rule', 'RULE_BASE', 'HUMAN_HANDOVER_SUPERSEDED') };
    }
    const errorCode = error instanceof ChainError ? error.code : error instanceof Error && error.message.startsWith('EXPRESS_BASIC_') ? error.message : 'GEMINI_ERROR';
    const elapsedMs = Date.now() - startedAt;
    const requestConfig = { model: chatbotAI.gemini.model, thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: chatbotAI.gemini.timeoutMs, temperature: 0.1, responseMimeType: 'application/json' };
    const structuredError = error instanceof ChainError ? { code: error.code, detail: error.detail } : errorDetail(error);
    steps.push({ node: 'gemini_intent', status: 'error', reason: errorCode, elapsedMs, detail: safeDetail({ systemPrompt: EXPRESS_BASIC_SYSTEM, requestConfig, thinkingLevel: ThinkingLevel.MINIMAL, elapsedMs, errorCode, error: structuredError }) });
    // No call to a legacy pipeline: fail closed without inventing a classified intent.
    const fallback = EXPRESS_REPLIES.fallback;
    session.history.push({ role: 'user', content: message }, { role: 'model', content: fallback });
    session.updatedAt = Date.now();
    return response(session, null, fallback, null, startedAt, steps, 'error', undefined, 'RULE_FALLBACK', errorCode, {
      thinkingLevel: ThinkingLevel.MINIMAL,
      thoughtsTokenCount: null,
      promptTokenCount: null,
      candidatesTokenCount: null,
      totalTokenCount: null,
    }, null, undefined, startedNewOrder);
  }
}
