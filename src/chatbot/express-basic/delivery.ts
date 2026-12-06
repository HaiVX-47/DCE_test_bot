import { getHumanPauseUntil } from '../conversation/handover/pause';
import { sendChatbotReply } from '../../modules/zalo/messaging/notifications/chatbot';
import { canSendZaloOA } from '../../modules/zalo/messaging/policy';
import { getLinkedZaloIds } from '../../modules/zalo/messaging/outbound-tracking';
import { findExistingConversationSession, isAutomatedConversationPaused } from '../conversation/service';
import { recordCrmInteraction } from '../../modules/customer/service';
import { expressDraftToCrmInfo } from './crm-adapter';
import { getSession, isCurrentSession, withSessionLock } from './session';
import type { ExpressBasicSession } from './types';

export interface FormQuoteDeliveryResult {
  status: 'WEB_POLLING' | 'SENT' | 'ALREADY_HANDLED' | 'STALE' | 'SUPPRESSED' | 'UNKNOWN';
  quoteVersion: number;
}

/** Deliver a FORM quote to its Zalo owner once. WEB_TEST remains polling-only. */
export async function deliverFormQuote(sessionId: string, quoteVersion: number): Promise<FormQuoteDeliveryResult> {
  return withSessionLock(sessionId, async () => {
    const session = getSession(sessionId);
    return session ? deliverFormQuoteLocked(session, quoteVersion) : { status: 'STALE', quoteVersion };
  });
}

/** Caller must hold the session lock; Human Pause can still supersede the send. */
export async function deliverFormQuoteLocked(session: ExpressBasicSession, quoteVersion: number): Promise<FormQuoteDeliveryResult> {
    const sessionId = session.sessionId;
    if (session.owner.channel === 'WEB_TEST') return { status: 'WEB_POLLING', quoteVersion };

    const quote = session.quoteHistory.find((item) => item.quoteVersion === quoteVersion);
    const latest = session.quoteHistory.at(-1);
    if (!isCurrentSession(session) || !quote || quote.source !== 'FORM' || quote !== latest || quote.draftVersion !== session.draftVersion || session.status !== 'ACTIVE') {
      return { status: 'STALE', quoteVersion };
    }

    const key = String(quoteVersion);
    const existing = session.quoteDelivery[key];
    if (existing && existing !== 'PENDING') return { status: 'ALREADY_HANDLED', quoteVersion };

    const userId = session.owner.recipientUserId;
    const aliases = Array.from(new Set([userId, session.owner.customerId, ...getLinkedZaloIds(userId)]));
    const conversation = findExistingConversationSession(aliases, session.owner.conversationSessionId);
    if (!conversation || conversation.isPaused || isAutomatedConversationPaused(aliases)) {
      session.quoteDelivery[key] = 'SUPPRESSED';
      session.updatedAt = Date.now();
      return { status: 'SUPPRESSED', quoteVersion };
    }
    const pauseUntil = await getHumanPauseUntil(aliases);
    if (pauseUntil && pauseUntil > Date.now()) {
      session.quoteDelivery[key] = 'SUPPRESSED';
      session.updatedAt = Date.now();
      return { status: 'SUPPRESSED', quoteVersion };
    }
    if (!canSendZaloOA(userId)) {
      session.quoteDelivery[key] = 'SUPPRESSED';
      session.updatedAt = Date.now();
      console.info(`[Express Basic Form Quote] suppressed=session-send-disabled session=${sessionId} quote_version=${quoteVersion}`);
      return { status: 'SUPPRESSED', quoteVersion };
    }

    if (!isCurrentSession(session) || session.status !== 'ACTIVE' || session.quoteHistory.at(-1) !== quote || quote.draftVersion !== session.draftVersion) {
      session.quoteDelivery[key] = 'SUPPRESSED';
      return { status: 'STALE', quoteVersion };
    }

    session.quoteDelivery[key] = 'SENDING';
    session.updatedAt = Date.now();
    const latestConversation = findExistingConversationSession(aliases, session.owner.conversationSessionId);
    const latestPauseUntil = await getHumanPauseUntil(aliases);
    if (!isCurrentSession(session) || session.status !== 'ACTIVE' || !latestConversation || latestConversation.isPaused || (latestPauseUntil && latestPauseUntil > Date.now())) {
      session.quoteDelivery[key] = 'SUPPRESSED';
      return { status: 'SUPPRESSED', quoteVersion };
    }
    const sent = await sendChatbotReply(userId, quote.reply);
    if (!sent) {
      const currentPause = await getHumanPauseUntil(aliases);
      session.quoteDelivery[key] = currentPause && currentPause > Date.now() ? 'SUPPRESSED' : 'UNKNOWN';
      session.updatedAt = Date.now();
      console.warn(`[Express Basic Form Quote] delivery not confirmed session=${sessionId} quote_version=${quoteVersion} status=${session.quoteDelivery[key]}`);
      return { status: session.quoteDelivery[key] === 'SUPPRESSED' ? 'SUPPRESSED' : 'UNKNOWN', quoteVersion };
    }

    session.quoteDelivery[key] = 'SENT';
    session.history.push({ role: 'model', content: quote.reply });
    if (session.history.length > 40) session.history.splice(0, session.history.length - 40);
    session.updatedAt = Date.now();
    const shippingInfo = expressDraftToCrmInfo(quote.draftSnapshot);
    await recordCrmInteraction(userId, 'bot', quote.reply, shippingInfo, 'ShipBot AI · Express Basic', session.owner.conversationSessionId, {
      source: 'rule', reason: 'FORM_QUOTE_SENT', architecture: 'EXPRESS_BASIC', elapsedMs: 0,
      steps: [{ node: 'express_form_quote_delivery', status: 'ok', reason: 'FORM_QUOTE_SENT', detail: { sessionId, quoteVersion, draftVersion: quote.draftVersion, deliveryStatus: 'SENT' } }],
    });
    return { status: 'SENT', quoteVersion };
}
