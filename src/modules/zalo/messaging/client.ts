import { liveZalo } from '../../../config/env';
import { canSendZaloOA } from './policy';
import { markBotSentMessage } from './outbound-tracking';

// The only HTTP transport for Zalo OA customer-service text messages.
async function postText(authToken: string, userId: string, text: string): Promise<Response> {
  return fetch('https://openapi.zalo.me/v3.0/oa/message/cs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', access_token: authToken },
    body: JSON.stringify({ recipient: { user_id: userId }, message: { text } }),
  });
}

export async function sendZaloOATextRequest(authToken: string, userId: string, text: string): Promise<Response> {
  // Check on every request, including retries after token refresh.
  if (!canSendZaloOA(userId)) throw new Error('ZALO_OA_SEND_BLOCKED');
  markBotSentMessage(userId, text);
  return postText(authToken, userId, text);
}

// Legacy status probe. Fixed recipient and payload; never accepts customer IDs.
export async function probeZaloOAToken(authToken: string): Promise<Response> {
  if (!liveZalo) throw new Error('ZALO_OA_STATUS_PROBE_BLOCKED');
  return postText(authToken, 'test_health_check_user', 'ping');
}
