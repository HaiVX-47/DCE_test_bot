import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveExpressBasicAddress } from '../src/chatbot/express-basic/info/address';
import { createEmptyDraft, updateDraft, validateExpressDraft } from '../src/chatbot/express-basic/draft';
import { ThinkingLevel, type ModelCall } from '../src/chatbot/services/gemini-client';
import { ChainError } from '../src/chatbot/chains/trace';
import { extractGoogleMapsMetadata, parseGoogleMapsLocation } from '../src/shared/data/vnAdministrative';
import type { ExpressFormInput } from '../src/modules/forms/express/types';

const fullDraft = (): ExpressFormInput => ({
  pickup: '', destination: '', items: [{ id: 'item-1', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }], deliveryTime: 'Chiều mai', notes: '',
});

function normalizingCall(address: string, levels: unknown[] = []): ModelCall {
  return async (_system, _input, _schema, level) => {
    levels.push(level);
    return { value: { address }, detail: { metadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 } } };
  };
}

test('text address uses legacy normalization, Rule Base, MINIMAL and preserves raw reference', async () => {
  const draft = fullDraft();
  const levels: unknown[] = [];
  const result = await resolveExpressBasicAddress(draft, 'pickup', '293 phố Vọng, Hà Nội', 'CHAT', normalizingCall('293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội', levels));
  assert.equal(result.state.status, 'RESOLVED');
  assert.equal(result.state.rawAddress, '293 phố Vọng, Hà Nội');
  assert.match(result.valueToSave || '', /Phường Đồng Tâm/u);
  assert.deepEqual(levels, [ThinkingLevel.MINIMAL]);
  assert.equal(result.geminiCalls, 1);
  assert.equal(result.tokenUsage.totalTokenCount, 14);
  assert.ok(result.traceSteps.some((step) => step.node === 'address_validation' && step.reason === 'ADDRESS_ACCEPTED_BY_RULE_BASE'));
});

test('explicit full address skips Gemini and the same unchanged address is not resolved twice', async () => {
  const draft = fullDraft();
  const address = '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội';
  const noCall: ModelCall = async () => { throw new Error('unexpected Gemini call'); };
  const first = await resolveExpressBasicAddress(draft, 'pickup', address, 'FORM', noCall);
  assert.equal(first.state.status, 'RESOLVED');
  const saved = updateDraft({
    sessionId: 'test', owner: { channel: 'WEB_TEST', experimentId: 'test' }, experimentId: 'test', formSent: false, formToken: null, draftVersion: 0, status: 'ACTIVE', draft,
    history: [], quoteHistory: [], pendingUpdateIssues: [], quoteDelivery: {}, createdAt: 0, updatedAt: 0,
  }, { pickup: first.valueToSave }, 'FORM', { pickup: first.state });
  const second = await resolveExpressBasicAddress(saved.draft, 'pickup', address, 'CHAT', noCall);
  assert.equal(second.geminiCalls, 0);
  assert.ok(second.traceSteps.some((step) => step.reason === 'ADDRESS_UNCHANGED_SKIP_RESOLUTION'));
});

test('supported Google Maps place URL is parsed locally and normalized before acceptance', async () => {
  const draft = fullDraft();
  const url = 'https://www.google.com/maps/place/293+ph%E1%BB%91+V%E1%BB%8Dng,+Ph%C6%B0%E1%BB%9Dng+%C4%90%E1%BB%93ng+T%C3%A2m,+Qu%E1%BA%ADn+Hai+B%C3%A0+Tr%C6%B0ng,+H%C3%A0+N%E1%BB%99i';
  const result = await resolveExpressBasicAddress(draft, 'destination', url, 'FORM', async () => { throw new Error('address already includes ward'); });
  assert.equal(result.state.status, 'RESOLVED');
  assert.equal(result.state.rawAddress, url);
  assert.match(result.valueToSave || '', /Phường Đồng Tâm/u);
  assert.ok(result.traceSteps.some((step) => step.node === 'google_maps_parsing' && step.status === 'ok'));
});

test('allowlisted shortened Maps URL follows a bounded redirect to a parseable location', async () => {
  const originalFetch = globalThis.fetch;
  const expanded = 'https://www.google.com/maps/place/293+ph%E1%BB%91+V%E1%BB%8Dng,+Ph%C6%B0%E1%BB%9Dng+%C4%90%E1%BB%93ng+T%C3%A2m,+Qu%E1%BA%ADn+Hai+B%C3%A0+Tr%C6%B0ng,+H%C3%A0+N%E1%BB%99i';
  let requested = '';
  globalThis.fetch = (async (input) => {
    requested = String(input);
    return new Response(null, { status: 302, headers: { location: expanded } });
  }) as typeof fetch;
  try {
    const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', 'https://maps.app.goo.gl/short-token', 'FORM', async () => { throw new Error('parsed map address should not need Gemini'); });
    assert.equal(result.state.status, 'RESOLVED');
    assert.equal(requested, 'https://maps.app.goo.gl/short-token');
    assert.match(result.valueToSave || '', /Phường Đồng Tâm/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('unsupported Maps link remains a reference and never reaches Gemini or Rule Base as accepted', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 200 })) as typeof fetch;
  let called = false;
  try {
    const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', 'https://maps.app.goo.gl/not-a-supported-location', 'CHAT', async () => { called = true; throw new Error('must not call'); });
    assert.equal(called, false);
    assert.equal(result.state.status, 'UNRESOLVED');
    assert.equal(result.valueToSave, null);
    assert.equal(result.state.rawAddress, 'https://maps.app.goo.gl/not-a-supported-location');
  } finally { globalThis.fetch = originalFetch; }
});

test('Maps parser preserves Bach Mai Hospital place name ahead of viewport/area coordinates', async () => {
  const url = 'https://www.google.com/maps/place/Bach+Mai+Hospital/@21.0035,105.8424,17z/data=!3m1!4b1!4m6!3m5!1s0x3135ac0000000000:0x1234567890abcdef!8m2!3d21.0035!4d105.8424';
  const metadata = extractGoogleMapsMetadata(url);
  assert.equal(metadata.placeName, 'Bach Mai Hospital');
  assert.equal(metadata.coordinateSource, 'PLACE');
  assert.deepEqual(parseGoogleMapsLocation(url), { address: 'Bach Mai Hospital', hasWardCommune: false });

  const areaUrl = 'https://www.google.com/maps/place/Keangnam+Landmark+72/@21.018,105.784,17z/data=!3m1!4b1!4m6!3m5!1s0x1!8m2!3d21.017!4d105.784';
  const areaMetadata = extractGoogleMapsMetadata(areaUrl);
  assert.equal(areaMetadata.placeName, 'Keangnam Landmark 72');
  assert.equal(areaMetadata.coordinateSource, 'PLACE');
  assert.match(areaMetadata.areaHint || '', /Keangnam Landmark 72/u);
  assert.equal(parseGoogleMapsLocation(areaUrl)?.address, 'Keangnam Landmark 72');
  assert.equal(extractGoogleMapsMetadata('https://www.google.com/maps?q=Bach+Mai+Hospital').placeName, 'Bach Mai Hospital');
  assert.equal(extractGoogleMapsMetadata('https://www.google.com/maps?q=21.017,105.784').coordinateSource, 'QUERY');
});

test('named Maps place triggers one constrained Gemini normalization with maps metadata', async () => {
  const url = 'https://www.google.com/maps/place/Bach+Mai+Hospital/@21.0035,105.8424,17z/data=!3m1!4b1!4m6!3m5!1s0x3135ac0000000000:0x1234567890abcdef!8m2!3d21.0035!4d105.8424';
  let calls = 0;
  let receivedInput: any;
  let receivedSystem = '';
  const result = await resolveExpressBasicAddress(fullDraft(), 'destination', url, 'CHAT', async (system, input, _schema, level) => {
    calls++;
    receivedSystem = system;
    receivedInput = input;
    assert.equal(level, ThinkingLevel.MINIMAL);
    return { value: { address: 'Bệnh viện Bạch Mai, Phường Phương Mai, Quận Đống Đa, Hà Nội' }, detail: { metadata: { promptTokenCount: 20, candidatesTokenCount: 8, totalTokenCount: 28 } } };
  });
  assert.equal(calls, 1);
  assert.equal(receivedInput.address, 'Bach Mai Hospital');
  assert.equal(receivedInput.mapsContext.placeName, 'Bach Mai Hospital');
  assert.equal(receivedInput.mapsContext.coordinateSource, 'PLACE');
  assert.match(receivedSystem, /areaHint chỉ là tham khảo/u);
  assert.equal(result.state.status, 'RESOLVED');
  assert.equal(result.state.rawAddress, url);
  assert.match(result.valueToSave || '', /Bệnh viện Bạch Mai.*Phường Phương Mai/u);
  assert.equal(result.geminiCalls, 1);
  assert.ok(result.traceSteps.some((step) => step.node === 'address_enrichment' && step.reason === 'DCE_GEMINI_FORCED_MAPS_ENRICHMENT'));
});

test('a Maps result based only on viewport coordinates is not accepted as an exact delivery address', async () => {
  let called = false;
  const result = await resolveExpressBasicAddress(fullDraft(), 'destination', 'https://www.google.com/maps/@21.018,105.784,17z', 'FORM', async () => { called = true; throw new Error('must ask for an exact place'); });
  assert.equal(called, false);
  assert.equal(result.state.status, 'UNRESOLVED');
  assert.equal(result.state.reason, 'MAPS_COORDINATES_NEED_PLACE_NAME');
  assert.equal(result.valueToSave, null);
});

test('Google Maps URL outside allowlist is rejected without fetch or Gemini', async () => {
  let fetched = false;
  let called = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { fetched = true; throw new Error('must not fetch'); }) as typeof fetch;
  try {
    const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', 'https://maps.bad-example.test/maps/place/Bach+Mai+Hospital', 'CHAT', async () => { called = true; throw new Error('must not call'); });
    assert.equal(result.state.status, 'UNRESOLVED');
    assert.equal(fetched, false);
    assert.equal(called, false);
    assert.equal(result.state.reason, 'MAPS_URL_NOT_ALLOWLISTED');
  } finally { globalThis.fetch = originalFetch; }
});

test('Gemini returning a broad Maps area remains unresolved and blocks Rule Base acceptance', async () => {
  const url = 'https://www.google.com/maps/place/Bach+Mai+Hospital/@21.0035,105.8424,17z';
  const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', url, 'CHAT', async () => ({ value: { address: 'Quận Hai Bà Trưng, Hà Nội' }, detail: {} }));
  assert.equal(result.state.status, 'UNRESOLVED');
  assert.equal(result.valueToSave, null);
  assert.ok(result.traceSteps.some((step) => step.node === 'address_validation' && (step.reason === 'ADDRESS_INCOMPLETE' || step.reason === 'ADDRESS_NEED_CLARIFICATION')));
});

test('a Maps normalization result containing only administrative wards is rejected if it drops the place name', async () => {
  const url = 'https://www.google.com/maps/place/Bach+Mai+Hospital/@21.0035,105.8424,17z';
  const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', url, 'CHAT', async () => ({ value: { address: 'Phường Phương Mai, Quận Đống Đa, Hà Nội' }, detail: {} }));
  assert.equal(result.state.status, 'UNRESOLVED');
  assert.equal(result.state.reason, 'MAPS_PLACE_NAME_NOT_PRESERVED');
  assert.equal(result.valueToSave, null);
});

test('allowlisted shortened link resolving to a place name continues through Gemini normalization once', async () => {
  const originalFetch = globalThis.fetch;
  const expanded = 'https://www.google.com/maps/place/Bach+Mai+Hospital/@21.0035,105.8424,17z';
  let requested = '';
  globalThis.fetch = (async (input) => {
    requested = String(input);
    return new Response(null, { status: 302, headers: { location: expanded } });
  }) as typeof fetch;
  let calls = 0;
  try {
    const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', 'https://maps.app.goo.gl/bach-mai-short', 'FORM', async (_system, input) => {
      calls++;
      assert.equal((input as any).mapsContext.placeName, 'Bach Mai Hospital');
      return { value: { address: 'Bệnh viện Bạch Mai, Phường Phương Mai, Quận Đống Đa, Hà Nội' }, detail: {} };
    });
    assert.equal(requested, 'https://maps.app.goo.gl/bach-mai-short');
    assert.equal(calls, 1);
    assert.equal(result.geminiCalls, 1);
    assert.equal(result.state.status, 'RESOLVED');
    assert.match(result.valueToSave || '', /Phường Phương Mai/u);
  } finally { globalThis.fetch = originalFetch; }
});

test('an errored Maps link can be retried when the customer sends it again', async () => {
  const url = 'https://www.google.com/maps/place/Bach+Mai+Hospital/@21.0035,105.8424,17z';
  const first = await resolveExpressBasicAddress(fullDraft(), 'pickup', url, 'CHAT', async () => { throw new ChainError('GEMINI_TIMEOUT', { timeoutMs: 30_000 }); });
  assert.equal(first.state.status, 'ERROR');
  const retryDraft = fullDraft();
  retryDraft.addressResolution = { pickup: first.state };
  let calls = 0;
  const second = await resolveExpressBasicAddress(retryDraft, 'pickup', url, 'CHAT', async () => { calls++; return { value: { address: 'Bệnh viện Bạch Mai, Phường Phương Mai, Quận Đống Đa, Hà Nội' }, detail: {} }; });
  assert.equal(calls, 1);
  assert.equal(second.state.status, 'RESOLVED');
  assert.match(second.valueToSave || '', /Phường Phương Mai/u);
});

test('resolved Maps result is reused between Chat and Form without repeating Gemini', async () => {
  const url = 'https://www.google.com/maps/place/Bach+Mai+Hospital/@21.0035,105.8424,17z';
  const chat = await resolveExpressBasicAddress(fullDraft(), 'pickup', url, 'CHAT', async () => ({ value: { address: 'Bệnh viện Bạch Mai, Phường Phương Mai, Quận Đống Đa, Hà Nội' }, detail: {} }));
  assert.equal(chat.state.status, 'RESOLVED');
  const sharedDraft = fullDraft();
  sharedDraft.addressResolution = { pickup: chat.state };
  let calls = 0;
  const form = await resolveExpressBasicAddress(sharedDraft, 'pickup', url, 'FORM', async () => { calls++; throw new Error('resolved input should be cached'); });
  assert.equal(calls, 0);
  assert.equal(form.state.status, 'RESOLVED');
  assert.equal(form.valueToSave, chat.valueToSave);
});

test('failed replacement keeps previously accepted address but blocks completeness until clarified', async () => {
  const draft = fullDraft();
  draft.pickup = '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội';
  const result = await resolveExpressBasicAddress(draft, 'pickup', 'Hà Nội', 'CHAT', async () => ({ value: { address: 'Hà Nội' }, detail: {} }));
  assert.equal(result.state.status, 'UNRESOLVED');
  const session = { sessionId: 'test', owner: { channel: 'WEB_TEST' as const, experimentId: 'test' }, experimentId: 'test', formSent: false, formToken: null, draftVersion: 0, status: 'ACTIVE' as const, draft, history: [], quoteHistory: [], pendingUpdateIssues: [], quoteDelivery: {}, createdAt: 0, updatedAt: 0 };
  const updated = updateDraft(session, {}, 'CHAT', { pickup: result.state });
  assert.equal(updated.draft.pickup, draft.pickup);
  assert.equal(updated.draft.addressResolution?.pickup?.rawAddress, 'Hà Nội');
  assert.equal(validateExpressDraft(updated.draft).status, 'NEED_CLARIFICATION');
  assert.ok(updated.validation.rejected.some((issue) => issue.field === 'pickup'));
});

test('unresolved local coordinate is retained instead of inventing an address', async () => {
  const draft = fullDraft();
  let called = false;
  const result = await resolveExpressBasicAddress(draft, 'destination', '0.000000, 0.000000', 'FORM', async () => { called = true; throw new Error('not supported'); });
  assert.equal(called, false);
  assert.equal(result.state.status, 'UNRESOLVED');
  assert.equal(result.valueToSave, null);
});

test('Gemini normalization timeout is recorded separately from EXTRACT/REPAIR attempts', async () => {
  const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', '293 phố Vọng, Hà Nội', 'CHAT', async () => {
    throw new ChainError('GEMINI_TIMEOUT', { timeoutMs: 30_000 });
  });
  assert.equal(result.state.status, 'ERROR');
  assert.equal(result.state.reason, 'GEMINI_TIMEOUT');
  assert.equal(result.valueToSave, null);
  assert.equal(result.geminiCalls, 1);
  assert.ok(result.traceSteps.some((step) => step.node === 'address_normalization' && step.status === 'error' && step.reason === 'GEMINI_TIMEOUT'));
  assert.ok(result.traceSteps.some((step) => step.node === 'address_resolution_result' && step.reason === 'GEMINI_TIMEOUT'));
});

test('Human Pause invalidates in-flight address normalization output', async () => {
  let canContinue = true;
  let release!: (value: { value: { address: string }; detail: {} }) => void;
  const pending = new Promise<{ value: { address: string }; detail: {} }>((resolve) => { release = resolve; });
  const resolution = resolveExpressBasicAddress(
    fullDraft(),
    'pickup',
    '293 phố Vọng, Hà Nội',
    'FORM',
    async () => pending,
    () => canContinue,
  );
  await new Promise((resolve) => setImmediate(resolve));
  canContinue = false;
  release({ value: { address: 'Bệnh viện Bạch Mai, Phường Phương Mai, Quận Đống Đa, Hà Nội' }, detail: {} });
  const result = await resolution;
  assert.equal(result.state.status, 'UNRESOLVED');
  assert.equal(result.state.reason, 'HUMAN_PAUSE_SUPERSEDED');
  assert.equal(result.valueToSave, null);
});

