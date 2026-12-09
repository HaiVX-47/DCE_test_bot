import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveExpressBasicAddress } from '../src/chatbot/express-basic/info/address';
import { createEmptyDraft, updateDraft, validateExpressDraft } from '../src/chatbot/express-basic/draft';
import { adaptExpressDraftToPricing } from '../src/chatbot/express-basic/pricing/adapter';
import { resolveProvinceFromAddress } from '../src/shared/data/vnAdministrative';
import { calculateDCExpressPriceFromShippingInfo } from '../src/modules/pricing/engine';
import { validateExpressForm } from '../src/modules/forms/express/validator';
import type { ExpressBasicDraft, ExpressBasicSession } from '../src/chatbot/express-basic/types';

const fullDraft = (): ExpressBasicDraft => ({
  pickup: '', destination: '',
  items: [{ id: 'item-1', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }],
  deliveryTime: 'Chiều mai', notes: '', senderName: null, senderPhone: null, receiverName: null, receiverPhone: null,
});

const sessionFor = (draft: ExpressBasicDraft): ExpressBasicSession => ({
  sessionId: 'address-test', owner: { channel: 'WEB_TEST', experimentId: 'address-test' },
  experimentId: 'address-test', formSent: false, formToken: null, draftVersion: 0, status: 'ACTIVE', draft,
  history: [], quoteHistory: [], pendingUpdateIssues: [], quoteDelivery: {}, createdAt: 0, updatedAt: 0,
});

test('preserves Giao Thủy, Nam Định exactly and resolves only its province without Gemini', async () => {
  let calls = 0;
  const raw = 'Giao Thủy, Nam Định';
  const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', raw, 'CHAT', async () => {
    calls++;
    throw new Error('address normalization must not call Gemini');
  });
  assert.equal(result.valueToSave, raw);
  assert.equal(result.state.rawAddress, raw);
  assert.equal(result.state.normalizedAddress, raw);
  assert.equal(result.state.city, 'Nam Định');
  assert.equal(result.state.status, 'RESOLVED');
  assert.equal(result.geminiCalls, 0);
  assert.equal(calls, 0);
});

test('preserves 293 phố Vọng, Hà Nội; ward and district details are not required', async () => {
  const raw = '293 phố Vọng, Hà Nội';
  const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', raw, 'CHAT');
  assert.equal(result.valueToSave, raw);
  assert.equal(result.state.city, 'Hà Nội');
  assert.equal(result.state.status, 'RESOLVED');
  assert.equal(result.geminiCalls, 0);
});

test('stores address when province is unknown and asks only for province/city', async () => {
  const raw = '293 phố Vọng';
  const draft = fullDraft();
  const resolution = await resolveExpressBasicAddress(draft, 'pickup', raw, 'CHAT');
  const session = sessionFor(draft);
  const updated = updateDraft(session, { pickup: resolution.valueToSave }, 'CHAT', { pickup: resolution.state });

  assert.equal(updated.draft.pickup, raw);
  assert.equal(updated.draft.items[0].name, 'Hồ sơ');
  assert.equal(updated.draft.addressResolution?.pickup?.city, null);
  assert.ok(updated.validation.rejected.some((issue) => issue.field === 'pickup' && issue.code === 'PROVINCE_REQUIRED'));
  assert.equal(validateExpressDraft(updated.draft).status, 'NEED_CLARIFICATION');
});

test('province/city alone is sufficient and common road names do not imply a province', () => {
  assert.equal(resolveProvinceFromAddress('Hà Nội').city, 'Hà Nội');
  assert.equal(resolveProvinceFromAddress('Hải Phòng').city, 'Hải Phòng');
  assert.equal(resolveProvinceFromAddress('Nam Định').city, 'Nam Định');
  assert.equal(resolveProvinceFromAddress('Nguyễn Trãi').city, null);
  assert.equal(resolveProvinceFromAddress('293 phố Vọng').city, null);
});

test('partial city information does not reject other valid form fields', () => {
  const result = validateExpressForm({
    ...fullDraft(), pickup: '293 phố Vọng', destination: 'Hải Phòng',
  });
  assert.equal(result.accepted.destination && (result.accepted.destination as any).city, 'Hải Phòng');
  assert.equal(result.accepted['items[0].name'], 'Hồ sơ');
  assert.ok(result.rejected.some((issue) => issue.field === 'pickup' && issue.code === 'PROVINCE_REQUIRED'));
});

test('Google Maps address remains the original link while local data resolves city', async () => {
  const raw = 'https://www.google.com/maps/place/293+ph%E1%BB%91+V%E1%BB%8Dng,+H%C3%A0+N%E1%BB%99i';
  const result = await resolveExpressBasicAddress(fullDraft(), 'destination', raw, 'FORM');
  assert.equal(result.valueToSave, raw);
  assert.equal(result.state.rawAddress, raw);
  assert.equal(result.state.city, 'Hà Nội');
  assert.ok(result.traceSteps.some((step) => step.node === 'google_maps_parsing'));
  assert.equal(result.geminiCalls, 0);
});

test('allowlisted shortened Google Maps links can be expanded without Gemini and are stored verbatim', async () => {
  const originalFetch = globalThis.fetch;
  const raw = 'https://maps.app.goo.gl/address-test';
  const expanded = 'https://www.google.com/maps/place/293+ph%E1%BB%91+V%E1%BB%8Dng,+H%C3%A0+N%E1%BB%99i';
  globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: expanded } })) as typeof fetch;
  try {
    const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', raw, 'CHAT', async () => {
      throw new Error('Maps URL resolution must not call Gemini');
    });
    assert.equal(result.valueToSave, raw);
    assert.equal(result.state.city, 'Hà Nội');
    assert.equal(result.geminiCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('viewport coordinates do not imply city, but a supported selected coordinate may use local map data', async () => {
  const viewport = await resolveExpressBasicAddress(fullDraft(), 'pickup', 'https://www.google.com/maps/@21.018,105.784,17z', 'FORM');
  assert.equal(viewport.valueToSave, 'https://www.google.com/maps/@21.018,105.784,17z');
  assert.equal(viewport.state.city, null);
  assert.equal(viewport.state.reason, 'PROVINCE_REQUIRED');

  const selected = await resolveExpressBasicAddress(fullDraft(), 'pickup', '21.017,105.784', 'FORM');
  assert.equal(selected.state.city, 'Hà Nội');
  assert.equal(selected.geminiCalls, 0);
});

test('changing an address replaces its old city; no stale city is reused', async () => {
  const draft = fullDraft();
  const initial = await resolveExpressBasicAddress(draft, 'pickup', '293 phố Vọng, Hà Nội', 'CHAT');
  const first = updateDraft(sessionFor(draft), { pickup: initial.valueToSave }, 'CHAT', { pickup: initial.state });
  const changed = await resolveExpressBasicAddress(first.draft, 'pickup', '293 phố Vọng, Hải Phòng', 'CHAT');
  const session = sessionFor(first.draft);
  const update = updateDraft(session, { pickup: changed.valueToSave }, 'CHAT', { pickup: changed.state });
  assert.equal(update.draft.pickup, '293 phố Vọng, Hải Phòng');
  assert.equal(update.draft.addressResolution?.pickup?.city, 'Hải Phòng');
});

test('adding a city keeps the collected street address and makes the draft priceable', async () => {
  const draft = fullDraft();
  const unknown = await resolveExpressBasicAddress(draft, 'pickup', '293 phố Vọng', 'CHAT');
  const savedUnknown = updateDraft(sessionFor(draft), { pickup: unknown.valueToSave }, 'CHAT', { pickup: unknown.state });
  const cityAdded = await resolveExpressBasicAddress(savedUnknown.draft, 'pickup', '293 phố Vọng, Hà Nội', 'CHAT');
  const session = sessionFor(savedUnknown.draft);
  const updated = updateDraft(session, { pickup: cityAdded.valueToSave }, 'CHAT', { pickup: cityAdded.state });
  assert.equal(updated.draft.pickup, '293 phố Vọng, Hà Nội');
  assert.equal(updated.draft.addressResolution?.pickup?.city, 'Hà Nội');
  assert.equal(validateExpressDraft(updated.draft).rejected.some((issue) => issue.field === 'pickup'), false);
});

test('a city-only clarification preserves the already-collected street address', async () => {
  const draft = fullDraft();
  draft.pickup = '293 phố Vọng';
  draft.destination = 'Hải Phòng';
  const resolution = await resolveExpressBasicAddress(draft, 'pickup', 'Hà Nội', 'CHAT');
  assert.equal(resolution.valueToSave, '293 phố Vọng');
  assert.equal(resolution.state.rawAddress, '293 phố Vọng');
  assert.equal(resolution.state.city, 'Hà Nội');
  const session = sessionFor(draft);
  updateDraft(session, { pickup: resolution.valueToSave }, 'CHAT', { pickup: resolution.state });
  assert.equal(adaptExpressDraftToPricing(session.draft).ok, true);
});

test('pricing receives only city fields and the three Hanoi address detail levels calculate identically', () => {
  const addresses = [
    '293 phố Vọng, Hà Nội',
    '293 phố Vọng, phường Đồng Tâm, Hà Nội',
    'Hà Nội',
  ];
  const prices = addresses.map((pickup) => {
    const draft = fullDraft();
    draft.pickup = pickup;
    draft.destination = 'Hải Phòng';
    const adapted = adaptExpressDraftToPricing(draft);
    if (!adapted.ok) throw new Error(adapted.reason);
    assert.equal(adapted.shippingInfo.sender.address, pickup);
    assert.equal(adapted.shippingInfo.sender.city, 'Hà Nội');
    assert.equal(adapted.shippingInfo.receiver.city, 'Hải Phòng');
    const quote = calculateDCExpressPriceFromShippingInfo(adapted.shippingInfo);
    assert.equal(quote.hasStandardPrice, true);
    return quote.recommendedServices.map((service) => service.customerQuoteVnd);
  });
  assert.deepEqual(prices[0], prices[1]);
  assert.deepEqual(prices[1], prices[2]);
});

test('pricing adapter refuses an unresolved city without discarding collected address', () => {
  const draft = fullDraft();
  draft.pickup = '293 phố Vọng';
  draft.destination = 'Hải Phòng';
  const result = adaptExpressDraftToPricing(draft);
  assert.deepEqual(result, { ok: false, reason: 'PROVINCE_REQUIRED' });
  assert.equal(draft.pickup, '293 phố Vọng');
});
