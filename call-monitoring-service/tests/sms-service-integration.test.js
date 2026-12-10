import test from 'node:test';
import assert from 'node:assert/strict';
import { ZbsSender } from '../src/zbs/sender.js';
import { CallOrchestrator } from '../src/workflow/call-orchestrator.js';
import { createZbsRuntimeState } from '../src/state/zbs-runtime-state.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const baseConfig = {
  zbsEnabled: true,
  zbsTokenMode: 'sms_service',
  zbsTemplateId: '209639',
  zbsTemplateDataJson: JSON.stringify({
    booking_user_full_name: 'Khach hang', code: '{{lead_code}}', booking_user_phone: '{{phone}}',
  }),
  zbsTimeoutMs: 2000,
  smsServiceUrl: 'https://example.invalid/api/sms/v1/messages',
  smsServiceClientKey: 'example-test-not-secret',
  smsServiceZaloOa: '2840467027793020679',
};
const call = { uniqueid: 'call1', phone: '0348006685', leadCode: 'DC181794', hotline: '0901778008', zbsKey: 'lead:DC181794' };
function ledger() {
  const seen = new Set();
  const entries = [];
  const reserved = [];
  return {
    entries,
    reserved,
    reserve(key) { if (seen.has(key)) return false; seen.add(key); reserved.push(key); return true; },
    mark(key, status, payload) { entries.push({ key, status, payload }); },
  };
}

test('SMS mode: sends one ZBS without OAuth tokens; duplicate is skipped', async () => {
  let calls = 0;
  const log = ledger();
  const zbs = new ZbsSender({ config: baseConfig, ledger: log,
    fetchImpl: async (_url, init) => {
      calls++;
      assert.equal(init.headers.client, 'example-test-not-secret');
      assert.equal(init.headers.access_token, undefined);
      const body = JSON.parse(init.body);
      assert.equal(body.phone, '0348006685');
      assert.equal(body.context.code, 'DC181794');
      assert.equal(body.fallbackTemplate, '');
      return { ok: true, status: 200, json: async () => ({ data: {
        status: 'sent', _id: 'history1', provider: { result: { error: 0, data: { msg_id: 'message1' } } }
      } }) };
    },
  });
  assert.equal((await zbs.sendMissed(call)).status, 'sent');
  assert.equal((await zbs.sendMissed(call)).status, 'duplicate');
  assert.equal(calls, 1);
  assert.equal(log.entries[0].payload.smsHistoryId, 'history1');
});

test('SMS mode: ambiguous HTTP 404 is not automatically retried', async () => {
  let calls = 0;
  const zbs = new ZbsSender({ config: baseConfig, ledger: ledger(),
    fetchImpl: async () => { calls++; return {
      ok: false, status: 404, json: async () => ({ error: { message: '404 Not found' } })
    }; },
  });
  assert.equal((await zbs.sendMissed(call)).status, 'uncertain');
  assert.equal(calls, 1);
});


test('runtime ZBS state persists across restarts and malformed state defaults OFF', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'zbs-runtime-state-'));
  try {
    const file = path.join(root, 'data', 'zbs-runtime-state.json');
    const first = createZbsRuntimeState({ file, defaultEnabled: true });
    assert.equal(first.getEnabled(), true);
    first.setEnabled(false);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).enabled, false);
    assert.equal(createZbsRuntimeState({ file, defaultEnabled: true }).getEnabled(), false);
    writeFileSync(file, '{broken');
    const events = [];
    assert.equal(createZbsRuntimeState({ file, defaultEnabled: true, emit: (...args) => events.push(args) }).getEnabled(), false);
    assert.equal(events[0][0], 'error');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ZBS OFF uses DRY RUN without calling SMS Service or reserving Send Ledger', async () => {
  let calls = 0;
  const log = ledger();
  const zbs = new ZbsSender({ config: baseConfig, ledger: log, fetchImpl: async () => { calls++; throw new Error('must not call'); } });
  zbs.setEnabled(false);
  assert.equal((await zbs.sendMissed(call)).status, 'dry-run');
  assert.equal(calls, 0);
  assert.deepEqual(log.reserved, []);
  assert.equal(zbs.status.dryRuns, 1);
});

test('ZBS OFF does not prevent Lead creation and missed-call recording', async () => {
  let leadCreates = 0;
  let sends = 0;
  const zbs = new ZbsSender({ config: baseConfig, ledger: ledger(), fetchImpl: async () => { sends++; throw new Error('must not call'); } });
  zbs.setEnabled(false);
  const flow = new CallOrchestrator({
    leads: { async getOrCreate() { leadCreates++; return { id: 'lead-1', code: 'DC123' }; } },
    zbs,
  });
  flow.onIncoming(call);
  const result = await flow.onFinished({ ...call, status: 'MISSED' });
  assert.equal(leadCreates, 1);
  assert.equal(flow.status.missed, 1);
  assert.equal(result.status, 'dry-run');
  assert.equal(sends, 0);
});

test('an in-flight SMS Service result is recorded after ZBS is turned OFF', async () => {
  let resolveFetch;
  let calls = 0;
  const log = ledger();
  const zbs = new ZbsSender({ config: baseConfig, ledger: log, fetchImpl: () => {
    calls++;
    return new Promise(resolve => { resolveFetch = resolve; });
  } });
  const pending = zbs.sendMissed(call);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  zbs.setEnabled(false);
  resolveFetch({ ok: true, status: 200, json: async () => ({ data: {
    status: 'sent', _id: 'history-after-toggle', provider: { result: { error: 0, data: { msg_id: 'sent-before-toggle' } } },
  } }) });
  assert.equal((await pending).status, 'sent');
  assert.equal(log.entries.at(-1).status, 'sent');
  assert.equal(calls, 1);
});

test('turning ZBS OFF during direct-send 429 wait prevents retry', async () => {
  let calls = 0;
  const log = ledger();
  const config = { ...baseConfig, zbsTokenMode: 'static', zbsAccessToken: 'test-access-token', zbsRateLimitRetries: 2, zbsUrl: 'https://example.invalid/zbs' };
  const zbs = new ZbsSender({ config, ledger: log, fetchImpl: async () => { calls++; return { ok: false, status: 429, json: async () => ({ error: 429 }) }; } });
  const pending = zbs.sendMissed(call);
  await new Promise(resolve => setTimeout(resolve, 30));
  zbs.setEnabled(false);
  assert.equal((await pending).status, 'rejected');
  assert.equal(calls, 1);
  assert.equal(log.entries.at(-1).payload.reason, 'zbs-disabled-during-retry-wait');
});
