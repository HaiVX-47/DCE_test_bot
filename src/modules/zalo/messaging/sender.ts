import { liveZalo } from "../../../config/env";
import { tokenState } from '../state';
import { logZaloEvent } from '../events';
import { markBotSentMessage, markBotSentMessageId } from './outbound-tracking';
import { refreshZaloAccessToken } from '../token-manager';
import { canSendZaloOA, type TestSendContext } from './policy';
import { sendZaloOATextRequest, type ZaloSendPurpose } from './client';

export async function sendZaloOAReplyWithMeta(
  userId: string,
  replyText: string,
  purpose: ZaloSendPurpose = 'BUSINESS_NOTIFICATION',
  context?: TestSendContext
): Promise<{ success: boolean; messageId?: string }> {
  if (!canSendZaloOA(userId, context)) { console.info(context ? '[ZALO_TEST_SEND_BLOCKED]' : `[Zalo DRY RUN] outbound skipped user=${userId}; live_send_disabled=true`); return { success: false }; }
  if (context) console.info('[ZALO_TEST_SEND] session-scoped outbound request');
  const token = tokenState.currentZaloAccessToken || process.env.ZALO_OA_ACCESS_TOKEN || '';
  if (!token) {
    const msg = 'ZALO_OA_ACCESS_TOKEN bị trống, không thể gửi tin nhắn';
    logZaloEvent('error', msg);
    console.warn(`[Zalo OA] ${msg}`);
    return { success: false };
  }

  async function callZaloApi(authToken: string) {
    return sendZaloOATextRequest(authToken, userId, replyText, purpose, context);
  }

  try {
    let res = await callZaloApi(token);
    let data = await res.json();
    if (!context) console.log('[Zalo OA] Send response:', data);

    // If token expired (error code -216 or token expired message), attempt auto-refresh and retry once
    if (data?.error === -216 || data?.error === -204 || data?.error === -205 || (typeof data?.message === 'string' && data.message.toLowerCase().includes('token'))) {
      logZaloEvent('token_refresh', 'Access Token hết hạn (-216), hệ thống đang thử tự động làm mới...');
      const newToken = await refreshZaloAccessToken();
      if (newToken) {
        res = await callZaloApi(newToken);
        data = await res.json();
        if (!context) console.log('[Zalo OA] Retry response after refresh:', data);
      }
    }

    if (data?.error === 0) {
      markBotSentMessage(userId, replyText);
      const messageId = data?.data?.message_id ? String(data.data.message_id) : undefined;
      markBotSentMessageId(userId, messageId);
      if (context) console.info('[ZALO_TEST_SEND] outbound confirmed');
      else logZaloEvent('outgoing_reply', `Đã gửi trả lời tới user ${userId}`, { text: replyText.slice(0, 120), zaloMsgId: messageId });
      return { success: true, messageId };
    } else {
      logZaloEvent('error', `Lỗi khi gửi tin tới Zalo: Mã ${data?.error} - ${data?.message}`, data);
      return { success: false };
    }
  } catch (err: any) {
    if (err?.message === 'ZALO_HUMAN_PAUSE_BLOCKED') {
      console.info(`[HUMAN_PAUSE_SKIP] stage=BEFORE_SEND customer=${userId} purpose=${purpose}`);
      return { success: false };
    }
    if (err?.message === 'ZALO_OA_SEND_BLOCKED') {
      console.info(`[HUMAN_PAUSE_SKIP] stage=BEFORE_SEND customer=${userId} purpose=${purpose}`);
      return { success: false };
    }
    logZaloEvent('error', `Ngoại lệ khi gửi tin Zalo: ${err?.message}`);
    console.error('[Zalo OA] Error sending message:', err);
    return { success: false };
  }
}

export async function sendZaloOAReply(userId: string, replyText: string, purpose: ZaloSendPurpose = 'BUSINESS_NOTIFICATION', context?: TestSendContext): Promise<boolean> {
  const result = await sendZaloOAReplyWithMeta(userId, replyText, purpose, context);
  return result.success;
}
