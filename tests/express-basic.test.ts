import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ThinkingLevel, recentHistory, type ModelCall } from '../src/chatbot/services/gemini-client';
import { ChainError } from '../src/chatbot/chains/trace';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { processInformationExtraction, validateInformationResult } from '../src/chatbot/express-basic/info/extraction';
import { INFORMATION_EXTRACTION_SCHEMA } from '../src/chatbot/express-basic/info/schema';
import { INFORMATION_EXTRACTION_SYSTEM } from '../src/chatbot/express-basic/info/prompt';
import { INFORMATION_CLARIFICATION_SYSTEM } from '../src/chatbot/express-basic/info/prompt';
import { EXPRESS_BASIC_INTENTS, type ExpressBasicAnalysis, type ExpressBasicSession } from '../src/chatbot/express-basic/types';
import { EXPRESS_BASIC_SYSTEM, EXPRESS_BASIC_SCHEMA } from '../src/chatbot/express-basic/prompt';
import { validateAnalysis } from '../src/chatbot/express-basic/validator';
import { createEmptyDraft, updateDraft } from '../src/chatbot/express-basic/draft';
import { clearExpressBasicSessionsForTests, ensureFormToken, getExperimentSession, getOrCreateSession, getSessionByFormToken, isCurrentSession, replaceClosedSessionWithNewOrder } from '../src/chatbot/express-basic/session';
import { EXPRESS_FORM_PATH, EXPRESS_REPLIES, getExpressFormBaseUrl, INTENT_PRIORITY, resolveIntentPriority } from '../src/chatbot/express-basic/rules';

const analysis = (intent: ExpressBasicAnalysis['intent'], reply = '', matchedIntents: ExpressBasicAnalysis['matchedIntents'] = [intent]): ExpressBasicAnalysis => ({ intent, matchedIntents, reason: `mock ${intent}`, reply, spamAssessment: { isSpam: false, reason: 'valid test conversation' } });
const modelCall = (value: unknown): ModelCall => async () => ({ value, detail: { model: 'mock-gemini', metadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 } } });
const extraction = (inputFields: Record<string, unknown>, status: 'DONE' | 'NEED_CUSTOMER_INFO' = 'DONE') => {
  const fields: Record<string, unknown> = {
    pickup: null, destination: null, items: null, deliveryTime: null, notes: null,
    ...inputFields,
  };
  if (Array.isArray(fields.items)) {
    fields.items = fields.items.map((rawItem: any, index: number) => {
      const operation = rawItem.operation || (rawItem.id ? 'UPDATE' : 'ADD');
      return {
      operationId: `test-op-${index}-${String(rawItem.name || 'item').toLowerCase().replace(/[^a-z0-9]+/gu, '-')}`,
      operation,
      id: rawItem.id ?? null,
      name: null, quantity: operation === 'ADD' ? 1 : null, weight: null, weightUnit: null, dimensions: null,
      ...rawItem,
    }; });
  }
  return { status, fields, unresolvedFields: [] };
};
function stagedCall(classification: ExpressBasicAnalysis, extractionResult: unknown, repairResult?: (input: any) => unknown, clarification = 'Vui lòng bổ sung thông tin còn thiếu ạ.'): ModelCall {
  return async (system, input) => {
    const address = (input as any)?.address;
    if (typeof address === 'string') {
      const normalized = address.includes('phố Vọng')
        ? address.replace(/,?\s*Hà Nội$/u, ', Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội')
        : address.includes('Lạch Tray')
          ? address.replace(/,?\s*Hải Phòng$/u, ', Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng')
          : address;
      return { value: { address: normalized }, detail: { metadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } } };
    }
    if ((input as any)?.message !== undefined) return { value: classification, detail: { model: 'mock-gemini', metadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 } } };
    if ((input as any)?.mode === 'EXTRACT') return { value: extractionResult, detail: { model: 'mock-gemini', metadata: { promptTokenCount: 11, candidatesTokenCount: 5, totalTokenCount: 16 } } };
    if ((input as any)?.mode === 'REPAIR') return { value: typeof repairResult === 'function' ? repairResult(input) : repairResult, detail: { model: 'mock-gemini', metadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 } } };
    if (system.includes('requiredClarifications') || (input as any)?.requiredClarifications) return { value: { reply: clarification }, detail: { model: 'mock-gemini', metadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 } } };
    return { value: { reply: clarification }, detail: {} };
  };
}
function session(id = 'test-session'): ExpressBasicSession { return getOrCreateSession(id); }

test('runtime validator accepts seven intents and rejects malformed output', () => {
  for (const intent of EXPRESS_BASIC_INTENTS) {
    const reply = intent === 'INQUIRY' || intent === 'SUPPORT' || intent === 'STOP' ? 'Có thông tin trong knowledge.' : '';
    assert.equal(validateAnalysis(analysis(intent, reply)).intent, intent);
  }
  assert.throws(() => validateAnalysis(null), /NOT_OBJECT/);
  assert.throws(() => validateAnalysis({ ...analysis('GREETING'), intent: 'TOUR' }), /INVALID_INTENT/);
  assert.throws(() => validateAnalysis({ ...analysis('GREETING'), fields: {} }), /UNEXPECTED_RESULT_PROPERTY/);
  assert.throws(() => validateAnalysis({ ...analysis('INQUIRY'), inquiryTarget: 'CURRENT_QUOTE' }), /UNEXPECTED_RESULT_PROPERTY/);
  assert.equal(validateAnalysis({ ...analysis('PROVIDE_INFO', 'unexpected') }).intent, 'PROVIDE_INFO');
  assert.throws(() => validateAnalysis({ ...analysis('GREETING'), extra: true }), /UNEXPECTED_RESULT_PROPERTY/);
  assert.deepEqual(validateAnalysis({ ...analysis('GREETING'), matchedIntents: ['GREETING', 'NOT_AN_INTENT', 'GREETING'] }).matchedIntents, ['GREETING', 'GREETING']);
});

test('Human Pause superseding Gemini classification suppresses the result without mutating the committed session', async () => {
  clearExpressBasicSessionsForTests();
  const committed = session('human-pause-inflight');
  committed.draft.pickup = '293 phố Vọng, Hà Nội';
  const working = structuredClone(committed);
  let canContinue = true;
  let release!: (value: { value: ExpressBasicAnalysis; detail: {} }) => void;
  const pending = new Promise<{ value: ExpressBasicAnalysis; detail: {} }>((resolve) => { release = resolve; });
  let calls = 0;
  const turn = processExpressBasic(working, 'chuyển giúp tôi hàng', async () => { calls++; return pending; }, { channel: 'ZALO', deferTokenRegistry: true, shouldContinue: () => canContinue });
  await new Promise((resolve) => setImmediate(resolve));
  canContinue = false;
  release({ value: analysis('PROVIDE_INFO'), detail: {} });
  const result = await turn;
  assert.equal(result.suppressed, true);
  assert.equal(calls, 1);
  assert.equal(committed.draftVersion, 0);
  assert.equal(committed.lastIntent, undefined);
  assert.equal(committed.history.length, 0);
  assert.equal(committed.formToken, null);
  clearExpressBasicSessionsForTests();
});

test('intent precedence is one canonical order and resolves all required candidate combinations', () => {
  assert.deepEqual(INTENT_PRIORITY, ['STOP', 'SUPPORT', 'PROVIDE_INFO', 'INQUIRY', 'SERVICE_REQUEST', 'GREETING', 'UNKNOWN']);
  const cases: Array<[unknown, ExpressBasicAnalysis['intent']]> = [
    [['GREETING', 'SERVICE_REQUEST'], 'SERVICE_REQUEST'],
    [['SERVICE_REQUEST', 'PROVIDE_INFO'], 'PROVIDE_INFO'],
    [['INQUIRY', 'PROVIDE_INFO'], 'PROVIDE_INFO'],
    [['PROVIDE_INFO', 'SUPPORT'], 'SUPPORT'],
    [['SUPPORT', 'STOP'], 'STOP'],
    [['GREETING', 'UNKNOWN'], 'GREETING'],
    [['PROVIDE_INFO', 'PROVIDE_INFO'], 'PROVIDE_INFO'],
    [['UNKNOWN'], 'UNKNOWN'],
  ];
  for (const [matched, expected] of cases) assert.equal(resolveIntentPriority(matched), expected);
  assert.equal(resolveIntentPriority(['BAD', null, 42]), null);
  assert.equal(resolveIntentPriority(null), null);
  assert.deepEqual((EXPRESS_BASIC_SCHEMA as any).required, ['intent', 'matchedIntents', 'reason', 'reply', 'spamAssessment']);
  assert.equal((EXPRESS_BASIC_SCHEMA as any).properties.matchedIntents.minItems, '1');
  assert.equal((EXPRESS_BASIC_SCHEMA as any).properties.matchedIntents.maxItems, '7');
  assert.deepEqual((EXPRESS_BASIC_SCHEMA as any).properties.matchedIntents.items.enum, [...INTENT_PRIORITY]);
});

test('Rule Base overrides Gemini primary intent, discards its unrelated reply, and traces the executed intent', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('priority-override');
  const result = await processExpressBasic(current, 'Tôi cần hỗ trợ, nhưng dừng yêu cầu', modelCall({
    intent: 'SUPPORT', matchedIntents: ['SUPPORT', 'STOP'], reason: 'Khách yêu cầu hỗ trợ và dừng', reply: 'Nội dung chỉ dành cho nhánh hỗ trợ.', spamAssessment: { isSpam: false, reason: 'support request' },
  }));
  assert.equal(result.intent, 'STOP');
  assert.equal(result.reply, EXPRESS_REPLIES.closing);
  assert.equal(result.closed, true);
  const resolution = result.aiTrace?.steps.find((step) => step.node === 'intent_priority_resolution');
  assert.equal(resolution?.reason, 'INTENT_PRIORITY_OVERRIDDEN');
  assert.deepEqual((resolution?.detail as any).matchedIntents, ['SUPPORT', 'STOP']);
  assert.equal((resolution?.detail as any).finalIntent, 'STOP');
  assert.equal((resolution?.detail as any).overridden, true);
  assert.equal((resolution?.detail as any).replyAllowed, true);
  assert.equal((resolution?.detail as any).geminiReplyDiscarded, true);
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'intent_handler' && step.reason === 'HANDLE_STOP'));
});

test('classifier replies are filtered by final intent without turning reply mismatches into system errors', async () => {
  const cases: Array<{
    id: string;
    intent: ExpressBasicAnalysis['intent'];
    matched: ExpressBasicAnalysis['matchedIntents'];
    reply: string;
    expected: ExpressBasicAnalysis['intent'];
    shouldExtract?: boolean;
    expectedReply?: string;
    expectedClosed?: boolean;
  }> = [
    { id: 'reply-provide', intent: 'PROVIDE_INFO', matched: ['PROVIDE_INFO'], reply: 'Không dùng câu này.', expected: 'PROVIDE_INFO', shouldExtract: true },
    { id: 'reply-inquiry-overridden', intent: 'INQUIRY', matched: ['INQUIRY', 'PROVIDE_INFO'], reply: 'Không dùng câu này.', expected: 'PROVIDE_INFO', shouldExtract: true },
    { id: 'reply-greeting', intent: 'GREETING', matched: ['GREETING'], reply: 'Không dùng câu này.', expected: 'GREETING', expectedReply: EXPRESS_REPLIES.greeting },
    { id: 'reply-unknown', intent: 'UNKNOWN', matched: ['UNKNOWN'], reply: 'Không dùng câu này.', expected: 'UNKNOWN', expectedReply: EXPRESS_REPLIES.unknown },
    { id: 'reply-inquiry-empty', intent: 'INQUIRY', matched: ['INQUIRY'], reply: '', expected: 'INQUIRY', expectedReply: EXPRESS_REPLIES.fallback },
    { id: 'reply-support-empty', intent: 'SUPPORT', matched: ['SUPPORT'], reply: '', expected: 'SUPPORT', expectedReply: EXPRESS_REPLIES.fallback },
    { id: 'reply-stop-priority', intent: 'PROVIDE_INFO', matched: ['PROVIDE_INFO', 'STOP'], reply: 'Không dùng câu này.', expected: 'STOP', expectedReply: EXPRESS_REPLIES.closing, expectedClosed: true },
  ];

  for (const item of cases) {
    clearExpressBasicSessionsForTests();
    let classifierCalls = 0;
    let extractionCalls = 0;
    const call: ModelCall = async (_system, input) => {
      if ((input as any)?.message !== undefined) {
        classifierCalls++;
        return { value: { intent: item.intent, matchedIntents: item.matched, reason: 'test', reply: item.reply, spamAssessment: { isSpam: false, reason: 'test message' } }, detail: {} };
      }
      if ((input as any)?.mode === 'EXTRACT') {
        extractionCalls++;
        return { value: extraction({ items: [{ name: 'Hoa quả', weight: 5, weightUnit: 'kg' }] }), detail: {} };
      }
      if ((input as any)?.requiredClarifications) return { value: { reply: 'Vui lòng gửi địa chỉ cụ thể ạ.' }, detail: {} };
      return { value: { reply: 'Vui lòng bổ sung thông tin ạ.' }, detail: {} };
    };
    const result = await processExpressBasic(session(item.id), 'Tin nhắn kiểm thử', call);
    assert.equal(result.aiTrace?.source === 'error', false, item.id);
    assert.equal(result.intent, item.expected, item.id);
    assert.equal(classifierCalls, 1, item.id);
    assert.equal(result.closed, Boolean(item.expectedClosed), item.id);
    if (item.shouldExtract) {
      assert.equal(extractionCalls, 1, item.id);
      assert.ok(result.aiTrace?.steps.some((step) => step.node === 'info_extraction'), item.id);
    } else {
      assert.equal(extractionCalls, 0, item.id);
    }
    if (item.expectedReply) assert.equal(result.reply, item.expectedReply, item.id);
    const trace = result.aiTrace?.steps.find((step) => step.node === 'intent_priority_resolution');
    assert.equal((trace?.detail as any)?.replyAllowed, ['INQUIRY', 'SUPPORT', 'STOP'].includes(item.expected), item.id);
    assert.equal((trace?.detail as any)?.geminiReplyDiscarded, Boolean(item.reply) && (!['INQUIRY', 'SUPPORT', 'STOP'].includes(item.expected) || item.expected !== item.intent), item.id);
  }
});

test('empty or wholly invalid matchedIntents fail closed and are not treated as semantic UNKNOWN', async () => {
  for (const [id, matchedIntents] of [['priority-empty', []], ['priority-invalid', ['BAD', null, 7]]] as const) {
    clearExpressBasicSessionsForTests();
    let calls = 0;
    const result = await processExpressBasic(session(id), 'Tôi muốn gửi hàng', async () => {
      calls++;
      return { value: { intent: 'SERVICE_REQUEST', matchedIntents, reason: 'mock', reply: '', spamAssessment: { isSpam: false, reason: 'service request' } }, detail: {} };
    });
    assert.equal(calls, 1);
    assert.equal(result.intent, null);
    assert.equal(result.reply, EXPRESS_REPLIES.fallback);
    assert.equal(result.aiTrace?.source, 'error');
    assert.equal(result.aiTrace?.reason, 'INVALID_INTENT_OUTPUT');
    assert.equal(result.aiTrace?.steps.find((step) => step.node === 'intent_priority_resolution')?.reason, 'INVALID_INTENT_OUTPUT');
    assert.ok(!result.aiTrace?.steps.some((step) => step.node === 'intent_handler' && step.reason === 'HANDLE_UNKNOWN'));
  }
});

test('each normal turn calls Gemini once; greeting is answered by a fixed rule', async () => {
  clearExpressBasicSessionsForTests();
  let calls = 0;
  let thinkingLevel: unknown;
  let systemPrompt = '';
  let schema: unknown;
  const call: ModelCall = async (system, _input, inputSchema, level) => { calls++; systemPrompt = system; schema = inputSchema; thinkingLevel = level; return { value: analysis('GREETING'), detail: { metadata: { thoughtsTokenCount: 2, promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 27 } } }; };
  const result = await processExpressBasic(session(), 'chào bạn', call);
  assert.equal(calls, 1);
  assert.equal(systemPrompt, EXPRESS_BASIC_SYSTEM);
  assert.deepEqual(schema, EXPRESS_BASIC_SCHEMA);
  assert.equal(thinkingLevel, ThinkingLevel.MINIMAL);
  assert.equal(result.intent, 'GREETING');
  assert.equal(result.reply, EXPRESS_REPLIES.greeting);
  assert.equal(result.aiTrace?.architecture, 'EXPRESS_BASIC');
  assert.equal(result.aiTrace?.intent, 'GREETING');
  assert.equal(result.aiTrace?.replySource, 'RULE_BASE');
  assert.equal(result.aiTrace?.thinkingLevel, ThinkingLevel.MINIMAL);
  assert.equal(result.aiTrace?.thoughtsTokenCount, 2);
  assert.equal(result.aiTrace?.promptTokenCount, 20);
  assert.equal(result.aiTrace?.candidatesTokenCount, 5);
  assert.equal(result.aiTrace?.totalTokenCount, 27);
  assert.equal(typeof result.aiTrace?.elapsedMs, 'number');
  assert.equal(result.aiTrace?.steps.filter((step) => step.node === 'gemini_intent').length, 1);
  const intentNode = result.aiTrace?.steps.find((step) => step.node === 'gemini_intent');
  assert.equal((intentNode?.detail as any).systemPrompt, EXPRESS_BASIC_SYSTEM);
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'rule_base_reply' && step.reason === 'REPLY_SOURCE_RULE_BASE'));
});

test('quote-history INQUIRY keeps Gemini answer and does not create or replay a quote', async () => {
  clearExpressBasicSessionsForTests();
  let pricingTraceCount = 0;
  const result = await processExpressBasic(
    session('quote-history-target'),
    'Báo giá lần đầu của mình là bao nhiêu?',
    async () => ({
      value: analysis('INQUIRY', 'Lần đầu em đã báo 180.000 đồng ạ.'),
      detail: {},
    }),
  );
  pricingTraceCount = result.aiTrace?.steps.filter((step) => step.node === 'pricing').length || 0;
  assert.equal(result.intent, 'INQUIRY');
  assert.equal(result.reply, 'Lần đầu em đã báo 180.000 đồng ạ.');
  assert.equal(result.quoteVersion, undefined);
  assert.equal(pricingTraceCount, 0);
});

test('intent examples route to the existing seven-intent handlers and trace the replaced prompt', async () => {
  clearExpressBasicSessionsForTests();
  const cases: Array<[string, ExpressBasicAnalysis['intent']]> = [
    ['Chào bạn', 'GREETING'],
    ['Tôi muốn gửi hàng', 'SERVICE_REQUEST'],
    ['Tôi muốn gửi 5 cân giấy', 'PROVIDE_INFO'],
    ['Chào bạn, mình muốn gửi hoa quả', 'PROVIDE_INFO'],
    ['Gửi 5kg giấy từ Hà Nội về Hải Phòng hết bao nhiêu?', 'PROVIDE_INFO'],
    ['Bên bạn tính giá thế nào?', 'INQUIRY'],
    ['Tôi không mở được form', 'SUPPORT'],
    ['Tôi không gửi nữa', 'STOP'],
  ];
  for (const [index, [message, expected]] of cases.entries()) {
    const current = session(`intent-table-${index}`);
    const call: ModelCall = async (system, input, schema, level) => {
      assert.equal(level, ThinkingLevel.MINIMAL);
      if ((input as any).message !== undefined) {
        assert.equal(system, EXPRESS_BASIC_SYSTEM);
        assert.deepEqual(schema, EXPRESS_BASIC_SCHEMA);
        return { value: analysis(expected, ['INQUIRY', 'SUPPORT', 'STOP'].includes(expected) ? 'Em có thể hỗ trợ nội dung này ạ.' : ''), detail: {} };
      }
      if ((input as any).mode === 'EXTRACT') return { value: extraction({ items: [{ name: 'Hoa quả', weight: 5, weightUnit: 'kg' }] }), detail: {} };
      return { value: { reply: 'Anh/chị vui lòng bổ sung thông tin còn thiếu ạ.' }, detail: {} };
    };
    const result = await processExpressBasic(current, message, call);
    assert.equal(result.intent, expected, message);
    const intentTrace = result.aiTrace?.steps.find((step) => step.node === 'gemini_intent');
    assert.equal((intentTrace?.detail as any).systemPrompt, EXPRESS_BASIC_SYSTEM);
  }
});

test('service request offers relative form path once per isolated session', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('session-a');
  const originalAppUrl = process.env.APP_URL;
  process.env.APP_URL = 'https://forms.example.com';
  try {
    const first = await processExpressBasic(current, 'Tôi muốn gửi hàng', modelCall(analysis('SERVICE_REQUEST')));
    assert.match(first.formPath || '', new RegExp(`^${EXPRESS_FORM_PATH.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\?t=[a-f0-9]{64}$`, 'u'));
    assert.equal(first.formSent, true);
    assert.match(first.reply, /Dạ, anh\/chị vui lòng cung cấp thông tin vận chuyển/u);
    assert.match(first.reply, /Anh\/chị cũng có thể cung cấp thông tin qua biểu mẫu sau:/u);
    assert.match(first.reply, /https:\/\/forms\.example\.com\/form\/express\?t=[a-f0-9]{64}/u);
    assert.equal(current.history.at(-1)?.content, first.reply);
    assert.doesNotMatch(JSON.stringify(first.aiTrace), new RegExp(current.formToken || 'NEVER_MATCH', 'u'));

    const second = await processExpressBasic(current, 'Tôi muốn gửi hàng tiếp', modelCall(analysis('SERVICE_REQUEST')));
    assert.equal(second.formPath, null);
    assert.equal(second.reply, EXPRESS_REPLIES.formAlreadySent);
    const update = await processExpressBasic(current, 'Lấy tại 293 phố Vọng, Hà Nội', stagedCall(analysis('PROVIDE_INFO'), extraction({ pickup: '293 phố Vọng, Hà Nội' })));
    assert.equal(update.formPath, null);
    assert.match(update.draft.pickup, /Phường Đồng Tâm/u);
    assert.equal(update.aiTrace?.steps.filter((step) => step.node === 'info_extraction').length, 1);
    assert.equal(update.aiTrace?.steps.filter((step) => step.node === 'info_clarification').length, 1);
  } finally {
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
  }
});

test('an incomplete PROVIDE_INFO preserves Gemini clarification and appends one form URL without another model call', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('provide-info-form');
  const originalAppUrl = process.env.APP_URL;
  process.env.APP_URL = 'https://forms.example.com';
  let calls = 0;
  const clarification = 'Em đã ghi nhận 5kg sách. Anh/chị cho em xin địa chỉ lấy và giao hàng ạ.';
  const call: ModelCall = async (_system, input) => {
    calls++;
    if ((input as any).message !== undefined) return { value: analysis('PROVIDE_INFO'), detail: {} };
    if ((input as any).mode === 'EXTRACT') return { value: extraction({ items: [{ name: 'Sách', weight: 5, weightUnit: 'kg' }] }), detail: {} };
    return { value: { reply: clarification }, detail: {} };
  };
  try {
    const result = await processExpressBasic(current, 'Gửi 5kg sách', call);
    assert.equal(result.formSent, true);
    assert.match(result.reply, new RegExp(`^${clarification.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`));
    assert.match(result.reply, /Anh\/chị cũng có thể cung cấp thông tin qua biểu mẫu sau:\nhttps:\/\/forms\.example\.com\/form\/express\?t=[a-f0-9]{64}$/u);
    assert.equal(result.formPath, `${EXPRESS_FORM_PATH}?t=${current.formToken}`);
    assert.equal(calls, 3); // intent + extraction + clarification; form post-processing calls no Gemini
    assert.equal(current.history.length, 2); // one customer message and one final bot reply
    assert.equal(current.history.at(-1)?.content, result.reply);
    assert.doesNotMatch(JSON.stringify(result.aiTrace), new RegExp(current.formToken || 'NEVER_MATCH', 'u'));
  } finally {
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
  }
});

test('complete PROVIDE_INFO quotes without offering a form; non-request intents never offer one', async () => {
  clearExpressBasicSessionsForTests();
  const originalAppUrl = process.env.APP_URL;
  process.env.APP_URL = 'https://forms.example.com';
  try {
    const complete = session('provide-info-complete');
    const completeResult = await processExpressBasic(complete, 'Gửi hồ sơ Hà Nội Hải Phòng', stagedCall(analysis('PROVIDE_INFO'), extraction({
      pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
      destination: '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
      items: [{ name: 'Hồ sơ', weight: 1, weightUnit: 'kg' }],
      deliveryTime: 'Chiều mai khoảng 14h',
    })));
    assert.equal(completeResult.validation?.status, 'VALID');
    assert.equal(completeResult.quote?.status, 'SUCCESS');
    assert.equal(completeResult.formPath, null);
    assert.equal(completeResult.formSent, false);
    assert.doesNotMatch(completeResult.reply, /biểu mẫu|https:\/\//iu);

    const inquiry = await processExpressBasic(session('inquiry-no-form'), 'Quy trình thế nào?', modelCall(analysis('INQUIRY', 'Em sẽ hướng dẫn quy trình ạ.')));
    assert.equal(inquiry.formPath, null);
    assert.equal(inquiry.formSent, false);
    const stop = await processExpressBasic(session('stop-no-form'), 'Dừng yêu cầu', modelCall(analysis('STOP', 'Cảm ơn anh/chị.')));
    assert.equal(stop.formPath, null);
    assert.equal(stop.formSent, false);
    assert.equal(stop.closed, true);
    const greeting = await processExpressBasic(session('greeting-no-form'), 'Chào bạn', modelCall(analysis('GREETING')));
    assert.equal(greeting.formPath, null);
    assert.equal(greeting.formSent, false);
  } finally {
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
  }
});

test('form URL policy allows localhost only outside production and requires public HTTPS in production', () => {
  assert.equal(getExpressFormBaseUrl('', 'test'), 'http://localhost:2700');
  assert.equal(getExpressFormBaseUrl('https://forms.example.com/', 'production'), 'https://forms.example.com');
  assert.throws(() => getExpressFormBaseUrl('http://localhost:2700', 'production'), /PUBLIC_HTTPS/u);
  assert.throws(() => getExpressFormBaseUrl('http://forms.example.com', 'test'), /MUST_BE_HTTPS/u);
  assert.throws(() => getExpressFormBaseUrl('not a URL', 'test'), /APP_URL_INVALID/u);
});

test('invalid public APP_URL does not create a form token or mark formSent', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('invalid-form-url');
  const originalAppUrl = process.env.APP_URL;
  const originalNodeEnv = process.env.NODE_ENV;
  process.env.APP_URL = 'http://forms.example.com';
  process.env.NODE_ENV = 'production';
  try {
    const result = await processExpressBasic(current, 'Tôi muốn gửi hàng', modelCall(analysis('SERVICE_REQUEST')));
    assert.equal(result.formPath, null);
    assert.equal(result.formSent, false);
    assert.equal(current.formToken, null);
    assert.equal(result.reply, EXPRESS_REPLIES.serviceRequest);
    assert.ok(result.aiTrace?.steps.some((step) => step.node === 'express_form_sent' && step.reason === 'EXPRESS_FORM_APP_URL_MUST_BE_PUBLIC_HTTPS'));
  } finally {
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  }
});

test('PROVIDE_INFO sends classifier-only output then extracts and asks only missing fields', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('split-info');
  const levels: unknown[] = [];
  const call: ModelCall = async (_system, input, _schema, level) => {
    levels.push(level);
    if ((input as any).message) return { value: analysis('PROVIDE_INFO'), detail: { metadata: { promptTokenCount: 1, totalTokenCount: 1 } } };
    if ((input as any).mode === 'EXTRACT') return { value: extraction({ pickup: '293 phố Vọng, Hà Nội' }, 'NEED_CUSTOMER_INFO'), detail: { metadata: { promptTokenCount: 2, totalTokenCount: 2 } } };
    return { value: { reply: 'Anh/chị cho em xin địa chỉ giao hàng, mặt hàng và thời gian giao nhận ạ.' }, detail: { metadata: { promptTokenCount: 3, totalTokenCount: 3 } } };
  };
  const result = await processExpressBasic(current, 'Lấy ở 293 phố Vọng', call);
  assert.equal(result.intent, 'PROVIDE_INFO');
  assert.equal(result.draft.pickup, '293 phố Vọng, Hà Nội');
  assert.match(result.reply, /^Anh\/chị cho em xin địa chỉ giao hàng, mặt hàng và thời gian giao nhận ạ\.\n\nAnh\/chị cũng có thể cung cấp thông tin qua biểu mẫu sau:\nhttps?:\/\/.+\/form\/express\?t=[a-f0-9]{64}$/u);
  assert.ok(result.formPath?.startsWith(`${EXPRESS_FORM_PATH}?t=`));
  assert.equal(levels.length, 4);
  assert.ok(levels.every((level) => level === ThinkingLevel.MINIMAL));
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'order_completeness' && step.reason === 'ORDER_DRAFT_NEEDS_CUSTOMER_INFO'));
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'info_clarification'));
});

test('invalid EXTRACT value gets one targeted REPAIR and then passes Rule Base', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('repair-success');
  let repairInput: any;
  const good = { pickup: '293 phố Vọng, Hà Nội', destination: '123 đường Lạch Tray, Hải Phòng', deliveryTime: 'Chiều mai khoảng 14h', items: [{ name: 'Sách', weight: 2, weightUnit: 'kg' }] };
  const call = stagedCall(analysis('PROVIDE_INFO'), extraction({ ...good, items: [{ name: 'Sách', weight: -2, weightUnit: 'kg' }] }), (input) => {
    repairInput = input;
    const itemId = input.validationFeedback[0].relatedContext.itemId;
    return extraction({ items: [{ operationId: input.originalOperations[0].operationId, operation: 'ADD', id: itemId, weight: 2, weightUnit: 'kg' }] });
  });
  const result = await processExpressBasic(current, 'Sách 2kg, lấy Hà Nội giao Hải Phòng chiều mai', call);
  assert.equal(result.validation?.status, 'VALID');
  assert.equal(result.draft.items[0].weight, 2);
  assert.match(result.draft.pickup, /Phường Đồng Tâm/u);
  assert.match(result.draft.destination, /Phường Lạch Tray/u);
  assert.ok(repairInput.validationFeedback[0].code === 'INVALID_WEIGHT');
  assert.ok(!('pickup' in repairInput.currentDraft));
  assert.ok(!('destination' in repairInput.currentDraft));
  assert.equal(repairInput.currentDraft.items.length, 1);
  assert.equal(result.aiTrace?.steps.filter((step) => step.node === 'info_repair').length, 1);
  assert.equal(result.aiTrace?.steps.filter((step) => step.node === 'info_extraction' || step.node === 'info_repair').length, 2);
});

test('valid draft, multiple goods, grams and dimensions pass without a repair call', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('valid-items');
  let extractionCalls = 0;
  const fields = {
    pickup: '293 phố Vọng, Hà Nội',
    destination: '123 đường Lạch Tray, Hải Phòng',
    deliveryTime: 'Chiều mai khoảng 14h',
    items: [
      { name: 'Hồ sơ', weight: 500, weightUnit: 'g' },
      { name: 'Thùng sách', weight: 2, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: 15 } },
    ],
  };
  const call: ModelCall = async (_system, input) => {
    if (typeof (input as any).address === 'string') {
      const raw = (input as any).address;
      return { value: { address: raw.includes('phố Vọng') ? '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội' : '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng' }, detail: {} };
    }
    if ((input as any).message) return { value: analysis('PROVIDE_INFO'), detail: {} };
    if ((input as any).mode === 'EXTRACT') { extractionCalls++; return { value: extraction(fields), detail: {} }; }
    throw new Error('CLARIFICATION_OR_REPAIR_SHOULD_NOT_RUN');
  };
  const result = await processExpressBasic(current, 'Gửi hồ sơ và thùng sách', call);
  assert.equal(result.validation?.status, 'VALID');
  assert.equal(result.draft.items.length, 2);
  assert.equal(result.draft.items[0].weight, 500);
  assert.equal(result.draft.items[0].weightUnit, 'g');
  assert.equal(result.draft.items[1].dimensions?.height, 15);
  assert.equal(extractionCalls, 1);
  assert.match(result.reply, /chưa có dữ liệu giá phù hợp/u);
});

test('Rule Base validates Gemini output without comparing it to customer wording', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('semantic-trust');
  const fields = { pickup: '293 phố Vọng, Hà Nội', destination: '123 đường Lạch Tray, Hải Phòng', deliveryTime: 'Chiều mai khoảng 14h', items: [{ name: 'Sách', weight: 500, weightUnit: 'kg' }] };
  const result = await processExpressBasic(current, 'Sách nặng 5kg', stagedCall(analysis('PROVIDE_INFO'), extraction(fields)));
  assert.equal(result.validation?.status, 'VALID');
  assert.equal(result.draft.items[0].weight, 500);
  assert.equal(result.draft.items[0].weightUnit, 'kg');
  assert.ok(!result.aiTrace?.steps.some((step) => step.node === 'info_validation' && step.reason?.includes('CUSTOMER_TEXT_COMPARISON')));
});

test('failed REPAIR does not erase accepted fields and clarification names the remaining invalid value', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('repair-fail');
  const call = stagedCall(analysis('PROVIDE_INFO'), extraction({ destination: '123 đường Lạch Tray, Hải Phòng', deliveryTime: 'Chiều mai khoảng 14h', items: [{ name: 'Sách', weight: -2, weightUnit: 'kg' }] }), (input) => extraction({ items: [{ operationId: input.originalOperations[0].operationId, operation: 'ADD', id: input.validationFeedback[0].relatedContext.itemId, weight: -2, weightUnit: 'kg' }] }), 'Vui lòng kiểm tra lại cân nặng mặt hàng ạ.');
  const result = await processExpressBasic(current, 'Giao Hải Phòng, sách chiều mai', call);
  assert.match(result.draft.destination, /Phường Lạch Tray/u);
  assert.equal(result.draft.items[0].weight, null);
  assert.equal(result.draft.pickup, '');
  assert.match(result.reply, /^Vui lòng kiểm tra lại cân nặng mặt hàng ạ\.\n\nAnh\/chị cũng có thể cung cấp thông tin qua biểu mẫu sau:\nhttps?:\/\/.+\/form\/express\?t=[a-f0-9]{64}$/u);
  assert.ok(result.formPath?.startsWith(`${EXPRESS_FORM_PATH}?t=`));
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'info_repair_validation' && step.reason === 'REPAIR_FIELDS_STILL_FAIL'));
});

test('missing fields do not trigger repair; only extraction and clarification run', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('missing-no-repair');
  const seen: string[] = [];
  const call: ModelCall = async (_system, input, _schema, level) => {
    assert.equal(level, ThinkingLevel.MINIMAL);
    if (typeof (input as any).address === 'string') { seen.push('address_normalization'); return { value: { address: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội' }, detail: {} }; }
    if ((input as any).message) { seen.push('intent'); return { value: analysis('PROVIDE_INFO'), detail: {} }; }
    if ((input as any).mode) { seen.push((input as any).mode); return { value: extraction({ pickup: '293 phố Vọng, Hà Nội' }), detail: {} }; }
    seen.push('clarification'); return { value: { reply: 'Xin địa chỉ giao hàng ạ.' }, detail: {} };
  };
  const result = await processExpressBasic(current, 'Lấy ở 293 phố Vọng', call);
  assert.deepEqual(seen, ['intent', 'EXTRACT', 'address_normalization', 'clarification']);
  assert.match(result.draft.pickup, /Phường Đồng Tâm/u);
  assert.ok(!result.aiTrace?.steps.some((step) => step.node === 'info_repair'));
});

test('information clarification receives the same last seven history messages as extraction', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('clarification-history-window');
  const customerMessage = 'Tôi muốn gửi hàng';
  const priorHistory = Array.from({ length: 10 }, (_, index) => ({
    role: (index % 2 === 0 ? 'user' : 'model') as 'user' | 'model',
    content: `history-${index}`,
  }));
  // Some callers may have already appended the current user turn. recentHistory
  // must remove that duplicate before handing context to either Gemini step.
  priorHistory.push({ role: 'user', content: customerMessage });
  current.history = structuredClone(priorHistory);
  let extractionHistory: unknown;
  let clarificationHistory: unknown;
  let callCount = 0;
  const call: ModelCall = async (_system, input) => {
    callCount += 1;
    if ((input as any).message !== undefined) return { value: analysis('PROVIDE_INFO'), detail: {} };
    if ((input as any).mode === 'EXTRACT') {
      extractionHistory = (input as any).history;
      return { value: extraction({}), detail: {} };
    }
    if ((input as any).requiredClarifications) {
      clarificationHistory = (input as any).history;
      return { value: { reply: 'Anh/chị cho em xin địa chỉ lấy hàng ạ.' }, detail: {} };
    }
    throw new Error('Unexpected Gemini call');
  };

  const result = await processExpressBasic(current, customerMessage, call);
  const expected = recentHistory(priorHistory, customerMessage);
  assert.equal(expected.length, 7);
  assert.deepEqual(extractionHistory, expected);
  assert.deepEqual(clarificationHistory, expected);
  assert.equal(callCount, 3);
  assert.equal(result.aiTrace?.replySource, 'RULE_BASE');
  const clarificationTrace = result.aiTrace?.steps.find((step) => step.node === 'info_clarification');
  assert.deepEqual((clarificationTrace?.detail as any)?.input?.history, expected);
  assert.equal((clarificationTrace?.detail as any)?.historyCount, 7);
  assert.equal((clarificationTrace?.detail as any)?.systemPrompt, INFORMATION_CLARIFICATION_SYSTEM);
  assert.equal((clarificationTrace?.detail as any)?.output?.reply, 'Anh/chị cho em xin địa chỉ lấy hàng ạ.');
  assert.match(result.reply, /cung cấp thông tin qua biểu mẫu/u);
  assert.equal(JSON.stringify(clarificationTrace?.detail).includes(customerMessage), true);
  clearExpressBasicSessionsForTests();
});

test('address normalization timeout is traced separately and never triggers REPAIR', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('address-timeout');
  let repairCalls = 0;
  const call: ModelCall = async (_system, input) => {
    if ((input as any).message !== undefined) return { value: analysis('PROVIDE_INFO'), detail: {} };
    if ((input as any).mode === 'EXTRACT') return { value: extraction({ pickup: '293 phố Vọng, Hà Nội' }), detail: {} };
    if ((input as any).mode === 'REPAIR') { repairCalls++; return { value: extraction({ pickup: '293 phố Vọng, Hà Nội' }), detail: {} }; }
    if (typeof (input as any).address === 'string') throw new ChainError('GEMINI_TIMEOUT', { timeoutMs: 30_000 });
    return { value: { reply: 'Vui lòng bổ sung địa chỉ cụ thể ạ.' }, detail: {} };
  };
  const result = await processExpressBasic(current, '293 phố Vọng, Hà Nội', call);
  assert.equal(repairCalls, 0);
  assert.equal(result.draft.pickup, '');
  assert.equal(result.draft.addressResolution?.pickup?.status, 'ERROR');
  assert.equal(result.draft.addressResolution?.pickup?.reason, 'GEMINI_TIMEOUT');
  assert.equal(result.aiTrace?.steps.filter((step) => step.node === 'info_extraction' || step.node === 'info_repair').length, 1);
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'address_normalization' && step.reason === 'GEMINI_TIMEOUT'));
});

test('REPAIR output outside failed fields is ignored and accepted draft remains stable', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('repair-filter');
  current.draft.pickup = '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội';
  const call = stagedCall(analysis('PROVIDE_INFO'), extraction({ items: [{ name: 'Sách', weight: -2, weightUnit: 'kg' }], notes: 'Khách muốn sửa địa chỉ lấy' }), () => extraction({ pickup: '294 phố Vọng, Hà Nội', destination: '123 Lạch Tray, Hải Phòng', notes: 'thay note' }));
  const result = await processExpressBasic(current, 'Sửa thông tin sách, ghi chú đổi địa chỉ lấy', call);
  assert.equal(result.draft.pickup, current.draft.pickup);
  assert.equal(result.draft.destination, '');
  assert.equal(result.draft.notes, 'Khách muốn sửa địa chỉ lấy');
});

test('EXTRACT runtime failure preserves draft and does not misclassify intent as UNKNOWN', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('extract-error');
  current.draft.pickup = '293 phố Vọng, Hà Nội';
  current.pendingUpdateIssues = [{ field: 'items[cargo-1].weight', code: 'INVALID_WEIGHT', message: 'Cân nặng không hợp lệ.' }];
  let count = 0;
  const call: ModelCall = async (_system, input) => {
    count++;
    if ((input as any).message) return { value: analysis('PROVIDE_INFO'), detail: {} };
    throw new ChainError('GEMINI_TIMEOUT', { requestConfig: { thinkingLevel: 'MINIMAL' } });
  };
  const result = await processExpressBasic(current, 'thông tin mới', call);
  assert.equal(count, 2);
  assert.equal(result.intent, 'PROVIDE_INFO');
  assert.equal(result.draft.pickup, '293 phố Vọng, Hà Nội');
  assert.equal(result.reply, EXPRESS_REPLIES.fallback);
  assert.equal(result.formPath, null);
  assert.equal(result.formSent, false);
  assert.equal(result.validation?.status, 'NEED_CLARIFICATION');
  assert.ok(current.lastValidation?.rejected.some((issue) => issue.code === 'INVALID_WEIGHT'));
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'info_extraction' && step.reason === 'GEMINI_TIMEOUT'));
});

test('validates and merges accepted address, item, and delivery fields without pricing', () => {
  const current = session('draft-test');
  current.draft = createEmptyDraft();
  const merged = updateDraft(current, {
    pickup: '293 phố Vọng, Hà Nội',
    destination: '123 Lạch Tray, Hải Phòng',
    deliveryTime: 'Chiều mai khoảng 14h',
    items: [{ operationId: 'add-book', operation: 'ADD', id: null, name: 'Sách', weight: 2.5, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: 15 } }],
  }, 'CHAT');
  assert.equal(merged.draft.pickup, '293 phố Vọng, Hà Nội');
  assert.equal(merged.draft.items[0].weight, 2.5);
  assert.deepEqual(merged.draft.items[0].dimensions, { length: 30, width: 20, height: 15 });
  assert.equal(merged.hasAcceptedFields, true);
  assert.ok(merged.validation.accepted['items[0].weightKg']);
});

test('accepts multiple clearly separated items from an initially empty draft', () => {
  const current = session('items-test');
  current.draft = createEmptyDraft();
  const merged = updateDraft(current, { items: [
    { operationId: 'add-book', operation: 'ADD', id: null, name: 'Sách', weight: 2, weightUnit: 'kg' },
    { operationId: 'add-shirt', operation: 'ADD', id: null, name: 'Áo', weight: 500, weightUnit: 'g' },
  ] }, 'CHAT');
  assert.equal(merged.draft.items.length, 2);
  assert.equal(merged.draft.items[1].weightUnit, 'g');
});

test('ambiguous unmatched item does not overwrite or append to an existing draft', () => {
  const draft = createEmptyDraft();
  draft.items = [{ id: 'book', name: 'Sách', quantity: 1, weight: 2, weightUnit: 'kg', dimensions: null }];
  const current = session('ambiguous-test'); current.draft = draft;
  const merged = updateDraft(current, { items: [{ operationId: 'update-docs', operation: 'UPDATE', id: null, name: 'Tài liệu', weight: 1, weightUnit: 'kg' }] }, 'CHAT');
  assert.equal(merged.draft.items.length, 1);
  assert.equal(merged.draft.items[0].name, 'Sách');
  assert.ok(merged.validation.rejected.some((issue) => issue.code === 'ITEM_TARGET_UNCLEAR'));
});

test('incomplete dimensions are logged and previous valid values are preserved', () => {
  const draft = createEmptyDraft();
  draft.items = [{ id: 'book', name: 'Sách', quantity: 1, weight: 3, weightUnit: 'kg', dimensions: null }];
  const current = session('dimensions-test'); current.draft = draft;
  const merged = updateDraft(current, { items: [{ name: 'Sách', dimensions: { length: 30, width: 20 } }] }, 'FORM');
  assert.equal(merged.draft.items[0].weight, 3);
  assert.equal(merged.draft.items[0].dimensions, null);
  assert.ok(merged.validation.rejected.some((issue) => issue.code === 'DIMENSIONS_INCOMPLETE'));
});

test('information output requires every top-level and item field while permitting nulls', () => {
  const valid = extraction({
    items: [{ name: 'Hồ sơ', weight: null, weightUnit: null, dimensions: { length: 25, width: null, height: 2 } }],
  });
  const normalizedValid = validateInformationResult(valid);
  const normalizedItems = normalizedValid.fields.items as Array<Record<string, unknown>> | null;
  const originalItems = valid.fields.items as Array<Record<string, unknown>> | null;
  assert.deepEqual(normalizedItems?.map(({ id: _id, ...item }) => item), originalItems?.map(({ id: _id, ...item }) => item));
  assert.match(String(normalizedItems?.[0]?.id || ''), /^[a-f0-9-]{36}$/u);
  assert.throws(() => validateInformationResult({ ...valid, fields: { pickup: null, destination: null, items: null, deliveryTime: null } }), /FIELDS_CONTRACT_MISMATCH/u);
  assert.throws(() => validateInformationResult({ status: 'DONE', fields: { pickup: null, destination: null, items: [{ operationId: 'op-1', operation: 'ADD', id: null, name: 'Hồ sơ', weight: null, weightUnit: null }], deliveryTime: null, notes: null }, unresolvedFields: [] }), /ITEM_CONTRACT_MISMATCH/u);
  assert.throws(() => validateInformationResult(extraction({ items: [{ name: 'Hồ sơ', weight: null, weightUnit: null, dimensions: { length: 2, width: 3, depth: 4 } }] })), /INVALID_ITEM_DIMENSIONS/u);
  const normalized = validateInformationResult(extraction({ pickup: '', items: [{ name: 'Hồ sơ', weight: null, weightUnit: null, dimensions: { length: null, width: null, height: null } }] }));
  assert.equal(normalized.fields.pickup, null);
  assert.equal(normalized.fields.items?.[0].dimensions, null);
  const fieldsSchema = (INFORMATION_EXTRACTION_SCHEMA as any).properties.fields;
  const itemSchema = fieldsSchema.properties.items.items;
  assert.deepEqual(fieldsSchema.required, ['pickup', 'destination', 'items', 'deliveryTime', 'notes']);
  assert.equal(fieldsSchema.properties.items.nullable, true);
  assert.deepEqual(itemSchema.required, ['operationId', 'operation', 'id', 'name', 'quantity', 'weight', 'weightUnit', 'dimensions']);
  assert.equal(fieldsSchema.properties.pickup.nullable, true);
  assert.equal(itemSchema.properties.dimensions.nullable, true);
  assert.deepEqual((INFORMATION_EXTRACTION_SCHEMA as any).required, ['status', 'fields', 'unresolvedFields']);
  assert.equal((INFORMATION_EXTRACTION_SCHEMA as any).properties.operation, undefined);
  assert.deepEqual(itemSchema.properties.operation.enum, ['ADD', 'UPDATE', 'REMOVE']);
  assert.throws(() => validateInformationResult({ ...valid, operation: 'UPDATE' }), /UNEXPECTED_RESULT_PROPERTY/u);
});

test('explicit ADD creates a new item ID without matching the existing item name', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('add-item-operation');
  current.draft = {
    pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
    destination: '123 Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
    items: [{ id: 'fruit-5kg', name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null }],
    deliveryTime: 'Chiều mai khoảng 14h',
    notes: '',
  };
  const resultPayload = extraction({ items: [{ operationId: 'add-clothes', operation: 'ADD', id: null, name: 'Quần áo', weight: 10, weightUnit: 'kg', dimensions: null }] });
  const result = await processInformationExtraction(current, 'Mình muốn thêm 10 cân quần áo', [], async (_system, input, schema) => {
    assert.equal((input as any).mode, 'EXTRACT');
    assert.deepEqual((schema as any).required, ['status', 'fields', 'unresolvedFields']);
    return { value: resultPayload, detail: { rawOutput: JSON.stringify(resultPayload) } };
  });
  assert.equal(result.status, 'DONE');
  assert.equal(result.complete, true);
  assert.equal(result.draft.items.length, 2);
  assert.deepEqual(result.draft.items.map(({ name, weight, weightUnit }) => ({ name, weight, weightUnit })), [
    { name: 'Hoa quả', weight: 5, weightUnit: 'kg' },
    { name: 'Quần áo', weight: 10, weightUnit: 'kg' },
  ]);
  assert.notEqual(result.draft.items[1].id, 'fruit-5kg');
  assert.equal(result.draft.items.reduce((sum, item) => sum + (item.weight || 0), 0), 15);
  assert.equal(current.draftVersion, 1);
  const trace = result.traceSteps.find((step) => step.node === 'info_extraction');
  assert.equal((trace?.detail as any).parsedOutput.fields.items[0].operation, 'ADD');
  assert.match((trace?.detail as any).systemPrompt, /ADD: Chỉ khi khách nói rõ muốn thêm mặt hàng mới\. Không khớp tên/iu);
  assert.equal((trace?.detail as any).jsonSchema, JSON.stringify(INFORMATION_EXTRACTION_SCHEMA));
});

test('UPDATE modifies one matched item while REMOVE deletes only its identified target', () => {
  const current = session('update-remove-operation');
  current.draft = createEmptyDraft();
  current.draft.items = [
    { id: 'fruit-5kg', name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null },
    { id: 'clothes-10kg', name: 'Quần áo', quantity: 1, weight: 10, weightUnit: 'kg', dimensions: null },
  ];
  const updated = updateDraft(current, { items: [{ operationId: 'update-fruit', operation: 'UPDATE', id: 'fruit-5kg', name: 'Hoa quả', weight: 6, weightUnit: 'kg' }] }, 'CHAT');
  assert.equal(updated.draft.items.length, 2);
  assert.equal(updated.draft.items[0].weight, 6);
  assert.equal(updated.draft.items[1].weight, 10);
  const removed = updateDraft(current, { items: [{ operationId: 'remove-clothes', operation: 'REMOVE', id: 'clothes-10kg', name: 'Quần áo' }] }, 'CHAT');
  assert.equal(removed.draft.items.length, 1);
  assert.equal(removed.draft.items[0].id, 'fruit-5kg');
  assert.equal(removed.draft.items[0].weight, 6);
  assert.ok(removed.acceptedFields.some((field) => field.endsWith('.removed')));
});

test('REPAIR cannot guess an UPDATE target or rename another item to bypass ITEM_TARGET_UNCLEAR', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('repair-does-not-rename');
  current.draft = {
    pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
    destination: '123 Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
    items: [{ id: 'fruit-5kg', name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null }],
    deliveryTime: 'Chiều mai khoảng 14h', notes: '',
  };
  let repairs = 0;
  const extractionResult = extraction({ items: [{ operationId: 'update-clothes', operation: 'UPDATE', id: null, name: 'Quần áo', weight: 10, weightUnit: 'kg', dimensions: null }] });
  const repairResult = extraction({ items: [{ operationId: 'update-clothes', operation: 'UPDATE', id: 'fruit-5kg', name: 'Quần áo', weight: 10, weightUnit: 'kg', dimensions: null }] });
  const result = await processInformationExtraction(current, 'Mình muốn thêm 10 cân quần áo', [], async (_system, input) => {
    if ((input as any).mode === 'REPAIR') { repairs++; return { value: repairResult, detail: {} }; }
    return { value: extractionResult, detail: {} };
  });
  assert.equal(repairs, 1);
  assert.equal(current.draft.items.length, 1);
  assert.deepEqual(current.draft.items[0], { id: 'fruit-5kg', name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null });
  assert.ok(result.validation.rejected.some((issue) => issue.code === 'ITEM_TARGET_UNCLEAR'));
  const repairTrace = result.traceSteps.find((step) => step.node === 'info_repair_validation');
  assert.equal((repairTrace?.detail as any).appliedRepairFields?.some((field: string) => field.endsWith('.name')), false);
});

test('null extraction fields do not overwrite accepted draft and trace stores prompt, schema, raw and parsed outputs', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('null-preserves-draft');
  current.draft = {
    pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
    destination: '123 Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
    items: [{ id: 'stable-item', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }],
    deliveryTime: 'Chiều mai khoảng 14h', notes: 'Gọi trước khi giao',
  };
  const response = extraction({});
  const rawOutput = JSON.stringify(response);
  let calls = 0;
  const result = await processInformationExtraction(current, 'Chào bạn', [], async (_system, _input, _schema, level) => {
    calls++;
    assert.equal(level, ThinkingLevel.MINIMAL);
    return { value: response, detail: { model: 'mock-gemini', rawOutput, metadata: { thoughtsTokenCount: 2, promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 27 } } };
  });
  assert.equal(calls, 1);
  assert.equal(result.attempts.repair, 0);
  assert.equal(result.validation.status, 'VALID');
  assert.equal(result.draft.pickup, current.draft.pickup);
  assert.equal(result.draft.destination, current.draft.destination);
  assert.equal(result.draft.items[0].weight, 1);
  assert.equal(result.draft.deliveryTime, current.draft.deliveryTime);
  assert.equal(result.draft.notes, 'Gọi trước khi giao');
  const trace = result.traceSteps.find((step) => step.node === 'info_extraction');
  assert.ok(trace);
  assert.equal((trace.detail as any).systemPrompt, INFORMATION_EXTRACTION_SYSTEM);
  assert.equal((trace.detail as any).jsonSchema, JSON.stringify(INFORMATION_EXTRACTION_SCHEMA));
  assert.equal((trace.detail as any).rawOutput, rawOutput);
  assert.deepEqual((trace.detail as any).parsedOutput, response);
  assert.deepEqual((trace.detail as any).fieldsNull, ['pickup', 'destination', 'items', 'deliveryTime', 'notes']);
  assert.deepEqual((trace.detail as any).fieldsWithValue, []);
  assert.equal((trace.detail as any).thinkingLevel, ThinkingLevel.MINIMAL);
  assert.equal((trace.detail as any).totalTokenCount, 27);
  assert.equal(typeof (trace.detail as any).elapsedMs, 'number');
});

test('partial dimensions merge by item across chat turns and missing axes do not trigger REPAIR', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('dimensions-incremental');
  const first = extraction({ items: [{ name: 'Thùng hồ sơ', weight: null, weightUnit: null, dimensions: { length: 30, width: 20, height: null } }] });
  const firstResult = await processInformationExtraction(current, 'Thùng hồ sơ dài 30 rộng 20 cm', [], async (_system, input) => {
    if ((input as any).mode === 'EXTRACT') return { value: first, detail: {} };
    return { value: { reply: 'Vui lòng cho biết chiều cao.' }, detail: {} };
  });
  assert.equal(firstResult.attempts.repair, 0);
  assert.deepEqual(current.draft.items[0].dimensions, { length: 30, width: 20, height: null });
  assert.ok(firstResult.validation.rejected.some((issue) => issue.code === 'DIMENSIONS_INCOMPLETE'));

  const second = extraction({ items: [{ id: current.draft.items[0].id, name: null, weight: null, weightUnit: null, dimensions: { length: null, width: null, height: 15 } }] });
  const secondResult = await processInformationExtraction(current, 'Cao 15 cm', [], async (_system, input) => {
    if ((input as any).mode === 'EXTRACT') return { value: second, detail: {} };
    return { value: { reply: 'Vui lòng bổ sung địa chỉ và thời gian.' }, detail: {} };
  });
  assert.equal(secondResult.attempts.repair, 0);
  assert.deepEqual(current.draft.items[0].dimensions, { length: 30, width: 20, height: 15 });
  assert.ok(!secondResult.validation.rejected.some((issue) => issue.code === 'DIMENSIONS_INCOMPLETE'));
});

test('weight without a unit remains incomplete instead of defaulting to kg or invoking REPAIR', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('weight-unit-missing');
  const response = extraction({ items: [{ name: 'Sách', weight: 2, weightUnit: null, dimensions: null }] });
  const result = await processInformationExtraction(current, 'Sách nặng 2', [], async (_system, input) => {
    if ((input as any).mode === 'EXTRACT') return { value: response, detail: {} };
    return { value: { reply: 'Vui lòng cho biết đơn vị cân nặng.' }, detail: {} };
  });
  assert.equal(result.attempts.repair, 0);
  assert.equal(current.draft.items[0].name, 'Sách');
  assert.equal(current.draft.items[0].weight, null);
  assert.ok(result.validation.rejected.some((issue) => issue.code === 'CARGO_DETAILS_REQUIRED'));
});

test('inquiry/support use Gemini reply; STOP closes; greeting does not reopen the order', async () => {
  clearExpressBasicSessionsForTests();
  const current = session();
  const inquiry = await processExpressBasic(current, 'Có chính sách gì?', modelCall(analysis('INQUIRY', 'Knowledge chưa có nội dung này.')));
  assert.equal(inquiry.reply, 'Knowledge chưa có nội dung này.');
  const support = await processExpressBasic(current, 'Cần nhân viên hỗ trợ', modelCall(analysis('SUPPORT', 'Em chưa có thông tin trạng thái đơn.')));
  assert.equal(support.reply, 'Em chưa có thông tin trạng thái đơn.');
  const stopped = await processExpressBasic(current, 'Tôi hủy yêu cầu', modelCall(analysis('STOP', 'Cảm ơn anh/chị.')));
  assert.equal(stopped.closed, true);
  let calls = 0;
  const greeting = await processExpressBasic(current, 'Chào bạn', async () => { calls++; return { value: analysis('GREETING'), detail: {} }; });
  assert.equal(greeting.intent, 'GREETING');
  assert.equal(greeting.closed, true);
  assert.equal(greeting.newOrder, undefined);
  assert.equal(calls, 1);
});

test('STOP followed by an explicit transport request opens a fresh order session once', async () => {
  clearExpressBasicSessionsForTests();
  const closed = getOrCreateSession('stop-then-new-request');
  closed.draft.pickup = 'Old pickup';
  closed.draftVersion = 4;
  const oldToken = ensureFormToken(closed);
  const stopped = await processExpressBasic(closed, 'Tôi không gửi nữa', modelCall(analysis('STOP', 'Cảm ơn anh/chị.')));
  assert.equal(stopped.closed, true);
  assert.equal(getSessionByFormToken(oldToken), undefined);

  const working = structuredClone(closed);
  const nextOrder = await processExpressBasic(working, 'Tôi muốn gửi một đơn khác', modelCall(analysis('SERVICE_REQUEST')));
  assert.equal(nextOrder.newOrder, true);
  assert.equal(nextOrder.closed, false);
  assert.equal(working.draft.pickup, '');
  const replacement = replaceClosedSessionWithNewOrder(closed, working);
  assert.notEqual(replacement.sessionId, closed.sessionId);
  assert.equal(isCurrentSession(closed), false);
  assert.equal(isCurrentSession(replacement), true);
  assert.equal(getExperimentSession('stop-then-new-request'), replacement);
  assert.equal(replacement.status, 'ACTIVE');
  assert.equal(replacement.draftVersion, 0);
  clearExpressBasicSessionsForTests();
});

test('Gemini timeout is traced as GEMINI_TIMEOUT without misclassifying intent as UNKNOWN', async () => {
  clearExpressBasicSessionsForTests();
  const result = await processExpressBasic(session(), 'Tôi cần gửi', async () => {
    throw new ChainError('GEMINI_TIMEOUT', { requestConfig: { model: 'test-model', thinkingLevel: 'MINIMAL', timeoutMs: 30_000 } });
  });
  const node = result.aiTrace?.steps.find((step) => step.node === 'gemini_intent');
  assert.equal(result.reply, EXPRESS_REPLIES.fallback);
  assert.equal(result.intent, null);
  assert.equal(result.aiTrace?.source, 'error');
  assert.equal(result.aiTrace?.reason, 'GEMINI_TIMEOUT');
  assert.equal(result.aiTrace?.intent, undefined);
  assert.equal(result.aiTrace?.replySource, 'RULE_FALLBACK');
  assert.equal(node?.status, 'error');
  assert.equal(node?.reason, 'GEMINI_TIMEOUT');
  assert.deepEqual((node?.detail?.requestConfig as Record<string, unknown>), { model: 'gemini-3.1-flash-lite', thinkingLevel: 'MINIMAL', timeoutMs: 30_000, temperature: 0.1, responseMimeType: 'application/json' });
});

test('sessions are separate by experimentId and a new id resets form/draft', () => {
  clearExpressBasicSessionsForTests();
  const a = session('a');
  const b = session('b');
  a.formSent = true;
  a.draft.pickup = '293 phố Vọng, Hà Nội';
  assert.equal(b.formSent, false);
  assert.equal(b.draft.pickup, '');
  const reset = session('new-id');
  assert.equal(reset.formSent, false);
  assert.equal(reset.status, 'ACTIVE');
});
