import { applySpamAssessment, getPauseReason, MAX_CUSTOMER_MESSAGES, PAUSE_SUPPORT_REPLY, pauseConversation, withKeyedSerialLock } from './control';
import { getHumanPauseUntil } from './handover/pause';
import { getLinkedZaloIds } from '../../modules/zalo/messaging/outbound-tracking';
import { sendTestScopedReply } from '../../modules/zalo/messaging/notifications/chatbot';
import { processExpressBasic } from '../express-basic/service';
import { commitSessionChanges, getIdempotentResult, getOrCreateZaloSession, isCurrentSession, replaceClosedSessionWithNewOrder, storeIdempotentResult, withSessionLock } from '../express-basic/session';
import type { ExpressSessionOwner } from '../express-basic/types';
import { invalidateConversationGeneration, getConversationGeneration } from './locks';
import { addAuthenticatedAliases, destroyTestSession, findTestSession, isCurrentTestSession, isPublicTestEnabled, startTestSession, type TestSandboxSession } from './test-session';

export interface InboundTestMessage {
  oaId: string;
  customerId: string;
  recipientUserId: string;
  aliases: string[];
  text: string;
  messageId: string;
}

const testLocks = new Map<string, Promise<void>>();

function buildOwner(test: TestSandboxSession): Extract<ExpressSessionOwner, { channel: 'ZALO' }> {
  return {
    channel: 'ZALO', mode: 'TEST', oaId: test.oaId,
    customerId: test.customerId, recipientUserId: test.recipientUserId,
    conversationSessionId: test.id, canonicalCustomerId: test.customerId,
    customerAliases: test.aliases, testExpiresAt: test.expiresAt,
  };
}

function safetyAliases(test: TestSandboxSession): string[] {
  return [...new Set([...test.aliases, ...test.aliases.flatMap(getLinkedZaloIds)])];
}

async function humanPauseActive(test: TestSandboxSession): Promise<boolean> {
  const until = await getHumanPauseUntil(safetyAliases(test));
  return Boolean(until && until > Date.now());
}

function sendContext(test: TestSandboxSession, stillValid?: () => boolean) {
  return { testSessionId: test.id, oaId: test.oaId, stillValid: () => isCurrentTestSession(test) && (!stillValid || stillValid()) };
}

export async function routeTestMessage(input: InboundTestMessage): Promise<boolean> {
  const command = input.text.trim().toLowerCase();
  const current = findTestSession(input.oaId, input.aliases);

  if (command === '#endtest') {
    if (current) {
      invalidateConversationGeneration(safetyAliases(current));
      destroyTestSession(current.id);
    }
    return true;
  }

  if (command === '#test') {
    if (!isPublicTestEnabled()) return true;
    const { session, created } = startTestSession(input);
    const generation = getConversationGeneration(safetyAliases(session));
    if (!await humanPauseActive(session) && isCurrentTestSession(session)) {
      const text = created
        ? 'Đã tạo phiên thử nghiệm riêng trong 30 phút. Anh/chị có thể bắt đầu trò chuyện.'
        : session.isPaused
          ? 'Phiên thử nghiệm hiện tại vẫn còn hiệu lực nhưng đang tạm dừng.'
          : 'Phiên thử nghiệm hiện tại vẫn đang hoạt động.';
      await sendTestScopedReply(session.recipientUserId, text, 'TEST_CONTROL', sendContext(session, () => getConversationGeneration(safetyAliases(session)) === generation));
    }
    return true;
  }

  if (!current) return false;
  addAuthenticatedAliases(current, input.aliases);
  const test = current;
  await withKeyedSerialLock(testLocks, `test:${test.id}`, async () => {
    if (!isCurrentTestSession(test)) return;
    if (test.isPaused) return;
    if (input.messageId && test.processedCustomerMessageIds.includes(input.messageId)) return;
    if (input.messageId) {
      test.processedCustomerMessageIds.push(input.messageId);
      if (test.processedCustomerMessageIds.length > 500) test.processedCustomerMessageIds.splice(0, test.processedCustomerMessageIds.length - 500);
    }
    test.customerMessageCount += 1;
    test.messages.push({ role: 'user', content: input.text, timestamp: Date.now() });

    if (await humanPauseActive(test)) return;

    const owner = buildOwner(test);
    let expressSession = getOrCreateZaloSession(owner, test.aliases).session;
    if (input.messageId && getIdempotentResult(expressSession.sessionId, input.messageId)) return;

    if (test.customerMessageCount >= MAX_CUSTOMER_MESSAGES) {
      pauseConversation(test, 'MESSAGE_LIMIT_REACHED');
      if (isCurrentTestSession(test) && !await humanPauseActive(test)) {
        const sent = await sendTestScopedReply(test.recipientUserId, PAUSE_SUPPORT_REPLY, 'AI_PAUSE_NOTICE', sendContext(test));
        if (sent && isCurrentTestSession(test)) test.messages.push({ role: 'model', content: PAUSE_SUPPORT_REPLY, timestamp: Date.now() });
      }
      return;
    }

    const generation = getConversationGeneration(safetyAliases(test));
    const canContinue = async () => isCurrentTestSession(test) && isCurrentSession(expressSession) &&
      getConversationGeneration(safetyAliases(test)) === generation && !await humanPauseActive(test);

    await withSessionLock(expressSession.sessionId, async () => {
      if (!await canContinue()) return;
      const working = structuredClone(expressSession);
      const result = await processExpressBasic(working, input.text, undefined, {
        channel: 'ZALO', deferTokenRegistry: true, shouldContinue: canContinue,
      });
      if (result.suppressed || !await canContinue()) return;

      applySpamAssessment(test, result.spamAssessment);
      const pauseReason = getPauseReason(test);
      if (pauseReason) {
        pauseConversation(test, pauseReason);
        const sent = await sendTestScopedReply(test.recipientUserId, PAUSE_SUPPORT_REPLY, 'AI_PAUSE_NOTICE', sendContext(test, () => getConversationGeneration(safetyAliases(test)) === generation));
        if (sent && isCurrentTestSession(test)) test.messages.push({ role: 'model', content: PAUSE_SUPPORT_REPLY, timestamp: Date.now() });
        return;
      }

      working.history = result.newOrder ? [] : working.history.slice(0, expressSession.history.length);
      working.history.push({ role: 'user', content: input.text });
      working.updatedAt = Date.now();
      if (result.newOrder && expressSession.status === 'CLOSED') {
        expressSession = replaceClosedSessionWithNewOrder(expressSession, working);
      } else {
        commitSessionChanges(expressSession, working);
      }
      if (!isCurrentTestSession(test) || !isCurrentSession(expressSession)) return;
      if (!result.reply.trim() || !await canContinue()) {
        if (input.messageId) storeIdempotentResult(expressSession.sessionId, input.messageId, result);
        return;
      }

      const sent = await sendTestScopedReply(test.recipientUserId, result.reply, 'AI_REPLY', sendContext(test, () => getConversationGeneration(safetyAliases(test)) === generation));
      if (!sent || !await canContinue()) return;
      expressSession.history.push({ role: 'model', content: result.reply });
      if (expressSession.history.length > 40) expressSession.history.splice(0, expressSession.history.length - 40);
      if (result.formPath) expressSession.formSent = true;
      expressSession.updatedAt = Date.now();
      test.messages.push({ role: 'model', content: result.reply, timestamp: Date.now(), aiTrace: result.aiTrace });
      if (input.messageId) storeIdempotentResult(expressSession.sessionId, input.messageId, { ...result, formSent: expressSession.formSent });
    });
  });
  return true;
}
