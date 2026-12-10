import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeConfig } from '../src/config.js';
import { ZbsTokenManager } from '../src/zbs/token-manager.js';
import { ZbsSender } from '../src/zbs/sender.js';
import { SendLedger } from '../src/state/send-ledger.js';

const temp = () => mkdtempSync(join(tmpdir(), 'zbs-tokens-'));

function setup(overrides = {}) {
  const folder = temp();
  return makeConfig({
    ZBS_TOKEN_MODE: 'local_refresh',
    ZBS_APP_ID: 'example-app',
    ZBS_APP_SECRET: 'example-secret',
    ZBS_ACCESS_TOKEN: 'old-access',
    ZBS_REFRESH_TOKEN: 'old-refresh',
    ZBS_TOKEN_CACHE_FILE: join(folder, 'current.json'),
    ZBS_ACCESS_TOKEN_ISSUED_AT: new Date(Date.now() - 17 * 3_600_000).toISOString(),
    ...overrides,
  });
}

test('DCE cadence: local_refresh checks every 30 min, triggers at age>=18h', async () => {
  const config = setup();
  let calls = 0;
  const manager = new ZbsTokenManager({ config, fetchImpl: async () => {
    calls++;
    return { ok:true, status:200, json: async () => ({ access_token:'new-access',refresh_token:'new-refresh',expires_in:90000 }) };
  }});
  await manager.start();
  assert.equal(manager.status.checkMinutes, 30);
  assert.equal(manager.status.refreshAfterHours, 18);
  assert.equal(calls,0);
  assert.equal(await manager.getAccessToken(),'old-access');
  manager.issuedAt = Date.now() - 18*3_600_000 - 1000;
  assert.equal(await manager.checkRefresh(),true);
  assert.equal(calls,1);
  assert.equal(await manager.getAccessToken(),'new-access');
  const stored=JSON.parse(readFileSync(config.zbsTokenCacheFile,'utf8'));
  assert.equal(stored.refresh_token,'new-refresh');
  assert.equal(stored.access_token,'new-access');
  assert.ok(manager.status.lastRefreshAt);
  await manager.stop();
});

test('concurrent refresh requests use same rotated token pair exactly once', async () => {
  const config = setup();
  let calls = 0;
  const manager = new ZbsTokenManager({config, fetchImpl: async () => {
    calls++;
    await new Promise(r=>setTimeout(r,10));
    return {ok:true,status:200,json:async()=>({access_token:'token-v2',refresh_token:'refresh-v2'})};
  }});
  await manager.start();
  const results=await Promise.all([manager.refreshNow(),manager.refreshNow(),manager.refreshNow()]);
  assert.deepEqual(results,['token-v2','token-v2','token-v2']);
  assert.equal(calls,1);
  assert.equal(await manager.onAuthRejected('old-access'),'token-v2');
  assert.equal(calls,1);
  await manager.stop();
});

test('local_refresh restores token cache instead of old .env values across restarts', async () => {
  const config=setup();
  const manager=new ZbsTokenManager({config,fetchImpl:async()=>({ok:true,status:200,json:async()=>({access_token:'new-access',refresh_token:'new-refresh'})})});
  await manager.start();
  await manager.refreshNow();
  await manager.stop();
  const restarted=new ZbsTokenManager({config,fetchImpl:async()=>{throw Error('unexpected refresh');}});
  await restarted.start();
  assert.equal(await restarted.getAccessToken(),'new-access');
  assert.equal(restarted.refreshToken,'new-refresh');
  await restarted.stop();
});

test('shipbot_db only reads the current PostgreSQL token; NEVER refreshes OAuth', async () => {
  let dbToken='dce-token-1';
  let dbQueries=0;
  let closes=0;
  const config=makeConfig({ ZBS_TOKEN_MODE:'shipbot_db', ZBS_SHARED_DATABASE_URL:'postgresql://ignored/example' });
  const manager=new ZbsTokenManager({config,pgPoolFactory:()=>({
    query:async(q)=>{assert.match(q,/FROM zalo_auth/);dbQueries++;return {rows:[{access_token:dbToken}]};},
    end:async()=>{closes++;},
  }),fetchImpl:async()=>{throw Error('Must not call OAuth!');}});
  await manager.start();
  assert.equal(await manager.getAccessToken(),'dce-token-1');
  assert.equal(await manager.onAuthRejected('dce-token-1'),null);
  dbToken='dce-token-2';
  assert.equal(await manager.onAuthRejected('dce-token-1'),'dce-token-2');
  assert.equal(await manager.getAccessToken(),'dce-token-2');
  assert.equal(dbQueries,5);
  await manager.stop();
  assert.equal(closes,1);
});

test('ZBS sender uses new token after definite API auth rejection without duplicate tracking ids', async () => {
  const config=makeConfig({ZBS_SEND_ENABLED:'true',ZBS_ACCESS_TOKEN:'t1',ZBS_TEMPLATE_ID:'665046'});
  let token='t1';
  let refreshes=0;
  const ids=[];
  const ledger=new SendLedger(join(temp(),'send-ledger.jsonl'));
  const sender=new ZbsSender({config,ledger,tokenManager:{
    getAccessToken:async()=>token,
    onAuthRejected:async()=>{refreshes++;token='t2';return token;},
  },fetchImpl:async(_url,opts)=>{
    ids.push(JSON.parse(opts.body).tracking_id);
    return opts.headers.access_token==='t1'
      ? {ok:false,status:401,json:async()=>({error:-216,message:'Access token invalid'})}
      : {ok:true,status:200,json:async()=>({error:0,data:{msg_id:'success'}})};
  }});
  const call={uniqueid:'unique-c1',phone:'0340000000',hotline:'0901778008'};
  const result=await sender.sendMissed(call);
  assert.equal(result.status,'sent');
  assert.equal(refreshes,1);
  assert.equal(ids.length,2);
  assert.equal(ids[0],ids[1]);
  assert.equal((await sender.sendMissed(call)).status,'duplicate');
});

test('static token mode preserves current running ZBS behavior', async () => {
  const config=makeConfig({ZBS_ACCESS_TOKEN:'manual-static'});
  const manager=new ZbsTokenManager({config,fetchImpl:async()=>{throw Error('must not refresh');}});
  await manager.start();
  assert.equal(await manager.getAccessToken(),'manual-static');
  assert.equal(await manager.onAuthRejected('manual-static'),null);
  await manager.stop();
});
