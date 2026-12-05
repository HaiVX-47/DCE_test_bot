import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleZaloConversationEvent } from '../src/chatbot/conversation/controller';
import { clearHumanPause, getHumanPauseUntil, setHumanPauseUntil } from '../src/chatbot/conversation/handover/pause';
import { inMemoryCustomers } from '../src/modules/customer/state';
import { zaloUserSessions } from '../src/chatbot/conversation/state';
import { hasTestSendUnlock, revokeTestSendUnlock } from '../src/modules/zalo/messaging/test-send-unlock';
import { ensureActiveChatSession } from '../src/chatbot/conversation/service';

test('active human pause outranks #test and records the customer turn without AI, counters, or outbound', async () => {
  const user = `pause-test-priority-${Date.now()}`;
  const now = new Date().toISOString();
  inMemoryCustomers.set(user, {
    user_id: user, name: 'Pause test', phone: '', address: '', avatar: '', order_count: 0,
    first_interaction: now, last_interaction: now, last_message: '', shipping_info: {},
  });
  const { session } = ensureActiveChatSession(user);
  session.customerMessageCount = 20;
  session.consecutiveSpamCount = 2;
  await setHumanPauseUntil([user], Date.now() + 60_000);

  await handleZaloConversationEvent({
    event_name: 'user_send_text',
    user_id_by_app: user,
    sender: { id: user },
    recipient: { id: 'oa-account' },
    message: { msg_id: `${user}-message`, text: '#test' },
  });

  const handledSession = zaloUserSessions.get(user);
  assert.equal(hasTestSendUnlock(user), false);
  assert.equal(handledSession?.customerMessageCount, 20);
  assert.equal(handledSession?.consecutiveSpamCount, 2);
  assert.ok(handledSession?.history.some((turn) => turn.role === 'user' && turn.content === '#test'));
  assert.ok((await getHumanPauseUntil([user]))! > Date.now() + 25 * 60 * 1000);
  await clearHumanPause([user]);
  revokeTestSendUnlock([user]);
  zaloUserSessions.delete(user);
  inMemoryCustomers.delete(user);
});
