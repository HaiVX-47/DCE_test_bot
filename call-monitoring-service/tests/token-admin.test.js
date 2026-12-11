import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createTokenAdmin } from '../src/admin/token-admin.js';
import { SmsServiceMonitor } from '../src/sms-service-monitor.js';
import { makeConfig } from '../src/config.js';
import { SMS_SERVICE_CHECK_INTERVAL_MS } from '../src/sms-service-monitor.js';

const config = makeConfig({
  ZBS_TOKEN_MODE: 'sms_service',
  TOKEN_ADMIN_ENABLED: 'true',
  SMS_SERVICE_ADMIN_CLIENT_KEY: 'demo-admin-api-key',
  SMS_SERVICE_CLIENT_KEY: 'demo-send-key',
  SMS_SERVICE_ZALO_OA: '2840467027793020679',
  ZBS_TEMPLATE_ID: '209639',
  ZBS_SEND_ENABLED: 'true',
});
const tokens = { access_token: 'demo-access-token-very-long', refresh_token: 'demo-refresh-token-very-long' };
function req(body, { origin } = {}) {
  const stream = Readable.from([Buffer.from(JSON.stringify(body))]);
  stream.headers = { 'content-type': 'application/json', host: '127.0.0.1:3001', ...(origin ? { origin } : {}) };
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}
const input = { oa_id: '2840467027793020679', oa_name: 'Dichung', ...tokens,
  confirmReplace: true };

test('manual OA token replacement needs no application password, retains confirmation, and forwards without returning tokens', async () => {
  let count = 0;
  const admin = createTokenAdmin({ config, fetchImpl: async(url, options) => {
    count++;
    assert.equal(String(url), config.smsServiceAdminUrl);
    assert.equal(options.headers.client, config.smsServiceAdminClientKey);
    assert.deepEqual(JSON.parse(options.body), {
      oa_id: input.oa_id, oa_name: input.oa_name, ...tokens,
    });
    return { ok: true, status: 200, json: async () => ({}) };
  } });
  assert.equal(admin.publicStatus().configured, true);
  await assert.rejects(admin.update(req({ ...input, confirmReplace: false })), /xác nhận/);
  await assert.rejects(admin.update(req({ ...input, oa_id: '4173857301537317665' })), /OA ID/);
  assert.equal(count, 0);
  const result = await admin.update(req(input, { origin: 'http://127.0.0.1:3001' }));
  assert.equal(result.ok, true);
  assert.equal(count, 1);
  assert.doesNotMatch(JSON.stringify({ result, status: admin.publicStatus() }), /demo-access-token|demo-refresh-token|demo-admin-api-key/);
});

test('manual OA token replacement rejects cross-site browser origin', async () => {
  const admin = createTokenAdmin({ config, fetchImpl: async () => { throw Error('network must not be called'); } });
  await assert.rejects(admin.update(req(input, { origin: 'https://attacker.example' })), /origin/);
});

test('merged deployment routes manual token updates through the shared Test Bot sync callback', async () => {
  let sharedCalls = 0;
  const admin = createTokenAdmin({
    config,
    fetchImpl: async () => { throw new Error('merged mode must not write Portal directly'); },
    onUpdateTokens: async pair => {
      sharedCalls++;
      const { confirmReplace: _confirmReplace, ...expectedPair } = input;
      assert.deepEqual(pair, expectedPair);
      return { ok: true, state: 'SYNCED', localSaved: true, databaseSaved: true, portalSaved: true };
    },
  });
  const result = await admin.update(req(input));
  assert.equal(result.ok, true);
  assert.equal(result.state, 'SYNCED');
  assert.equal(sharedCalls, 1);
});

test('ZBS status check is safe and never sends a template or reads/refreshes tokens', async () => {
  let count = 0;
  const monitor = new SmsServiceMonitor({ config, fetchImpl: async(url, options) => {
    count++;
    assert.equal(url, config.smsServiceUrl);
    assert.equal(options.headers.client, config.smsServiceClientKey);
    const body = JSON.parse(options.body);
    assert.deepEqual(body, { phone: '0000000000' });
    assert.equal(body.template, undefined);
    assert.equal(options.headers.access_token, undefined);
    return { ok: false, status: 400, json: async () => ({ error: { message: 'must provide template code or content' } }) };
  } });
  const status = await monitor.check();
  assert.equal(count, 1);
  assert.equal(status.connected, true);
  assert.equal(status.state, 'UNVERIFIED');
  assert.equal(status.intervalMs, SMS_SERVICE_CHECK_INTERVAL_MS);
  assert.equal(status.intervalMs, 600_000);
  assert.equal(status.kind, 'zbs-health');
});
