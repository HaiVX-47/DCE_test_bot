import './setup';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import express from 'express';
import test from 'node:test';
import { expressBasicRouter } from '../src/chatbot/express-basic/routes';
import { clearExpressBasicSessionsForTests, getExperimentSession, getOrCreateZaloSession, getSession } from '../src/chatbot/express-basic/session';
import { geminiState } from '../src/chatbot/models/gemini';
import { zaloUserSessions } from '../src/chatbot/conversation/state';
import { inMemoryOrders } from '../src/modules/booking/state';
import { zaloLogHistory } from '../src/modules/zalo/events';

test('playground endpoint isolates experiments, deduplicates message IDs and has no live Zalo side effects', async () => {
  clearExpressBasicSessionsForTests();
  const before = { zalo: zaloUserSessions.size, orders: inMemoryOrders.length, logs: zaloLogHistory.length };
  const originalAI = geminiState.ai;
  const originalAppUrl = process.env.APP_URL;
  process.env.APP_URL = 'https://forms.example.com';
  let calls = 0;
  (geminiState as any).ai = { models: { generateContent: async ({ contents }: { contents: string }) => {
    calls++;
    const input = JSON.parse(contents);
    let result: unknown;
    if (input.message !== undefined) {
      const intent = input.message === 'request' ? 'SERVICE_REQUEST' : 'PROVIDE_INFO';
      result = { intent, matchedIntents: [intent], reason: 'isolated endpoint test', reply: '', spamAssessment: { isSpam: false, reason: 'normal test message' } };
    }
    else if (input.mode === 'EXTRACT') result = { status: 'DONE', fields: { pickup: input.customerMessage === 'pickup' ? '293 phố Vọng, Hà Nội' : null, destination: input.customerMessage === 'otherpickup' ? '123 Lạch Tray, Hải Phòng' : null, items: null, deliveryTime: null, notes: null }, unresolvedFields: [] };
    else result = { reply: 'Vui lòng bổ sung thông tin còn thiếu.' };
    return { text: JSON.stringify(result), usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 } };
  } } };
  const app = express();
  app.use(express.json());
  app.use(expressBasicRouter);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const request = (experimentId: string, messageId: string, message: string) => fetch(`${base}/api/express-basic/playground`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ experimentId, messageId, message }) });
    const first = await (await request('experiment-a', 'same-id', 'pickup')).json();
    const duplicate = await (await request('experiment-a', 'same-id', 'pickup')).json();
    const other = await (await request('experiment-b', 'different-id', 'otherpickup')).json();
    const formOffer = await (await request('experiment-form', 'form-message-id', 'request')).json();
    const repeatedFormOffer = await (await request('experiment-form', 'form-message-id', 'request')).json();
    assert.deepEqual(first, duplicate);
    assert.deepEqual(formOffer, repeatedFormOffer);
    assert.equal(formOffer.formSent, true);
    assert.match(formOffer.reply, /https:\/\/forms\.example\.com\/form\/express\?t=[a-f0-9]{64}/u);
    assert.equal(calls, 9); // repeated messageId returns the cached single classification/form offer
    assert.equal(first.draft.pickup, '293 phố Vọng, Hà Nội');
    assert.equal(other.draft.pickup, '');
    assert.equal(other.draft.destination, '123 Lạch Tray, Hải Phòng');
    assert.equal(zaloUserSessions.size, before.zalo);
    assert.equal(inMemoryOrders.length, before.orders);
    assert.equal(zaloLogHistory.length, before.logs);
    const invalid = await request('../bad', 'x', 'hello');
    assert.equal(invalid.status, 400);
    const extra = await fetch(`${base}/api/express-basic/playground`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ experimentId: 'x', message: 'hi', history: [] }) });
    assert.equal(extra.status, 400);

    const zaloOwner = { channel: 'ZALO' as const, oaId: 'oa-session-isolation', customerId: 'cust-session-isolation', recipientUserId: 'recipient-session-isolation', conversationSessionId: 'conversation-session-isolation' };
    const zaloSession = getOrCreateZaloSession(zaloOwner).session;
    assert.equal(getExperimentSession(zaloSession.sessionId), undefined);
    const privateRead = await fetch(`${base}/api/express-basic/session/${zaloSession.sessionId}`);
    assert.equal(privateRead.status, 404);
    const privateReset = await fetch(`${base}/api/express-basic/session/reset`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ experimentId: zaloSession.sessionId }),
    });
    assert.equal(privateReset.status, 200);
    assert.equal(getSession(zaloSession.sessionId)?.owner.channel, 'ZALO');
    assert.equal(getOrCreateZaloSession(zaloOwner).session.sessionId, zaloSession.sessionId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    (geminiState as any).ai = originalAI;
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
    clearExpressBasicSessionsForTests();
  }
});

test('Web and Zalo share Express Basic while sessions and playground access stay isolated', async () => {
  const controller = await readFile(new URL('../src/chatbot/conversation/controller.ts', import.meta.url), 'utf8');
  const app = await readFile(new URL('../src/frontend/App.tsx', import.meta.url), 'utf8');
  const serverSource = await readFile(new URL('../server.ts', import.meta.url), 'utf8');
  const basicRoutes = await readFile(new URL('../src/chatbot/express-basic/routes.ts', import.meta.url), 'utf8');
  assert.match(controller, /processExpressBasic\(/u);
  assert.doesNotMatch(controller, /processChatPipeline|processZaloChat|runExpressAgent|handleCustomerZaloWorkflow|handleCustomerClosingWorkflow/u);
  assert.match(app, /\/api\/express-basic\/playground/u);
  assert.doesNotMatch(app, /\/api\/express-agent\/playground/u);
  assert.doesNotMatch(app, /\/api\/chat(?:\/jobs)?|passenger-transport|cargo-transport/u);
  assert.match(serverSource, /expressBasicRouter/u);
  assert.doesNotMatch(serverSource, /chatRouter|playgroundRouter|passengerTransportRouter|cargoTransportRouter|startIdleFollowUp/u);
  assert.match(basicRoutes, /getExperimentSession\(experimentId\)/u);
  const basic = await readFile(new URL('../src/chatbot/express-basic/service.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(basic + basicRoutes, /processChatPipeline|processZaloChat|runExpressAgent|expressStep|routeConversation|handleCustomerZaloWorkflow|handleCustomerClosingWorkflow|sendChatbotReply|zalo\/messaging|orchestrator/iu);

  clearExpressBasicSessionsForTests();
  const owner = { channel: 'ZALO' as const, oaId: 'oa-a', customerId: 'cust-a', recipientUserId: 'recipient-a', conversationSessionId: 'chat-24h-a' };
  const zalo = getOrCreateZaloSession(owner, ['linked-a']).session;
  const otherCustomer = getOrCreateZaloSession({ ...owner, customerId: 'cust-b', recipientUserId: 'recipient-b', conversationSessionId: 'chat-24h-b' }).session;
  assert.notEqual(zalo.sessionId, otherCustomer.sessionId);
  assert.equal(getOrCreateZaloSession(owner, ['linked-a']).session.sessionId, zalo.sessionId);
  assert.equal(getSession(zalo.sessionId)?.owner.channel, 'ZALO');
  assert.equal(getSession('experiment-private-zalo-session'), undefined);
});
