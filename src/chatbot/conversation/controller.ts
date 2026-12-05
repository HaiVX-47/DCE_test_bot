import { sendTestStarted, sendTestEnded, sendSessionLimitNotice, sendExpressPreview, sendWorkflowReply, sendClosingReply, sendOpsHandoverNotice, sendPauseNotice, sendChatbotReply } from '../../modules/zalo/messaging/notifications/chatbot';
import { formatVnd } from '../../modules/pricing/engine';
import { processChatPipeline } from '../engine';
import { runExpressAgent } from '../express-agent/agent';
import { supplierState } from '../../modules/supplier/state';
import { getLinkedZaloIds, linkZaloIds, wasRecentlySentByBot } from '../../modules/zalo/messaging/outbound-tracking';
import { classifyZaloEvent, normalizeZaloId } from '../../modules/zalo/event-classifier';
import { handleOAIntervention } from './handover/service';
import { clearExpiredHumanPauseForIds, getHumanPauseUntil, HUMAN_PAUSE_MS, setHumanPauseUntil } from './handover/pause';
import { handleSupplierCommand } from '../../modules/supplier/commands';
import { inMemoryCustomers } from '../../modules/customer/state';
import { ensureActiveChatSession, saveSessionsCache } from './service';
import { handleCustomerZaloWorkflow, handlePartnerZaloMessage } from './orchestrator';
import { logZaloEvent } from '../../modules/zalo/events';
import { grantTestSendUnlock, hasTestSendUnlock, revokeTestSendUnlock, TEST_SEND_UNLOCK_MS } from '../../modules/zalo/messaging/test-send-unlock';
import { recordCrmInteraction } from '../../modules/customer/service';
import { randomUUID } from 'node:crypto';
import { applySpamAssessment, ensureConversationControl, getPauseReason, MAX_CONSECUTIVE_SPAM, MAX_CUSTOMER_MESSAGES, PAUSE_SUPPORT_REPLY, pauseConversation, recordCustomerMessage, withKeyedSerialLock } from './control';
import { conversationLocks, getConversationGeneration } from './locks';
import { handleCustomerClosingWorkflow } from './closing';
const CHAT_JOB_TIMEOUT_MS = 180_000;
/** Acknowledge the Zalo webhook immediately, then run the Gemini pipeline. */
async function processZaloChat(
  requestId: string,
  rawMessage: string,
  history: any[],
  currentInfo: any,
  debug: boolean,
  consecutiveSpamCount = 0,
) {
  const started = Date.now();
  const result = await processChatPipeline(rawMessage, history, currentInfo, { debug, channel: 'zalo', consecutiveSpamCount });
  console.info(`[Zalo AI] request_id=${requestId} completed elapsed_ms=${Date.now() - started}`);
  return result;
}

const processedInboundZaloMessages = new Map<string, number>();
const INBOUND_ZALO_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PROCESSED_ZALO_MESSAGES = 20_000;

function isDuplicateInboundZaloMessage(userId: string, rawMessageId: unknown): boolean {
  const messageId = String(rawMessageId ?? '').trim();
  if (!messageId) return false;

  const now = Date.now();
  for (const [key, expiresAt] of processedInboundZaloMessages) {
    if (expiresAt > now) break;
    processedInboundZaloMessages.delete(key);
  }

  const key = `${userId}:${messageId}`;
  if (processedInboundZaloMessages.has(key)) return true;
  if (processedInboundZaloMessages.size >= MAX_PROCESSED_ZALO_MESSAGES) {
    const oldestKey = processedInboundZaloMessages.keys().next().value;
    if (oldestKey) processedInboundZaloMessages.delete(oldestKey);
  }
  processedInboundZaloMessages.set(key, now + INBOUND_ZALO_DEDUPE_TTL_MS);
  return false;
}

// Explicitly opt in to live-Zalo internal preview. This mode never replies to
// the customer; Agent output is sent only to the configured Ops account.
const EXPRESS_AGENT_INTERNAL_PREVIEW = process.env.EXPRESS_AGENT_INTERNAL_PREVIEW === 'true';
function shouldPreviewExpressAgent(session: any, text: string): boolean {
  if (!EXPRESS_AGENT_INTERNAL_PREVIEW) return false;
  const info = session?.currentInfo || {};
  if (info.subVertical) return info.subVertical === 'express';
  if (info.mainVertical) return info.mainVertical === 'chuyen_hang';
  return /\b(express|parcel|package|document|documents|send\s+(?:a\s+)?(?:package|parcel|document)|deliver(?:y)?|shipping|cargo)\b|gửi hàng|chuyển hàng|chuyển phát|hỏa tốc|hoả tốc|kiện hàng|giao hàng|lấy hàng|địa chỉ lấy|địa chỉ giao/i.test(text);
}

export async function handleZaloConversationEvent(payload: any, auth: { authenticated?: boolean } = {}): Promise<void> {
  const { event_name, user_id_by_app, sender, recipient, message } = payload || {};
  const eventSource = classifyZaloEvent(payload);
  if (eventSource === 'OA_ADMIN') {
    if (!auth.authenticated) {
      console.warn(`[ZALO_EVENT] type=${String(event_name || 'unknown')} source=OA_ADMIN authenticated=false action=ignored`);
      return;
    }
    await handleOAIntervention({
      eventName: String(event_name),
      adminId: normalizeZaloId(sender?.admin_id),
      recipient,
      userIdByApp: user_id_by_app,
      message,
      timestamp: payload?.timestamp,
      oaId: payload?.oa_id || sender?.id,
    });
    return;
  }
  if (eventSource === 'OA_API_OR_UNKNOWN') {
    const customerId = normalizeZaloId(recipient?.id);
    const messageId = normalizeZaloId(message?.msg_id);
    const isKnownBot = customerId ? wasRecentlySentByBot(customerId, String(message?.text || ''), messageId || undefined) : false;
    console.info(`[OA_OUTBOUND] source=${isKnownBot ? 'BOT' : 'API_OR_UNKNOWN'} customer_present=${Boolean(customerId)} message_id_present=${Boolean(messageId)} human_pause=false`);
    return;
  }
  if (eventSource === 'STATUS_EVENT' || eventSource === 'UNKNOWN') {
    console.info(`[ZALO_EVENT] type=${String(event_name || 'unknown')} source=${eventSource} action=ignored`);
    return;
  }

  const userId = normalizeZaloId(user_id_by_app) || normalizeZaloId(sender?.id) || '';
  const rawUserText = message?.text;
  const isInboundUserEvent = typeof event_name === 'string' && /^user_send_(?:text|image|file|sticker|video|gif|audio|voice)$/i.test(event_name);
  const userText = typeof rawUserText === 'string' && rawUserText.trim()
    ? rawUserText
    : isInboundUserEvent
      ? '[Khách gửi hình ảnh/tệp đính kèm; hệ thống chưa trích xuất được nội dung]'
      : undefined;
  const replyToMsgId = message?.reply_to?.msg_id ? String(message.reply_to.msg_id) : undefined;

  if (isInboundUserEvent && userId && userText) {
    if (isDuplicateInboundZaloMessage(userId, message?.msg_id)) {
      console.info(`[Zalo OA] Ignored duplicate inbound message ${String(message?.msg_id)}`);
      return;
    }

    // For an inbound customer message, recipient.id is the shared OA identity, not another ID for the customer.
    // Linking it would make every customer appear aliased to a linked Ops/supplier account.
    linkZaloIds(user_id_by_app, sender?.id);
    const allLinkedIds = getLinkedZaloIds(userId);
    await withKeyedSerialLock(conversationLocks, `zalo:${[...allLinkedIds].sort().join('|')}`, async () => {
    const startGeneration = getConversationGeneration(allLinkedIds);
    const generationStillCurrent = async (stage: string): Promise<boolean> => {
      const pauseUntil = await getHumanPauseUntil(allLinkedIds);
      if (getConversationGeneration(allLinkedIds) !== startGeneration || (pauseUntil && pauseUntil > Date.now())) {
        console.info(`[HUMAN_PAUSE_SKIP] stage=${stage} customer=${userId}`);
        if (stage.includes('AFTER') || stage.includes('IN_FLIGHT') || stage === 'BEFORE_SEND') {
          console.info(`[HUMAN_PAUSE_DROP_AI_RESULT] stage=${stage} customer=${userId}`);
        }
        return false;
      }
      return true;
    };
    logZaloEvent('incoming_webhook', `Khách hàng ${userId} gửi tin nhắn`, {
      event_name,
      userId,
      msgId: message?.msg_id,
      replyToMsgId,
    });
    console.log(`[Zalo OA] Incoming message from user ${userId}; event=${event_name || 'unknown'}`);
    try {
      const trimmed = userText.trim();
      const testCommand = trimmed.toLocaleLowerCase('en-US');
      const now = Date.now();
      const messageId = String(message?.msg_id || '').trim();
      const { session } = ensureActiveChatSession(userId, { linkedIds: allLinkedIds, initialInfo: {} });
      ensureConversationControl(session);
      if (messageId && session.processedCustomerMessageIds.includes(messageId)) {
        console.info(`[Zalo OA] Ignored persisted duplicate customer message ${messageId} for ${userId}`);
        return;
      }

      // Handover takes precedence over #test, #endtest, staff routing, spam and
      // session limits. Customer activity renews the rolling 30-minute deadline
      // but cannot trigger an outbound message or AI work.
      const activePauseUntil = await getHumanPauseUntil(allLinkedIds);
      if (activePauseUntil && activePauseUntil > now) {
        if (messageId) {
          session.processedCustomerMessageIds.push(messageId);
          if (session.processedCustomerMessageIds.length > 200) session.processedCustomerMessageIds.splice(0, session.processedCustomerMessageIds.length - 200);
        }
        if (testCommand === '#endtest') revokeTestSendUnlock(allLinkedIds);
        session.lastActive = now;
        session.lastCustomerMessageAt = now;
        session.idleFollowUpSent = true;
        session.humanTakeover = true;
        session.humanTakeoverBy = session.humanTakeoverBy || 'Tư vấn viên (Zalo OA)';
        session.history.push({ role: 'user', content: userText });
        const renewedUntil = await setHumanPauseUntil(allLinkedIds, now + HUMAN_PAUSE_MS);
        await recordCrmInteraction(userId, 'user', userText, session.currentInfo, undefined, session.sessionId);
        saveSessionsCache();
        console.info(`[HUMAN_PAUSE_EXTENDED] reason=CUSTOMER_ACTIVITY customer=${userId} message_id=${messageId || 'none'} until=${new Date(renewedUntil).toISOString()} outbound=false`);
        return;
      }
      if (session.humanTakeover || allLinkedIds.some((id) => inMemoryCustomers.get(id)?.human_takeover)) {
        session.humanTakeover = false;
        session.humanTakeoverBy = undefined;
        session.humanTakeoverAt = undefined;
        await clearExpiredHumanPauseForIds(allLinkedIds, now);
      }

      // #test grants this Zalo user a 30-minute exception to the global outbound
      // switch. Incoming webhooks remain enabled, and their messages use the
      // normal customer conversation pipeline.
      if (testCommand === '#test') {
        const expiresAt = grantTestSendUnlock(allLinkedIds);
        await sendTestStarted(userId, 'Đã mở quyền trò chuyện thử nghiệm trong 30 phút. Tin nhắn của anh/chị sẽ được xử lý như hội thoại khách hàng bình thường.');
        console.info(`[Zalo Test Unlock] Started user=${userId}; expires_at=${new Date(expiresAt).toISOString()}; window_ms=${TEST_SEND_UNLOCK_MS}`);
        return;
      }

      if (testCommand === '#endtest') {
        await sendTestEnded(userId, 'Đã kết thúc quyền trò chuyện thử nghiệm.');
        revokeTestSendUnlock(allLinkedIds);
        console.info(`[Zalo Test Unlock] Ended user=${userId}`);
        return;
      }

      const testUnlocked = allLinkedIds.some((id) => hasTestSendUnlock(id));
      if (!testUnlocked && await handleSupplierCommand(userId, trimmed)) return;

      // 2. ĐỐI TÁC ĐIỀU PHỐI (DCE OPS CẤP 1 HOẶC CSĐT CẤP 2) PHẢN HỒI BÁO GIÁ / HỎI LẠI / TỪ CHỐI / SĐT TÀI XẾ
      const partnerResult = testUnlocked ? { handled: false } : await handlePartnerZaloMessage({
        userIds: allLinkedIds,
        primaryUserId: userId,
        messageText: trimmed,
        replyToMsgId,
      });
      if (partnerResult.handled) {
        return;
      }

      // A linked Ops/supplier account may send free-form messages that are not
      // commands or a reply to a pending order. Never route those messages into
      // the customer chatbot as if the staff member were a customer.
      const configuredStaffIds = new Set(
        [supplierState.dceOpsUserId, supplierState.defaultSupplierUserId]
          .map((id) => String(id || '').trim())
          .filter(Boolean)
      );
      if (!testUnlocked && allLinkedIds.some((id) => configuredStaffIds.has(id))) {
        console.info(`[Staff Message] Ignored unmatched message from linked Ops/Supplier account ${userId}`);
        return;
      }

      // 3. PHIÊN CHAT CỐ ĐỊNH 24H CHO KHÁCH HÀNG ZALO OA; khách chọn nhóm rồi chọn nhánh con
      const isResetOrder = /^(?:tạo\s*đơn\s*mới|đơn\s*mới|hủy\s*đơn|làm\s*lại|reset)\b/i.test(trimmed);
      if (!await generationStillCurrent('BEFORE_AI')) return;
      if (!session.isPaused && session.customerMessageCount >= MAX_CUSTOMER_MESSAGES) {
        if (messageId) session.processedCustomerMessageIds.push(messageId);
        pauseConversation(session, 'MESSAGE_LIMIT_REACHED');
        session.lastActive = now; session.lastCustomerMessageAt = now;
        session.history.push({ role: 'user', content: userText }, { role: 'model', content: PAUSE_SUPPORT_REPLY });
        await recordCrmInteraction(userId, 'user', userText, session.currentInfo, undefined, session.sessionId);
        saveSessionsCache();
        await sendSessionLimitNotice(userId, PAUSE_SUPPORT_REPLY);
        await recordCrmInteraction(userId, 'bot', PAUSE_SUPPORT_REPLY, session.currentInfo, 'ShipBot AI (Phiên đã tạm dừng)', session.sessionId, { source: 'rule', steps: [{ node: 'session_control', status: 'ok', reason: 'MESSAGE_LIMIT_RECOVERY', detail: { messageLimit: { count: session.customerMessageCount, max: MAX_CUSTOMER_MESSAGES }, sessionControl: { isPaused: true, pauseReason: session.pauseReason } } }] });
        console.info(`[Chat Pause] customer=${userId} reason=MESSAGE_LIMIT_RECOVERY message_count=${session.customerMessageCount}; notice_sent=true`);
        return;
      }
      const countResult = recordCustomerMessage(session, messageId);
      if (countResult.duplicate) return;
      if (session.isPaused) {
        session.lastActive = now; session.lastCustomerMessageAt = now;
        session.history.push({ role: 'user', content: userText });
        await recordCrmInteraction(userId, 'user', userText, session.currentInfo, undefined, session.sessionId);
        saveSessionsCache();
        console.info(`[CHAT_PAUSED_SKIP] customer=${userId} message_id=${messageId || 'none'} reason=${session.pauseReason}`);
        return;
      }
      if (!countResult.counted) return;
      saveSessionsCache();

      // The pause is independent of the 24-hour chat session. Once its deadline
      // has passed, clear old takeover flags before processing this new message.
      if (session.humanTakeover || allLinkedIds.some((id) => inMemoryCustomers.get(id)?.human_takeover)) {
        session.humanTakeover = false;
        session.humanTakeoverBy = undefined;
        session.humanTakeoverAt = undefined;
        await clearExpiredHumanPauseForIds(allLinkedIds, now);
      }

      if (isResetOrder && !session.humanTakeover) {
        session.history = [];
        session.currentInfo = {};
      }

      session.lastActive = Date.now();
      session.lastCustomerMessageAt = Date.now();
      session.idleFollowUpSent = false;

      // Record incoming customer message in CRM (gắn chặt với sessionId 24h)
      await recordCrmInteraction(userId, 'user', userText, session.currentInfo, undefined, session.sessionId);

      // Live Zalo internal-only Agent experiment. Never send the Agent reply to
      // the customer. Save only the inbound turn/draft; route a warned preview
      // to Ops so a human can inspect it in the internal Zalo account.
      if (shouldPreviewExpressAgent(session, trimmed)) {
        if (!await generationStillCurrent('BEFORE_AGENT')) return;
        const agentResult = await runExpressAgent({
          message: userText,
          history: session.history,
          currentInfo: session.currentInfo,
          debug: false,
          shouldContinue: () => generationStillCurrent('AGENT_IN_FLIGHT'),
        });
        if ('humanPauseSuperseded' in agentResult && agentResult.humanPauseSuperseded) return;
        if (!await generationStillCurrent('AFTER_AGENT')) return;
        session.history.push({ role: 'user', content: userText });
        session.currentInfo = agentResult.shippingInfo || session.currentInfo;
        session.lastActive = Date.now();
        saveSessionsCache();

        const opsUserId = String(supplierState.dceOpsUserId || '').trim();
        if (opsUserId) {
          const warning = '🧪 KIỂM THỬ DEV — CHỈ GỬI NỘI BỘ, KHÔNG GỬI KHÁCH. Em là dev; anh/chị bỏ qua tin nhắn này, tuyệt đối không chuyển tiếp nội dung cho khách.';
          const handover = 'handoverContext' in agentResult ? agentResult.handoverContext : undefined;
          const preview = [
            warning,
            `Khách Zalo ID: ${userId}`,
            `Tin khách: ${userText}`,
            `Agent đề xuất: ${agentResult.reply || '(Agent yêu cầu Ops tiếp quản, không có câu trả lời cho khách)'}`,
            handover ? `Yêu cầu hỗ trợ: ${handover.reason || ''} — ${handover.requiredSupport || handover.summary || ''}` : 'Trạng thái: bản xem trước, chưa gửi nội dung nào cho khách.',
          ].join('\n\n').slice(0, 1800);
          try {
            const sent = await sendExpressPreview(opsUserId, preview);
            console.info(`[Express Agent Preview] customer=${userId} ops=${opsUserId} sent=${sent.success}; customer_reply=disabled`);
          } catch (error) {
            console.error(`[Express Agent Preview] Could not send internal preview for customer=${userId}; customer_reply=disabled`, error);
          }
        } else {
          console.warn(`[Express Agent Preview] No Ops Zalo user ID configured for customer=${userId}; customer_reply=disabled`);
        }
        return;
      }

      // 4. LUỒNG MULTI-AGENT ORCHESTRATOR CHO ĐƠN ĐANG ĐIỀU PHỐI / ĐÃ BÁO GIÁ / THU THẬP SĐT & THANH TOÁN + VIETQR
      const orchestratorResult = await handleCustomerZaloWorkflow({
        userIds: allLinkedIds,
        primaryUserId: userId,
        chatSessionId: session.sessionId,
        messageText: trimmed,
        shouldContinue: () => generationStillCurrent('ORCHESTRATOR_IN_FLIGHT'),
      });
      if (!await generationStillCurrent('AFTER_ORCHESTRATOR')) return;
      if (orchestratorResult.handled) {
        session.history.push({ role: 'user', content: userText });
        const limitPause = getPauseReason(session);
        if (limitPause) pauseConversation(session, limitPause);
        if (orchestratorResult.customerMessage || limitPause) {
          const customerReply = limitPause ? PAUSE_SUPPORT_REPLY : String(orchestratorResult.customerMessage || '');
          if (!await generationStillCurrent('BEFORE_SEND')) return;
          const sent = await sendWorkflowReply(userId, customerReply);
          if (sent) {
            session.history.push({ role: 'model', content: customerReply });
            session.lastBotMessageAt = Date.now();
            if (limitPause) { session.idleFollowUpSent = true; console.info(`[Chat Pause] customer=${userId} reason=${limitPause} message_count=${session.customerMessageCount}; notice_sent=true`); }
            await recordCrmInteraction(
            userId,
            'bot',
            customerReply,
            orchestratorResult.order?.shippingInfo || session.currentInfo,
            'ShipBot AI CSKH',
            session.sessionId,
            limitPause ? { source: 'rule', steps: [{ node: 'session_control', status: 'ok', reason: limitPause, detail: { messageLimit: { count: session.customerMessageCount, max: MAX_CUSTOMER_MESSAGES }, sessionControl: { isPaused: true, pauseReason: limitPause } } }] } : undefined
            );
          } else if (limitPause) {
            console.info(`[Chat Pause] customer=${userId} reason=${limitPause} message_count=${session.customerMessageCount}; notice_sent=false`);
          }
        }
        saveSessionsCache();
        return;
      }

      // 5. Fallback chốt đơn / COD cho đơn chuẩn cũ nếu chưa qua orchestrator state
      const closingReply =
        session.currentInfo?.subVertical === 'express' ||
        (!session.currentInfo?.mainVertical && (session.currentInfo?.sender?.address || session.currentInfo?.isConfirmed))
          ? await handleCustomerClosingWorkflow(userId, userText, () => generationStillCurrent('CLOSING_IN_FLIGHT'))
          : null;
      if (closingReply) {
        if (!await generationStillCurrent('AFTER_CLOSING')) return;
        const limitPause = getPauseReason(session);
        if (limitPause) pauseConversation(session, limitPause);
        const customerReply = limitPause ? PAUSE_SUPPORT_REPLY : closingReply;
        session.history.push({ role: 'user', content: userText });
        session.lastActive = Date.now();
        saveSessionsCache();
        if (!await generationStillCurrent('BEFORE_SEND')) return;
        const sent = await sendClosingReply(userId, customerReply);
        if (sent) {
          session.history.push({ role: 'model', content: customerReply });
          session.lastBotMessageAt = Date.now();
          if (limitPause) session.idleFollowUpSent = true;
          await recordCrmInteraction(userId, 'bot', customerReply, session.currentInfo, 'ShipBot AI CSKH', session.sessionId);
          saveSessionsCache();
        }
        return;
      }

      // 6. Tiếp nhận thông tin đơn mới trên Zalo OA; chọn nhóm và nhánh dịch vụ trước khi thu thập hồ sơ
      const result = await processZaloChat(
        String(message?.msg_id || randomUUID()),
        userText,
        session.history,
        session.currentInfo,
        true, // CRM's internal AI trace viewer needs sanitized node payloads.
        session.consecutiveSpamCount,
      );
      if (!await generationStillCurrent('AFTER_AI')) return;

      const willPauseAfterTurn = Boolean(result.pauseChat || session.customerMessageCount >= MAX_CUSTOMER_MESSAGES || (result.spamDetection?.isSpam === true && session.consecutiveSpamCount + 1 >= MAX_CONSECUTIVE_SPAM));
      if (result.handoverToOps && !willPauseAfterTurn) {
        const opsUserId = supplierState.dceOpsUserId;
        let opsNotified = false;
        if (opsUserId) {
          try {
            const info = result.shippingInfo || session.currentInfo || {};
            const opsMessage =
              `🆘 [CẦN OPS HỖ TRỢ SAU BÁO GIÁ]\n` +
              `Khách Zalo: ${userId}\n` +
              `Phản hồi: ${userText}\n` +
              `Giá hiện tại: ${info.serviceDraft?.quoteAmountVnd ? formatVnd(info.serviceDraft.quoteAmountVnd) : 'Chưa có'}\n` +
              `Đơn/tuyến: ${info.trackingCode || 'Chưa có mã'} | ${info.sender?.address || 'Chưa có điểm lấy'} → ${info.receiver?.address || 'Chưa có điểm giao'}`;
            const sent = await sendOpsHandoverNotice(opsUserId, opsMessage);
            opsNotified = sent.success;
          } catch (error) {
            console.error(`[Zalo OA] Could not notify Ops for customer ${userId}:`, error);
          }
        }
        if (opsNotified) {
          console.info(`[Zalo OA] Ops notified for customer=${userId}; waiting for a human OA message to start the 30-minute pause.`);
        }
        console.info(`[Zalo OA] Post-quote handover customer=${userId} ops_notified=${opsNotified}`);
      }
      if (!await generationStillCurrent('AFTER_OPS_NOTICE')) return;

      result.aiTrace ||= { source: result.source || 'rule', steps: [] };
      result.aiTrace.steps ||= [];
      const spam = applySpamAssessment(session, result.spamDetection);
      const pauseReason = result.pauseChat ? 'CONSECUTIVE_SPAM_LIMIT' : getPauseReason(session);
      result.aiTrace.steps.push({
        node: 'session_control', status: pauseReason ? 'ok' : spam.valid ? 'info' : 'error',
        reason: pauseReason || (spam.valid ? 'SESSION_CONTINUES' : 'NO_VALID_GEMINI_ASSESSMENT'),
        detail: { spamDetection: { isSpam: spam.isSpam, reason: spam.reason, countBefore: spam.countBefore, countAfter: spam.countAfter }, messageLimit: { count: session.customerMessageCount, max: MAX_CUSTOMER_MESSAGES }, sessionControl: { isPaused: Boolean(pauseReason), pauseReason: pauseReason || null } },
      });
      if (pauseReason) {
        pauseConversation(session, pauseReason);
        session.currentInfo = result.shippingInfo;
        session.history.push({ role: 'user', content: userText });
        session.lastActive = Date.now();
        saveSessionsCache();
        if (!await generationStillCurrent('BEFORE_SEND')) return;
        const sent = await sendPauseNotice(userId, PAUSE_SUPPORT_REPLY);
        if (sent) {
          session.idleFollowUpSent = true;
          session.history.push({ role: 'model', content: PAUSE_SUPPORT_REPLY });
          session.lastBotMessageAt = Date.now();
          result.aiTrace.steps.push({ node: 'session_pause', status: 'ok', reason: pauseReason, detail: { messageSentOnce: true, pausedAt: session.pausedAt, scope: 'FIXED_24H_SESSION' } });
          saveSessionsCache();
          await recordCrmInteraction(userId, 'bot', PAUSE_SUPPORT_REPLY, result.shippingInfo, 'ShipBot AI (Phiên đã tạm dừng)', session.sessionId, result.aiTrace);
        }
        console.info(`[Chat Pause] customer=${userId} reason=${pauseReason} message_count=${session.customerMessageCount} spam_count=${session.consecutiveSpamCount}; notice_sent=${sent}`);
        return;
      }
      if (result.suppressed) {
        session.history.push({ role: 'user', content: userText });
        session.currentInfo = result.shippingInfo;
        session.lastActive = Date.now();
        saveSessionsCache();
        console.info(`[Zalo OA] Automatic reply suppressed for ${userId}: quote is awaiting manual handling`);
        return;
      }

      session.history.push({ role: 'user', content: userText });
      session.currentInfo = result.shippingInfo;
      session.lastActive = Date.now();
      saveSessionsCache();
      if (!await generationStillCurrent('BEFORE_SEND')) return;
      const sent = await sendChatbotReply(userId, result.reply);
      if (sent) {
        session.history.push({ role: 'model', content: result.reply });
        session.lastBotMessageAt = Date.now();
        saveSessionsCache();
        await recordCrmInteraction(userId, 'bot', result.reply, result.shippingInfo, 'ShipBot AI', session.sessionId, result.aiTrace);
      }
    } catch (err: any) {
      logZaloEvent('error', `Lỗi xử lý tin nhắn của user ${userId}: ${err?.message}`);
      console.error('[Zalo OA] Error processing chat reply:', err?.message);
    }
    });
  }
}
