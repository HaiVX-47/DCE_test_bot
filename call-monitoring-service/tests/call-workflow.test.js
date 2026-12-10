import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeConfig } from '../src/config.js';
import { LeadLedger } from '../src/state/lead-ledger.js';
import { SendLedger } from '../src/state/send-ledger.js';
import { PortalClient, PortalRejectedError } from '../src/leads/portal-client.js';
import { LeadService } from '../src/leads/lead-service.js';
import { CallOrchestrator } from '../src/workflow/call-orchestrator.js';
import { MissedCallMonitor } from '../src/ami/missed-monitor.js';
import { ZbsSender } from '../src/zbs/sender.js';

const phone = '0340000000';
const hotline = '0901778008';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const makeCall = uniqueid => ({ uniqueid, phone, hotline });
const inbound = id => ({ Event:'Newchannel', Context:'from-trunk-sip-test', Exten:hotline,
  Uniqueid:id, CallerIDNum:phone });
const hangup = id => ({ Event:'Hangup', Uniqueid:id });
const answered = id => ({ Event:'Newstate', Uniqueid:id, ChannelStateDesc:'Up' });

function stack({ clock = { ms: Date.parse('2026-11-16T02:00:00Z') }, fetchPortal, fetchZbs } = {}) {
  const path = mkdtempSync(join(tmpdir(), 'call-monitor-'));
  const config = makeConfig({
    AUTO_LEAD_ENABLED:'true', PORTAL_COOKIE_TOKEN:'test.jwt.token',
    ZBS_SEND_ENABLED:'true', ZBS_ACCESS_TOKEN:'mock-access-token', ZBS_TOKEN_MODE:'static',
    ZBS_TEMPLATE_ID:'mock-template-id',
    ZBS_TEMPLATE_DATA_JSON:'{"code":"{{lead_code}}","booking_user_phone":"{{phone}}","booking_user_full_name":"Khach hang"}',
  });
  const ledgerPath = join(path,'lead.jsonl');
  const sendPath = join(path,'send.jsonl');
  const ledger = new LeadLedger(ledgerPath, { now: () => clock.ms });
  const portal = new PortalClient({ config, fetchImpl: fetchPortal });
  const leads = new LeadService({ config, ledger, portal });
  const zbs = new ZbsSender({ config, ledger: new SendLedger(sendPath),
    fetchImpl: fetchZbs || (async () => ({ok:true,status:200,json:async()=>({error:0})})) });
  const flow = new CallOrchestrator({leads,zbs});
  return {path,config,ledgerPath,sendPath,ledger,portal,leads,zbs,flow,clock};
}

function portalSuccess(code) {
  return {ok:true,status:200,json:async () => ({data:{code,_id:`id-${code}`,status:'lead'}})};
}

test('one Lead per phone for 24 hours; a new lead is allowed after the window', async () => {
  let creates = 0;
  const s = stack({fetchPortal:async()=>portalSuccess(`DC${++creates}`)});
  assert.equal((await s.leads.getOrCreate(makeCall('c1'))).code,'DC1');
  s.clock.ms += 60_000;
  assert.equal((await s.leads.getOrCreate(makeCall('c2'))).code,'DC1');
  s.clock.ms += 86_400_000;
  assert.equal((await s.leads.getOrCreate(makeCall('c3'))).code,'DC2');
  assert.equal(creates,2);
});

test('concurrent calls from one caller share one creation request', async () => {
  let creates=0;
  const s=stack({fetchPortal:async()=>{creates++;await delay(20);return portalSuccess('DC123');}});
  const result=await Promise.all([s.leads.getOrCreate(makeCall('a')),s.leads.getOrCreate(makeCall('b'))]);
  assert.equal(creates,1);
  assert.equal(result[0].code,'DC123');
  assert.equal(result[1].code,'DC123');
});

test('restart reuses successful Lead and never repeats Portal create', async () => {
  let creates=0;
  const s=stack({fetchPortal:async()=>{creates++;return portalSuccess('DC901');}});
  await s.leads.getOrCreate(makeCall('original'));
  const restarted=new LeadService({config:s.config,
    ledger:new LeadLedger(s.ledgerPath,{now:()=>s.clock.ms}),portal:s.portal});
  const reused=await restarted.getOrCreate(makeCall('after-restart'));
  assert.equal(reused.code,'DC901');
  assert.equal(reused.status,'reused');
  assert.equal(creates,1);
});

test('ambiguous timeout -> block indefinitely, even after restart/24h; reconcile restores lead', async () => {
  let creates=0;
  const s=stack({fetchPortal:async()=>{creates++;throw new TypeError('socket timeout');}});
  assert.equal((await s.leads.getOrCreate(makeCall('c1'))).status,'uncertain');
  s.clock.ms += 100*86_400_000;
  const ledger=new LeadLedger(s.ledgerPath,{now:()=>s.clock.ms});
  const svc=new LeadService({config:s.config,ledger,portal:s.portal});
  assert.equal((await svc.getOrCreate(makeCall('c2'))).status,'blocked');
  assert.equal(creates,1);
  ledger.reconcileCreated(phone,'DC777');
  assert.equal((await svc.getOrCreate(makeCall('c3'))).code,'DC777');
});

test('crash after reservation -> reserved state blocks duplicate', async () => {
  let creates=0;
  const s=stack({fetchPortal:async()=>{creates++;return portalSuccess('DC88');}});
  assert.equal(s.ledger.reserve(phone,'crashed-call'),true);
  const resumed=new LeadService({config:s.config,
    ledger:new LeadLedger(s.ledgerPath),portal:s.portal});
  assert.equal((await resumed.getOrCreate(makeCall('next-call'))).status,'blocked');
  assert.equal(creates,0);
});

test('definitive HTTP 401 is rejected and does not permanently block future calls', async () => {
  let calls=0;
  const s=stack({fetchPortal:async()=>{calls++;return calls===1?{status:401,ok:false}:portalSuccess('DCA1');}});
  assert.equal((await s.leads.getOrCreate(makeCall('c1'))).status,'rejected');
  assert.equal((await s.leads.getOrCreate(makeCall('c2'))).code,'DCA1');
  assert.equal(calls,2);
});

test('answered call creates Lead immediately but never sends ZBS', async () => {
  let creates=0, sends=0;
  const s=stack({fetchPortal:async()=>{creates++;return portalSuccess('DC101');},
    fetchZbs:async()=>{sends++;return {ok:true,status:200,json:async()=>({error:0})};}});
  const monitor=new MissedCallMonitor({hotline,decisionMs:0,
    onIncoming:c=>s.flow.onIncoming(c), onFinished:c=>s.flow.onFinished(c)});
  monitor.onEvent(inbound('first'));
  await delay(5);
  assert.equal(creates,1);
  monitor.onEvent(answered('first'));
  monitor.onEvent(hangup('first'));
  await delay(20);
  assert.equal(monitor.status.answered,1);
  assert.equal(sends,0);
});

test('answered then missed reuses existing Lead, sends EXACTLY ONCE per Lead and substitutes code', async () => {
  let creates=0, sends=0;
  const captured=[];
  const s=stack({fetchPortal:async()=>{creates++;return portalSuccess('DC202');},
    fetchZbs:async(_url,options)=>{
      sends++;
      captured.push(JSON.parse(options.body));
      return {ok:true,status:200,json:async()=>({error:0,data:{msg_id:'ok'}})};
    }});
  const monitor=new MissedCallMonitor({hotline,decisionMs:0,
    onIncoming:c=>s.flow.onIncoming(c),onFinished:c=>s.flow.onFinished(c)});
  monitor.onEvent(inbound('one'));monitor.onEvent(answered('one'));monitor.onEvent(hangup('one'));
  await delay(25);
  monitor.onEvent(inbound('two'));monitor.onEvent(hangup('two'));
  await delay(25);
  monitor.onEvent(inbound('three'));monitor.onEvent(hangup('three'));
  await delay(25);
  assert.equal(creates,1);
  assert.equal(sends,1);
  assert.deepEqual(captured[0].template_data,{code:'DC202',booking_user_phone:phone,booking_user_full_name:'Khach hang'});
  assert.equal(captured[0].phone,'84340000000');
  assert.equal(monitor.status.missed,2);
  assert.equal(s.flow.status.sent,1);
});

test('duplicate missed calls racing on one Lead send at most one ZBS API request', async () => {
  let sends=0;
  const s=stack({fetchPortal:async()=>portalSuccess('DC303'),
    fetchZbs:async()=>{sends++;await delay(10);return {ok:true,status:200,json:async()=>({error:0})};}});
  s.flow.onIncoming(makeCall('a'));
  s.flow.onIncoming(makeCall('b'));
  await Promise.all([
    s.flow.onFinished({...makeCall('a'),status:'MISSED'}),
    s.flow.onFinished({...makeCall('b'),status:'MISSED'}),
  ]);
  assert.equal(sends,1);
});

test('AMI disconnect during call does not infer missed or send ZBS', async () => {
  let sends=0;
  const s=stack({fetchPortal:async()=>portalSuccess('DC404'),
    fetchZbs:async()=>{sends++;return {ok:true,status:200,json:async()=>({error:0})};}});
  const monitor=new MissedCallMonitor({hotline,decisionMs:0,
    onIncoming:c=>s.flow.onIncoming(c),onFinished:c=>s.flow.onFinished(c)});
  monitor.onEvent(inbound('a'));
  monitor.resetOnDisconnect(); s.flow.onDisconnect();
  await delay(20);
  assert.equal(monitor.status.unknown,1);
  assert.equal(sends,0);
});

test('non-dynamic ZBS code is rejected at startup when LIVE', () => {
  assert.throws(()=>makeConfig({AUTO_LEAD_ENABLED:'true',ZBS_SEND_ENABLED:'true',ZBS_TEMPLATE_ID:'test',ZBS_TEMPLATE_DATA_JSON:'{"code":"DC_OLD"}'}),/code.*lead_code/);
});

test('Portal request matches tested cookie, endpoint and payload contract', async () => {
  let seen;
  const s=stack({fetchPortal:async(url,options)=>{seen={url,options};return portalSuccess('DC555');}});
  await s.leads.getOrCreate(makeCall('a'));
  assert.equal(seen.url,'https://portal.dichung.vn/api/booking/ui/lead/express?_command=create');
  assert.equal(seen.options.headers.Cookie,'token=test.jwt.token');
  const payload=JSON.parse(seen.options.body);
  assert.equal(payload.senderPhone,phone);
  assert.deepEqual(payload.types,['']);
  assert.equal(payload.deliveryTime,undefined);
});

test('unparseable success body blocks duplicate leads, never sends ZBS', async () => {
  let creates=0,sends=0;
  const s=stack({fetchPortal:async()=>{creates++;return {ok:true,status:200,json:async()=>({data:{}})};},
    fetchZbs:async()=>{sends++;return {ok:true,status:200,json:async()=>({error:0})};}});
  s.flow.onIncoming(makeCall('one'));
  assert.equal((await s.flow.onFinished({...makeCall('one'),status:'MISSED'})).status,'no-lead-code');
  s.flow.onIncoming(makeCall('two'));
  assert.equal((await s.flow.onFinished({...makeCall('two'),status:'MISSED'})).status,'no-lead-code');
  assert.equal(creates,1);
  assert.equal(sends,0);
});

test('ZBS guard survives restart; new Lead after 24h gets its own ZBS', async () => {
  let created=0, sent=0;
  const s=stack({fetchPortal:async()=>portalSuccess(`DC${++created}`),
    fetchZbs:async()=>{sent++;return {ok:true,status:200,json:async()=>({error:0})};}});
  s.flow.onIncoming(makeCall('first'));
  await s.flow.onFinished({...makeCall('first'),status:'MISSED'});
  const newerZbs = new ZbsSender({config:s.config,ledger:new SendLedger(s.sendPath),
    fetchImpl:async()=>{sent++;return {ok:true,status:200,json:async()=>({error:0})};}});
  const newerFlow=new CallOrchestrator({leads:new LeadService({config:s.config,
    ledger:new LeadLedger(s.ledgerPath,{now:()=>s.clock.ms}), portal:s.portal}),zbs:newerZbs});
  newerFlow.onIncoming(makeCall('second'));
  await newerFlow.onFinished({...makeCall('second'),status:'MISSED'});
  assert.equal(sent,1);
  s.clock.ms+=86_400_001;
  newerFlow.onIncoming(makeCall('third'));
  await newerFlow.onFinished({...makeCall('third'),status:'MISSED'});
  assert.equal(created,2);
  assert.equal(sent,2);
});
