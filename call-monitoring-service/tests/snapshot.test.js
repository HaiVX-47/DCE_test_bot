import test from 'node:test';
import assert from 'node:assert/strict';
import { makeConfig } from '../src/config.js';
import { normalizeVietnamPhone } from '../src/utils/phone.js';
import { buildCallTablePayload, makeDateWindow, DCHubClient, todayInVietnam } from '../src/dchub/client.js';
import { CallSnapshot, pickLatestPhones } from '../src/monitor/monitor.js';

const call = (id, src, dt, cnum = src) => ({
  uniqueid: id, src, cnum, calldate: dt,
});
const now = new Date('2026-11-13T02:00:00.000Z');

test('normalize PBX prefix 00 and +84', () => {
  assert.equal(normalizeVietnamPhone('00340000000'), '0340000000');
  assert.equal(normalizeVietnamPhone('+84340000000'), '0340000000');
  assert.throws(() => normalizeVietnamPhone('002838200159'));
});

test('Vietnam date boundaries use +07 correctly', () => {
  assert.equal(todayInVietnam(new Date('2026-11-12T18:30:00Z')), '2026-11-13');
  assert.deepEqual(makeDateWindow({ now, lookbackDays: 30 }), { start: '2026-10-14', end: '2026-11-13' });
});

test('payload restores exact date fields expected by DC Hub', () => {
  const data = buildCallTablePayload({ start: '2026-10-12', end: '2026-11-13', limit: 100 });
  assert.equal(data.offset, 0);
  assert.equal(data.limit, 100);
  assert.equal(data.draw, 1);
  assert.equal(data.calldate_range, '00:00 12/10/2026 - 23:59 13/11/2026');
  assert.equal(data.calldateStartTime, '2026-10-12T00:00:00+07:00');
  assert.equal(data.calldateEndTime, '2026-11-13T23:59:59+07:00');
  assert.equal(data.group, '1');
  assert.equal(data.op_serve, '1');
});

test('explicit date range overrides automatic lookback', () => {
  assert.deepEqual(makeDateWindow({ now, dateFrom: '2025-04-01', dateTo: '2025-04-19' }), { start: '2025-04-01', end: '2025-04-19' });
  assert.throws(() => makeDateWindow({ dateFrom: '2026-11-31', dateTo: '2026-12-01' }), /không hợp lệ/);
  assert.throws(() => makeDateWindow({ dateFrom: '2026-11-15', dateTo: '2026-11-01' }), /trước/);
});

test('DC Hub client sends exactly one POST and returns existing records', async () => {
  const calls = [call('1','00340000000','2026-11-12T10:00:00Z')];
  const inputs = [];
  const client = new DCHubClient({
    cookie: 'session-foo', now: () => now, limit: 100,
    fetchImpl: async (url, options) => {
      inputs.push({ url, options });
      return { status: 200, ok: true, json: async () => ({ meta: { total: 785 }, data: calls }) };
    },
  });
  const result = await client.listRecentCalls();
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].options.method, 'POST');
  assert.equal(inputs[0].options.redirect, 'manual');
  assert.equal(inputs[0].options.headers.cookie, 'session-foo');
  assert.equal(JSON.parse(inputs[0].options.body).calldate_range, '00:00 14/10/2026 - 23:59 13/11/2026');
  assert.equal(result.calls.length, 1);
  assert.equal(result.total, 785);
});

test('10 most recent distinct phones are found from OLD records even without new calls', () => {
  const calls = [
    call('old','00340000000','2026-11-01T03:00:00Z'),
    call('middle','00341234567','2026-11-10T04:00:00Z'),
    call('latest','00340000000','2026-11-12T05:00:00Z'),
    call('invalid','002838200159','2026-11-12T06:00:00Z'),
    call('fallback','1234','2026-11-12T07:00:00Z','00349876543'),
  ];
  const phones = pickLatestPhones(calls, 10);
  assert.deepEqual(phones.map(p => p.phone), ['0349876543','0340000000','0341234567']);
  assert.deepEqual(phones.map(p => p.callId), ['fallback', 'latest', 'middle']);
});

test('read-once snapshot does not call API again on repeated start()', async () => {
  let requests = 0;
  const rows = Array.from({length:11}, (_,i) =>
    call(`${i}`, `0034${String(1000000+i).padStart(7,'0')}`, `2026-11-${String(i+1).padStart(2,'0')}T10:00:00Z`));
  const config = makeConfig({ DCHUB_LIMIT: '100', DCHUB_LATEST_PHONES: '10',
    LIVE_SEND_ENABLED: 'true', ZBS_AUTO_SEND_ENABLED: 'true' });
  assert.equal(config.liveEnabled, false);
  const snapshot = new CallSnapshot({ config, client: { listRecentCalls: async () => {
    requests++;
    return { calls: rows, total: 785, requestLimit: 100, window: {start:'2026-10-14',end:'2026-11-13'} };
  } } });
  await Promise.all([snapshot.start(),snapshot.start()]);
  await snapshot.start();
  assert.equal(requests, 1);
  assert.equal(snapshot.status.requests, 1);
  assert.equal(snapshot.status.latestPhones.length, 10);
  assert.equal(snapshot.status.success, true);
  assert.equal(snapshot.status.finished, true);
});

test('DC Hub zero data is shown explicitly, not hidden behind no-new-call state', async () => {
  const s = new CallSnapshot({ config: makeConfig({}), client: {
    listRecentCalls: async () => ({ calls: [], total: 0, window: {start:'2026-10-14',end:'2026-11-13'} })
  } });
  await s.start();
  assert.equal(s.status.fetchedRecords, 0);
  assert.match(s.status.lastAction, /0 bản ghi/);
});

test('DC Hub auth redirects and HTML pages return diagnostic errors', async () => {
  const cfg = { cookie:'allowed', now:()=>now };
  await assert.rejects(
    new DCHubClient({ ...cfg, fetchImpl: async () => ({status:302,ok:false}) }).listRecentCalls(), /chuyển hướng/
  );
  await assert.rejects(
    new DCHubClient({ ...cfg, fetchImpl: async () => ({status:200,ok:true,json:async () => { throw Error('invalid JSON'); }}) }).listRecentCalls(),
    /không trả JSON/
  );
});

test('no Cookie => error before making request', async () => {
  let called = false;
  const client = new DCHubClient({ cookie:'', fetchImpl:async()=>{called=true;} });
  await assert.rejects(client.listRecentCalls(), /DCHUB_COOKIE/);
  assert.equal(called,false);
});
