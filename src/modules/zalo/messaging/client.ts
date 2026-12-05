import { liveZalo } from '../../../config/env';
import { canSendZaloOA } from './policy';
import { getLinkedZaloIds } from './outbound-tracking';
import { markBotSentMessage } from './outbound-tracking';
import { getHumanPauseUntil } from '../../../chatbot/conversation/handover/pause';

export type ZaloSendPurpose = 'AI_REPLY' | 'AI_FOLLOW_UP' | 'AI_PAUSE_NOTICE' | 'TEST_CONTROL' | 'MANUAL_CRM' | 'BUSINESS_NOTIFICATION';
const PAUSE_GUARDED_PURPOSES = new Set<ZaloSendPurpose>(['AI_REPLY', 'AI_FOLLOW_UP', 'AI_PAUSE_NOTICE']);

export async function canSendByPurpose(userId: string, purpose: ZaloSendPurpose): Promise<boolean> {
  if (!canSendZaloOA(userId)) return false;
  if (!PAUSE_GUARDED_PURPOSES.has(purpose)) return true;
  const pauseUntil = await getHumanPauseUntil(getLinkedZaloIds(userId));
  return !pauseUntil || pauseUntil <= Date.now();
}

// The only HTTP transport for Zalo OA customer-service text messages.
async function postText(authToken: string, userId: string, text: string): Promise<Response> {
  return fetch('https://openapi.zalo.me/v3.0/oa/message/cs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', access_token: authToken },
    body: JSON.stringify({ recipient: { user_id: userId }, message: { text } }),
  });
}

export async function sendZaloOATextRequest(authToken: string, userId: string, text: string, purpose: ZaloSendPurpose = 'BUSINESS_NOTIFICATION'): Promise<Response> {
  // Check on every request, including retries after token refresh.
  if (!(await canSendByPurpose(userId, purpose))) throw new Error('ZALO_OA_SEND_BLOCKED');
  const response = await postText(authToken, userId, text);
  if (response.ok) {
    try {
      const payload = await response.clone().json();
      if (payload?.error === 0) markBotSentMessage(userId, text);
    } catch { /* sender handles response parsing and reports its own error */ }
  }
  return response;
}

// Legacy status probe. Fixed recipient and payload; never accepts customer IDs.
export async function probeZaloOAToken(authToken: string): Promise<Response> {
  if (!liveZalo) throw new Error('ZALO_OA_STATUS_PROBE_BLOCKED');
  return postText(authToken, 'test_health_check_user', 'ping');
}
