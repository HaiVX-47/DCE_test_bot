import test from 'node:test';
import assert from 'node:assert/strict';
import { SmsServiceMonitor, SMS_SERVICE_CHECK_INTERVAL_MS } from '../src/sms-service-monitor.js';

const config = {
  smsServiceUrl: 'https://portal.example.test/api/sms/v1/messages',
  smsServiceClientKey: 'test-client-key',
  smsServiceZaloOa: '2840467027793020679',
  zbsTemplateId: '209639',
  zbsTokenMode: 'sms_service',
};
const expectedValidation = () => ({
  ok: false,
  status: 400,
  json: async () => ({ error: { message: 'must provide template code or content' } }),
});
const makeMonitor = options => new SmsServiceMonitor({ config, isZbsEnabled: () => true, ...options });

test('monitor uses a 10-minute interval and coalesces concurrent checks into one safe probe', async () => {
  let capturedInterval;
  let calls = 0;
  let release;
  const responsePromise = new Promise(resolve => { release = resolve; });
  const monitor = makeMonitor({
    fetchImpl: async (_url, options) => {
      calls++;
      assert.deepEqual(JSON.parse(options.body), { phone: '0000000000' });
      assert.equal(options.headers.access_token, undefined);
      return responsePromise;
    },
    setIntervalImpl: (fn, ms) => { capturedInterval = { fn, ms }; return { unref() {} }; },
    clearIntervalImpl: () => {},
  });

  monitor.start();
  assert.equal(capturedInterval.ms, 600_000);
  assert.equal(SMS_SERVICE_CHECK_INTERVAL_MS, 600_000);
  const first = monitor.check();
  const second = monitor.check();
  assert.equal(calls, 1);
  release(expectedValidation());
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(a.connected, true);
  assert.equal(a.state, 'UNVERIFIED');
  monitor.stop();
});

test('timeout and service authentication failures are systemic errors', async t => {
  await t.test('timeout', async () => {
    const monitor = makeMonitor({ fetchImpl: async () => {
      const error = new Error('aborted'); error.name = 'TimeoutError'; throw error;
    } });
    const status = await monitor.check();
    assert.equal(status.state, 'ERROR');
    assert.equal(status.lastSystemErrorCode, 'TIMEOUT');
  });

  await t.test('HTTP 401', async () => {
    const monitor = makeMonitor({ fetchImpl: async () => ({
      ok: false, status: 401, json: async () => ({ message: 'unauthorized' }),
    }) });
    const status = await monitor.check();
    assert.equal(status.state, 'ERROR');
    assert.equal(status.lastSystemErrorCode, 'HTTP_401');
  });
});

test('missing config fails safely without making a network request', async () => {
  let calls = 0;
  const monitor = makeMonitor({ config: { ...config, smsServiceClientKey: '' }, fetchImpl: async () => { calls++; } });
  const status = await monitor.check();
  assert.equal(calls, 0);
  assert.equal(status.state, 'ERROR');
  assert.ok(status.missingConfiguration.includes('SMS_SERVICE_CLIENT_KEY'));
});

test('only confirmed successful deliveries can produce ONLINE; recipient failures do not mark service offline', async () => {
  let now = Date.parse('2026-12-11T00:00:00.000Z');
  const monitor = makeMonitor({ now: () => now, fetchImpl: async () => expectedValidation() });
  monitor.recordDelivery({ status: 'sent' });
  const checked = await monitor.check();
  assert.equal(checked.state, 'ONLINE');

  now += 1000;
  monitor.recordDelivery({ status: 'uncertain', errorCode: 'RECIPIENT_REJECTED', reason: 'Recipient delivery rejected.' });
  assert.equal(monitor.publicStatus.state, 'ONLINE');
  assert.equal(monitor.publicStatus.lastDeliveryErrorCode, 'RECIPIENT_REJECTED');

  now += 1000;
  monitor.recordDelivery({ status: 'uncertain', systemError: true, errorCode: 'HTTP_503', errorScope: 'SMS_SERVICE', reason: 'SMS Service server failure.' });
  assert.equal(monitor.publicStatus.state, 'ERROR');
  assert.equal(monitor.publicStatus.lastSystemErrorCode, 'HTTP_503');
});

test('stale delivery evidence becomes UNVERIFIED and a disabled send gate is reported as DISABLED', async () => {
  let now = Date.parse('2026-12-11T00:00:00.000Z');
  let enabled = true;
  const monitor = makeMonitor({ now: () => now, isZbsEnabled: () => enabled, fetchImpl: async () => expectedValidation() });
  monitor.recordDelivery({ status: 'sent' });
  await monitor.check();
  assert.equal(monitor.publicStatus.state, 'ONLINE');
  now += 31 * 60_000;
  assert.equal(monitor.publicStatus.state, 'UNVERIFIED');
  enabled = false;
  assert.equal(monitor.publicStatus.state, 'DISABLED');
});

test('dry run and duplicate delivery results do not alter real delivery telemetry', () => {
  const monitor = makeMonitor({});
  monitor.recordDelivery({ status: 'dry-run' });
  monitor.recordDelivery({ status: 'duplicate' });
  assert.equal(monitor.publicStatus.lastSuccessfulDeliveryAt, null);
  assert.equal(monitor.publicStatus.lastFailedDeliveryAt, null);
});
