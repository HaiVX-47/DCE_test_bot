import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { reverseGeocodeWithVietmap } from '../src/chatbot/express-basic/info/vietmap';
import { resolveExpressBasicAddress } from '../src/chatbot/express-basic/info/address';
import { formatAddressForCustomer } from '../src/chatbot/express-basic/info/address-display';
import { adaptExpressDraftToPricing } from '../src/chatbot/express-basic/pricing/adapter';
import { validateExpressForm } from '../src/modules/forms/express/validator';
import type { ExpressFormInput } from '../src/modules/forms/express/types';

const VIETMAP_ADDRESS = '235 Trần Đại Nghĩa Phường Bạch Mai,Thành phố Hà Nội';
const vietmapPayload = () => [{
  lat: 20.9974644,
  lng: 105.8460604,
  name: '235 Trần Đại Nghĩa',
  display: VIETMAP_ADDRESS,
  address: 'Phường Bạch Mai,Thành phố Hà Nội',
  boundaries: [{ type: 2, name: 'Bạch Mai' }, { type: 0, name: 'Hà Nội' }],
  data_old: { display: 'Địa chỉ hành chính cũ,Quận Hai Bà Trưng,Thành Phố Hà Nội' },
  data_new: null,
}];

const withFetch = async <T>(mock: typeof fetch, run: () => Promise<T>): Promise<T> => {
  const previousFetch = globalThis.fetch;
  const previousKey = process.env.VIETMAP_API_KEY;
  globalThis.fetch = mock;
  process.env.VIETMAP_API_KEY = 'vietmap-test-secret';
  try { return await run(); }
  finally {
    globalThis.fetch = previousFetch;
    process.env.VIETMAP_API_KEY = previousKey;
  }
};

const mapUrl = 'https://www.google.com/maps/place/235+Tran+Dai+Nghia/data=!3d20.9974644!4d105.8460604';
const draft = (): ExpressFormInput => ({
  pickup: '',
  destination: 'Hải Phòng',
  items: [{ id: 'i1', name: 'Hồ sơ', quantity: 1, weight: 0.5, weightUnit: 'kg', dimensions: null }],
  deliveryTime: 'Chiều mai',
  notes: '',
});

test('Vietmap reads current display and only boundary type 0 for province', async () => {
  await withFetch((async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, 'https://maps.vietmap.vn/api/reverse/v4');
    assert.equal(url.searchParams.get('apikey'), 'vietmap-test-secret');
    assert.equal(url.searchParams.get('lat'), '20.9974644');
    assert.equal(url.searchParams.get('lng'), '105.8460604');
    assert.equal(url.searchParams.get('display_type'), '5');
    assert.equal(init?.redirect, 'error');
    return new Response(JSON.stringify(vietmapPayload()), { status: 200 });
  }) as typeof fetch, async () => {
    const result = await reverseGeocodeWithVietmap(20.9974644, 105.8460604);
    assert.deepEqual(result, { ok: true, address: VIETMAP_ADDRESS, city: 'Hà Nội' });
  });
});

test('invalid coordinates and missing key do not make a Vietmap request', async () => {
  let requests = 0;
  const previousFetch = globalThis.fetch;
  const previousKey = process.env.VIETMAP_API_KEY;
  globalThis.fetch = (async () => { requests++; throw new Error('unexpected request'); }) as typeof fetch;
  try {
    process.env.VIETMAP_API_KEY = 'key';
    assert.deepEqual(await reverseGeocodeWithVietmap(91, 105), { ok: false, reason: 'VIETMAP_INVALID_COORDINATES' });
    process.env.VIETMAP_API_KEY = '';
    assert.deepEqual(await reverseGeocodeWithVietmap(21, 105), { ok: false, reason: 'VIETMAP_API_KEY_MISSING' });
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = previousFetch;
    process.env.VIETMAP_API_KEY = previousKey;
  }
});

test('Vietmap rejects HTTP errors, malformed payloads, and missing province/address', async () => {
  await withFetch((async () => new Response('', { status: 429 })) as typeof fetch, async () => {
    assert.deepEqual(await reverseGeocodeWithVietmap(21, 105), { ok: false, reason: 'VIETMAP_HTTP_429' });
  });
  await withFetch((async () => new Response('{bad json', { status: 200 })) as typeof fetch, async () => {
    assert.deepEqual(await reverseGeocodeWithVietmap(21, 105), { ok: false, reason: 'VIETMAP_REQUEST_FAILED' });
  });
  await withFetch((async () => new Response(JSON.stringify([{ display: 'No province', boundaries: [{ type: 2, name: 'ward' }] }]), { status: 200 })) as typeof fetch, async () => {
    assert.deepEqual(await reverseGeocodeWithVietmap(21, 105), { ok: false, reason: 'VIETMAP_INCOMPLETE_ADDRESS' });
  });
});

test('PLACE URL uses Vietmap, keeps original Draft value, validates trusted result, and formats normalized address', async () => {
  await withFetch((async (input) => {
    assert.match(String(input), /^https:\/\/maps\.vietmap\.vn\//u);
    return new Response(JSON.stringify(vietmapPayload()), { status: 200 });
  }) as typeof fetch, async () => {
    const initial = draft();
    const result = await resolveExpressBasicAddress(initial, 'pickup', mapUrl, 'CHAT', async () => {
      throw new Error('Maps resolution must not call Gemini');
    });
    assert.equal(result.valueToSave, mapUrl);
    assert.equal(result.state.rawAddress, mapUrl);
    assert.equal(result.state.normalizedAddress, VIETMAP_ADDRESS);
    assert.equal(result.state.city, 'Hà Nội');
    assert.equal(result.state.source, 'VIETMAP_REVERSE_GEOCODING');
    assert.equal(result.geminiCalls, 0);
    assert.equal(JSON.stringify(result.traceSteps).includes('vietmap-test-secret'), false);

    const resolvedDraft = { ...initial, pickup: mapUrl, addressResolution: { pickup: result.state } };
    assert.equal(formatAddressForCustomer(resolvedDraft, 'pickup'), VIETMAP_ADDRESS);
    const validated = validateExpressForm(resolvedDraft, { pickup: result.state }, { cargoPolicy: 'EXPRESS_BASIC' });
    assert.equal(validated.rejected.some((issue) => issue.field === 'pickup'), false);
    assert.equal((validated.accepted.pickup as { city: string }).city, 'Hà Nội');
    assert.equal((validated.accepted.pickup as { apiVerified: boolean }).apiVerified, true);
    const pricing = adaptExpressDraftToPricing(resolvedDraft);
    assert.equal(pricing.ok, true);
    if (pricing.ok) {
      assert.equal(pricing.shippingInfo.sender.city, 'Hà Nội');
      assert.equal(pricing.shippingInfo.sender.address, VIETMAP_ADDRESS);
    }
  });
});

test('short Maps URL expands then reverse geocodes the selected PLACE point', async () => {
  await withFetch((async (input, init) => {
    if (String(input).startsWith('https://maps.app.goo.gl/')) {
      assert.equal(init?.method, 'HEAD');
      return new Response(null, { status: 302, headers: { location: mapUrl } });
    }
    assert.match(String(input), /^https:\/\/maps\.vietmap\.vn\//u);
    return new Response(JSON.stringify(vietmapPayload()), { status: 200 });
  }) as typeof fetch, async () => {
    const original = 'https://maps.app.goo.gl/test-place';
    const result = await resolveExpressBasicAddress(draft(), 'pickup', original, 'FORM');
    assert.equal(result.valueToSave, original);
    assert.equal(result.state.city, 'Hà Nội');
    assert.equal(result.state.normalizedAddress, VIETMAP_ADDRESS);
  });
});

test('viewport-only Maps URL is not sent to Vietmap', async () => {
  let requests = 0;
  await withFetch((async () => { requests++; return new Response(JSON.stringify(vietmapPayload()), { status: 200 }); }) as typeof fetch, async () => {
    const result = await resolveExpressBasicAddress(draft(), 'pickup', 'https://www.google.com/maps/@21.018,105.784,17z', 'CHAT');
    assert.equal(requests, 0);
    assert.equal(result.state.status, 'UNRESOLVED');
    assert.equal(result.state.reason, 'PROVINCE_REQUIRED');
    assert.equal(result.geminiCalls, 0);
  });
});

test('direct coordinates use Vietmap and not local coordinate inference or Gemini', async () => {
  await withFetch((async () => new Response(JSON.stringify(vietmapPayload()), { status: 200 })) as typeof fetch, async () => {
    const result = await resolveExpressBasicAddress(draft(), 'pickup', '20.9974644, 105.8460604', 'CHAT', async () => {
      throw new Error('Coordinates must not use Gemini');
    });
    assert.equal(result.state.source, 'VIETMAP_REVERSE_GEOCODING');
    assert.equal(result.state.city, 'Hà Nội');
    assert.equal(result.state.normalizedAddress, VIETMAP_ADDRESS);
    assert.equal(result.geminiCalls, 0);
  });
});

test('failed Vietmap result blocks local/Gemini fallback and prevents pricing', async () => {
  await withFetch((async () => new Response(JSON.stringify([{ display: 'Old/local data only', boundaries: [] }]), { status: 200 })) as typeof fetch, async () => {
    let geminiCalls = 0;
    const result = await resolveExpressBasicAddress(draft(), 'pickup', mapUrl, 'CHAT', async () => {
      geminiCalls++;
      return { value: { city: 'Hà Nội' }, detail: {} };
    });
    assert.equal(result.state.status, 'UNRESOLVED');
    assert.equal(result.state.source, 'VIETMAP_UNRESOLVED');
    assert.equal(result.state.reason, 'PROVINCE_REQUIRED');
    assert.equal(geminiCalls, 0);
    assert.deepEqual(adaptExpressDraftToPricing({ ...draft(), pickup: mapUrl, addressResolution: { pickup: result.state } }), { ok: false, reason: 'PROVINCE_REQUIRED' });
  });
});

test('changed Maps address cannot reuse prior resolution; matching unchanged result can be reused', async () => {
  let requests = 0;
  await withFetch((async () => { requests++; return new Response(JSON.stringify(vietmapPayload()), { status: 200 }); }) as typeof fetch, async () => {
    const first = await resolveExpressBasicAddress(draft(), 'pickup', mapUrl, 'CHAT');
    const saved: ExpressFormInput = { ...draft(), pickup: mapUrl, addressResolution: { pickup: first.state } };
    const unchanged = await resolveExpressBasicAddress(saved, 'pickup', mapUrl, 'CHAT');
    assert.equal(requests, 1);
    assert.equal(unchanged.state.source, 'VIETMAP_REVERSE_GEOCODING');
    const changed = await resolveExpressBasicAddress(saved, 'pickup', mapUrl.replace('235+Tran+Dai+Nghia', 'Other+Place'), 'CHAT');
    assert.equal(requests, 2);
    assert.equal(changed.state.rawAddress, mapUrl.replace('235+Tran+Dai+Nghia', 'Other+Place'));
  });
});

test('human handover guard discards reverse-geocoding result', async () => {
  await withFetch((async () => new Response(JSON.stringify(vietmapPayload()), { status: 200 })) as typeof fetch, async () => {
    const result = await resolveExpressBasicAddress(draft(), 'pickup', mapUrl, 'CHAT', undefined, () => false);
    assert.equal(result.state.status, 'UNRESOLVED');
    assert.equal(result.state.city, null);
    assert.equal(result.state.source, 'AUTOMATION_PAUSED');
    assert.equal(result.state.reason, 'AUTOMATION_PAUSED_ADDRESS_REVIEW');
  });
});

