import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AmiFramer } from '../src/ami/protocol.js';
import { MissedCallMonitor } from '../src/ami/missed-monitor.js';
import { SendLedger } from '../src/state/send-ledger.js';
import { ZbsSender, toZbsPhone, trackingIdFor } from '../src/zbs/sender.js';
import { makeConfig } from '../src/config.js';

const root = '1794587346.3478773';
function newChannel(id = root, exten = '0901778008', phone = '0340000000') {
  return { Event:'Newchannel', Context:'from-trunk-sip-trunktoMobi_0899556566',
    Exten:exten, Uniqueid:id, CallerIDNum:phone, ChannelStateDesc:'Down' };
}
const ring = { Event:'Newstate', Uniqueid:root, ChannelStateDesc:'Ring' };
const up = { Event:'Newstate', Uniqueid:root, ChannelStateDesc:'Up' };
const hangup = { Event:'Hangup', Uniqueid:root, Exten:'h', ChannelStateDesc:'Ring', Cause:'16' };
const delay = ms => new Promise(r => setTimeout(r, ms));

test('AMI stream parses fragmented response and call event', () => {
  const list = [];
  const framer = new AmiFramer(m => list.push(m));
  framer.push('Asterisk Call Manager/2.7.0\r\nResponse: Succ');
  framer.push('ess\r\nMessage: Authentication accepted\r\n\r\nEvent: Newchannel\r\nUniqueid: 123');
  framer.push('\r\n\r\n');
  assert.equal(list[0].Response,'Success');
  assert.equal(list[0].Message,'Authentication accepted');
  assert.equal(list[1].Event,'Newchannel');
});

test('Only missed inbound hotline produces action; h extension on Hangup is fine', async () => {
  const missed = [];
  const monitor = new MissedCallMonitor({ hotline:'0901778008', decisionMs:0,
    onMissed: call => missed.push(call) });
  monitor.onEvent(newChannel());
  monitor.onEvent(ring);
  monitor.onEvent(hangup);
  await delay(15);
  assert.equal(missed.length,1);
  assert.equal(missed[0].phone,'0340000000');
  assert.equal(monitor.status.missed,1);
  assert.equal(monitor.status.answered,0);
  monitor.onEvent(hangup);
  await delay(5);
  assert.equal(missed.length,1);
});

test('Human answer via Newstate Up never sends ZBS', async () => {
  const missed = [];
  const monitor = new MissedCallMonitor({ hotline:'0901778008', decisionMs:0,
    onMissed: c=>missed.push(c) });
  monitor.onEvent(newChannel());
  monitor.onEvent(up);
  monitor.onEvent(hangup);
  await delay(10);
  assert.equal(missed.length,0);
  assert.equal(monitor.status.answered,1);
});

test('Human answer via old AMI Dial/SubEvent=End never sends', async () => {
  const missed = [];
  const monitor = new MissedCallMonitor({ hotline:'0901778008', decisionMs:0,
    onMissed: c=>missed.push(c) });
  monitor.onEvent(newChannel());
  monitor.onEvent({ Event:'Dial', SubEvent:'End', SrcUniqueID:root, DialStatus:'ANSWER' });
  monitor.onEvent(hangup);
  await delay(10);
  assert.equal(missed.length,0);
  assert.equal(monitor.status.answered,1);
});

test('Wrong hotline / invalid phone / disconnected call do not send', async () => {
  const missed = [];
  const monitor = new MissedCallMonitor({ hotline:'0901778008', decisionMs:0,
    onMissed: c=>missed.push(c) });
  monitor.onEvent(newChannel(root,'0900000000'));
  monitor.onEvent(hangup);
  monitor.onEvent(newChannel(root,'0901778008','anonymous'));
  monitor.onEvent(hangup);
  await delay(10);
  assert.equal(missed.length,0);
  assert.equal(monitor.status.unknown,1);
  const again = new MissedCallMonitor({ hotline:'0901778008', decisionMs:1,
    onMissed: c=>missed.push(c) });
  again.onEvent(newChannel());
  again.onEvent(hangup);
  again.resetOnDisconnect();
  await delay(10);
  assert.equal(missed.length,0);
});

test('ZBS sender formats 84 phone, approved payload, tracking_id; persistent no duplicates', async () => {
  const dataDir = mkdtempSync(join(tmpdir(),'zbs-ami-test-'));
  const ledgerPath = join(dataDir, 'ledger.jsonl');
  const ledger = new SendLedger(ledgerPath);
  const config = makeConfig({ ZBS_SEND_ENABLED:'true', ZBS_ACCESS_TOKEN:'private-token',
    ZBS_TEMPLATE_ID:'665046', ZBS_TEMPLATE_DATA_JSON:'{"name":"{{phone}}"}' });
  let calls = 0;
  const sender = new ZbsSender({ config, ledger, fetchImpl: async (url, opts) => {
    calls++;
    assert.equal(url,'https://business.openapi.zalo.me/message/template');
    assert.equal(opts.headers.access_token,'private-token');
    const body = JSON.parse(opts.body);
    assert.equal(body.phone,'84340000000');
    assert.equal(body.template_id,'665046');
    assert.deepEqual(body.template_data,{name:'0340000000'});
    assert.match(body.tracking_id,/^mc_[a-f0-9]{32}$/);
    return { ok:true, status:200, json:async()=>({ error:0, message:'Success', data:{msg_id:'id'}}) };
  }});
  const call = { phone:'0340000000', uniqueid:root, hotline:'0901778008' };
  assert.equal((await sender.sendMissed(call)).status,'sent');
  assert.equal((await sender.sendMissed(call)).status,'duplicate');
  const second = new ZbsSender({ config, ledger:new SendLedger(ledgerPath), fetchImpl: async()=>{calls++;} });
  assert.equal((await second.sendMissed(call)).status,'duplicate');
  assert.equal(calls,1);
  assert.match(readFileSync(ledgerPath,'utf8'),/"status":"sent"/);
  assert.doesNotMatch(readFileSync(ledgerPath,'utf8'),/private-token/);
});

test('Dry run does not call API or reserve ledger entries', async () => {
  const ledgerPath = join(mkdtempSync(join(tmpdir(),'zbs-dry-')),'ledger.jsonl');
  const c = makeConfig({ ZBS_SEND_ENABLED:'false' });
  const sender = new ZbsSender({ config:c, ledger:new SendLedger(ledgerPath),
    fetchImpl:async()=>{throw Error('NOT ALLOWED');} });
  assert.equal((await sender.sendMissed({ phone:'0340000000',uniqueid:root,hotline:'0901778008' })).status,'dry-run');
  assert.equal(sender.status.dryRuns,1);
});

test('ZBS API error=nonzero is never reported as success', async () => {
  const ledger = new SendLedger(join(mkdtempSync(join(tmpdir(),'zbs-error-')),'ledger.jsonl'));
  const config = makeConfig({ ZBS_SEND_ENABLED:'true', ZBS_ACCESS_TOKEN:'x', ZBS_TEMPLATE_ID:'665046' });
  const sender = new ZbsSender({config,ledger,fetchImpl:async()=>({ok:true,status:200,json:async()=>({error:-123,message:'rejected'})})});
  const res = await sender.sendMissed({ phone:'0340000000',uniqueid:root,hotline:'0901778008' });
  assert.equal(res.status,'rejected');
  assert.equal(sender.status.sent,0);
});

test('phone normalization and stable tracking identifiers', () => {
  assert.equal(toZbsPhone('0340000000'),'84340000000');
  assert.equal(toZbsPhone('+84340000000'),'84340000000');
  assert.equal(trackingIdFor(root,'0340000000'),trackingIdFor(root,'0340000000'));
  assert.notEqual(trackingIdFor('different','0340000000'),trackingIdFor(root,'0340000000'));
});

test('Explicit ZBS HTTP 429 is retried; other responses are not blindly retried', async () => {
  const ledger = new SendLedger(join(mkdtempSync(join(tmpdir(),'zbs-429-')),'ledger.jsonl'));
  const config = makeConfig({ ZBS_SEND_ENABLED:'true', ZBS_ACCESS_TOKEN:'x',
    ZBS_TEMPLATE_ID:'665046', ZBS_429_RETRIES:'1' });
  let requests = 0;
  const sender = new ZbsSender({config,ledger,fetchImpl: async () => {
    requests++;
    if (requests === 1) return {status:429,ok:false,json:async()=>({error:-1,message:'rate limited'})};
    return {status:200,ok:true,json:async()=>({error:0,message:'Success'})};
  }});
  const res = await sender.sendMissed({phone:'0340000000',uniqueid:root,hotline:'0901778008'});
  assert.equal(res.status,'sent');
  assert.equal(requests,2);
});
