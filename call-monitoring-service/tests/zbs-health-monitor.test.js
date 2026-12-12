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
const quotaResponse = (dailyQuota = 5000, remainingQuota = 4997) => ({
  ok: true, status: 200,
  json: async () => ({ error: 0, data: { dailyQuota, remainingQuota } }),
});
const templateResponse = (status = 'ENABLE', templateId = config.zbsTemplateId) => ({
  ok: true, status: 200,
  json: async () => ({ error: 0, data: { templateId, status } }),
});
const tokenSnapshot = () => ({
  accessToken: 'test-access-token', oaId: config.smsServiceZaloOa,
  updatedAt: '2026-12-12T00:00:00.000Z', databaseSaved: true, portalSaved: true,
});
const successfulFetch = async url => {
  if (url === config.smsServiceUrl) return expectedValidation();
  if (String(url).includes('/message/quota')) return quotaResponse();
  if (String(url).includes('/template/info/v2')) return templateResponse();
  throw new Error('Unexpected health probe URL');
};
const makeMonitor = (options = {}) => new SmsServiceMonitor({
  config,
  isZbsEnabled: () => true,
  fetchImpl: successfulFetch,
  getZbsHealthToken: async () => tokenSnapshot(),
  ...options,
});

test('monitor uses a 10-minute interval and coalesces concurrent checks into three parallel probes', async () => {
  let capturedInterval;
  let calls = 0;
  let release;
  const responsePromise = new Promise(resolve => { release = resolve; });
  const monitor = makeMonitor({
    fetchImpl: async (url, options) => {
      calls++;
      if (url === config.smsServiceUrl) {
        assert.deepEqual(JSON.parse(options.body), { phone: '0000000000' });
        assert.equal(options.headers.access_token, undefined);
        return responsePromise.then(expectedValidation);
      }
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.access_token, 'test-access-token');
      return responsePromise.then(() => String(url).includes('/message/quota') ? quotaResponse() : templateResponse());
    },
    setIntervalImpl: (fn, ms) => { capturedInterval = { fn, ms }; return { unref() {} }; },
    clearIntervalImpl: () => {},
  });

  monitor.start();
  assert.equal(capturedInterval.ms, 600_000);
  assert.equal(SMS_SERVICE_CHECK_INTERVAL_MS, 600_000);
  const first = monitor.check();
  const second = monitor.check();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 3);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(a.connected, true);
  assert.equal(a.state, 'ONLINE');
  assert.equal(a.gatewayCheck.state, 'PASS');
  assert.equal(a.quotaCheck.state, 'PASS');
  assert.equal(a.templateCheck.state, 'PASS');
  monitor.stop();
});

test('timeout and service authentication failures mark health ERROR', async t => {
  await t.test('timeout', async () => {
    const monitor = makeMonitor({ fetchImpl: async () => {
      const error = new Error('aborted'); error.name = 'TimeoutError'; throw error;
    } });
    const status = await monitor.check();
    assert.equal(status.state, 'ERROR');
    assert.equal(status.gatewayCheck.code, 'TIMEOUT');
  });

  await t.test('HTTP 401', async () => {
    const monitor = makeMonitor({ fetchImpl: async () => ({
      ok: false, status: 401, json: async () => ({ message: 'unauthorized' }),
    }) });
    const status = await monitor.check();
    assert.equal(status.state, 'ERROR');
    assert.equal(status.gatewayCheck.state, 'FAIL');
    assert.equal(status.gatewayCheck.httpStatus, 401);
  });
});

test('missing config remains UNVERIFIED without making a network request', async () => {
  let calls = 0;
  const monitor = makeMonitor({ config: { ...config, smsServiceClientKey: '' }, fetchImpl: async () => { calls++; } });
  const status = await monitor.check();
  assert.equal(calls, 0);
  assert.equal(status.state, 'UNVERIFIED');
  assert.ok(status.missingConfiguration.includes('SMS_SERVICE_CLIENT_KEY'));
});

test('health checks can produce ONLINE without a recent send; recipient failures do not mark service offline', async () => {
  let now = Date.parse('2026-12-11T00:00:00.000Z');
  const monitor = makeMonitor({ now: () => now });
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

test('health evidence expires after 30 minutes and DRY RUN does not change health', async () => {
  let now = Date.parse('2026-12-11T00:00:00.000Z');
  let enabled = true;
  const monitor = makeMonitor({ now: () => now, isZbsEnabled: () => enabled });
  await monitor.check();
  assert.equal(monitor.publicStatus.state, 'ONLINE');
  now += 31 * 60_000;
  assert.equal(monitor.publicStatus.state, 'UNVERIFIED');
  enabled = false;
  assert.equal(monitor.publicStatus.state, 'UNVERIFIED');
});

test('dry run and duplicate delivery results do not alter real delivery telemetry', () => {
  const monitor = makeMonitor({});
  monitor.recordDelivery({ status: 'dry-run' });
  monitor.recordDelivery({ status: 'duplicate' });
  assert.equal(monitor.publicStatus.lastSuccessfulDeliveryAt, null);
  assert.equal(monitor.publicStatus.lastFailedDeliveryAt, null);
});

test('Gateway HTTP 400 is PASS only for the expected missing-template validation', async t => {
  await t.test('expected probe response', async () => {
    const monitor = makeMonitor({ fetchImpl: async url => url === config.smsServiceUrl
      ? expectedValidation() : successfulFetch(url) });
    const status = await monitor.check();
    assert.equal(status.gatewayCheck.state, 'PASS');
    assert.equal(status.state, 'ONLINE');
  });
  await t.test('other HTTP 400 is unknown', async () => {
    const monitor = makeMonitor({ fetchImpl: async url => url === config.smsServiceUrl
      ? { ok: false, status: 400, json: async () => ({ message: 'invalid phone' }) }
      : successfulFetch(url) });
    const status = await monitor.check();
    assert.equal(status.gatewayCheck.state, 'UNKNOWN');
    assert.equal(status.state, 'UNVERIFIED');
  });
});

test('Gateway 401 and 403 are systemic errors', async t => {
  for (const httpStatus of [401, 403]) {
    await t.test(`HTTP ${httpStatus}`, async () => {
      const monitor = makeMonitor({ fetchImpl: async url => url === config.smsServiceUrl
        ? { ok: false, status: httpStatus, json: async () => ({ message: 'unauthorized' }) }
        : successfulFetch(url) });
      const status = await monitor.check();
      assert.equal(status.gatewayCheck.state, 'FAIL');
      assert.equal(status.state, 'ERROR');
    });
  }
});

test('quota exhaustion is ERROR and a later restored quota recovers to ONLINE', async () => {
  let remaining = 0;
  const monitor = makeMonitor({ fetchImpl: async url => {
    if (url === config.smsServiceUrl) return expectedValidation();
    if (String(url).includes('/message/quota')) return quotaResponse(5000, remaining);
    return templateResponse();
  } });
  const exhausted = await monitor.check();
  assert.equal(exhausted.quotaCheck.state, 'FAIL');
  assert.equal(exhausted.quotaCheck.code, 'QUOTA_EXHAUSTED');
  assert.equal(exhausted.remainingQuota, 0);
  assert.equal(exhausted.state, 'ERROR');
  remaining = 4997;
  assert.equal((await monitor.check()).state, 'ONLINE');
});

test('template must match configured ID and be ENABLE', async t => {
  await t.test('disabled template fails', async () => {
    const monitor = makeMonitor({ fetchImpl: async url => {
      if (url === config.smsServiceUrl) return expectedValidation();
      return String(url).includes('/message/quota') ? quotaResponse() : templateResponse('DISABLE');
    } });
    const status = await monitor.check();
    assert.equal(status.templateCheck.state, 'FAIL');
    assert.equal(status.templateStatus, 'DISABLE');
    assert.equal(status.state, 'ERROR');
  });
  await t.test('wrong template ID is unverified', async () => {
    const monitor = makeMonitor({ fetchImpl: async url => {
      if (url === config.smsServiceUrl) return expectedValidation();
      return String(url).includes('/message/quota') ? quotaResponse() : templateResponse('ENABLE', 'different-id');
    } });
    const status = await monitor.check();
    assert.equal(status.templateCheck.state, 'UNKNOWN');
    assert.equal(status.state, 'UNVERIFIED');
  });
});

test('missing or unsynced token leaves quota and template UNVERIFIED while checking Gateway', async t => {
  await t.test('no token callback result', async () => {
    let calls = 0;
    const monitor = makeMonitor({ getZbsHealthToken: async () => null, fetchImpl: async url => {
      calls++;
      return expectedValidation();
    } });
    const status = await monitor.check();
    assert.equal(calls, 1);
    assert.equal(status.gatewayCheck.state, 'PASS');
    assert.equal(status.quotaCheck.state, 'UNKNOWN');
    assert.equal(status.templateCheck.state, 'UNKNOWN');
    assert.equal(status.state, 'UNVERIFIED');
  });
  await t.test('Portal sync is incomplete', async () => {
    const monitor = makeMonitor({ getZbsHealthToken: async () => ({ ...tokenSnapshot(), portalSaved: false }) });
    const status = await monitor.check();
    assert.equal(status.quotaCheck.state, 'UNKNOWN');
    assert.equal(status.state, 'UNVERIFIED');
  });
});

test('token change during quota and template probes invalidates both results', async () => {
  let reads = 0;
  const monitor = makeMonitor({
    getZbsHealthToken: async () => ++reads === 1 ? tokenSnapshot() : { ...tokenSnapshot(), accessToken: 'rotated-token' },
  });
  const status = await monitor.check();
  assert.equal(status.quotaCheck.state, 'UNKNOWN');
  assert.equal(status.templateCheck.state, 'UNKNOWN');
  assert.equal(status.remainingQuota, null);
  assert.equal(status.templateStatus, null);
  assert.equal(status.state, 'UNVERIFIED');
});

test('API timeout is ERROR and check timestamps are completed safely', async () => {
  const monitor = makeMonitor({ fetchImpl: async url => {
    if (url !== config.smsServiceUrl) return successfulFetch(url);
    const error = new Error('timeout'); error.name = 'TimeoutError'; throw error;
  } });
  const status = await monitor.check();
  assert.equal(status.gatewayCheck.code, 'TIMEOUT');
  assert.equal(status.state, 'ERROR');
  assert.ok(status.checkStartedAt);
  assert.ok(status.lastCheckedAt);
});

test('public status never includes token or SMS client key', async () => {
  const monitor = makeMonitor({});
  const status = await monitor.check();
  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes('test-access-token'), false);
  assert.equal(serialized.includes(config.smsServiceClientKey), false);
  assert.equal(status.tokenSource, 'TEST_BOT_POSTGRES');
  assert.equal(status.portalTokenVerified, false);
});

test('LIVE and DRY RUN send switches do not alter independently verified health', async () => {
  let enabled = true;
  const monitor = makeMonitor({ isZbsEnabled: () => enabled });
  assert.equal((await monitor.check()).state, 'ONLINE');
  enabled = false;
  assert.equal(monitor.publicStatus.state, 'ONLINE');
  assert.equal(monitor.publicStatus.enabled, false);
});

test('a confirmed send does not overwrite the latest health-check result', async () => {
  const monitor = makeMonitor({});
  await monitor.check();
  const healthResult = monitor.publicStatus.lastResult;
  monitor.recordDelivery({ status: 'sent' });
  assert.equal(monitor.publicStatus.lastResult, healthResult);
});
