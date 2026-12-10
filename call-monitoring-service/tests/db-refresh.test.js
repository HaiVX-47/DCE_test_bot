import test from 'node:test';
import assert from 'node:assert/strict';
import { makeConfig } from '../src/config.js';
import { ZbsDatabaseRefreshManager } from '../src/zbs/db-refresh-token-manager.js';
import { requestOaTokenRefresh } from '../src/zbs/oauth-refresh.js';

function dbMock(row) {
  const state = { row: { ...row }, lock: false, updates: [], rollbacks: 0, fetchCount: 0, closed: 0 };
  const query = async (sql, params) => {
    if (sql.startsWith('SELECT ')) {
      assert.equal(params[0], 'zalo_missed_call');
      return { rows: [{ ...state.row }] };
    }
    if (sql.startsWith('UPDATE ')) {
      assert.match(sql, /WHERE id = \$1/);
      assert.equal(params[0], 'zalo_missed_call');
      state.row.access_token = params[1];
      state.row.refresh_token = params[2];
      state.row.updated_at = new Date().toISOString();
      state.updates.push(params.slice());
      return { rowCount: 1 };
    }
    if (sql === 'ROLLBACK') state.rollbacks++;
    return { rows: [] };
  };
  const pool = {
    query,
    connect: async () => ({ query, release() {} }),
    end: async () => {state.closed++},
  };
  return { pool, state };
}
function config(overrides={}) {
  return makeConfig({
    ZBS_TOKEN_MODE:'db_refresh',
    ZBS_APP_ID:'app-hotline-only',
    ZBS_APP_SECRET:'secret-hotline-only',
    ZBS_SHARED_DATABASE_URL:'postgresql://fake/shipbot',
    ZBS_TOKEN_DB_ROW_ID:'zalo_missed_call',
    ...overrides,
  });
}
const fresh = n => ({access_token:`new-${n}`,refresh_token:`refresh-${n}`,expires_in:'90000'});

test('OAuth helper passes App ID, secret and refresh token via correct HTTP fields', async () => {
  const r=await requestOaTokenRefresh({appId:'123',appSecret:'private',refreshToken:'old',fetchImpl:async(url,opts)=>{
    assert.equal(url,'https://oauth.zaloapp.com/v4/oa/access_token');
    assert.equal(opts.method,'POST');
    assert.equal(opts.headers.secret_key,'private');
    const params=new URLSearchParams(opts.body);
    assert.equal(params.get('app_id'),'123');
    assert.equal(params.get('refresh_token'),'old');
    assert.equal(params.get('grant_type'),'refresh_token');
    return {ok:true,status:200,json:async()=>fresh('oauth')};
  }});
  assert.deepEqual(r,{accessToken:'new-oauth',refreshToken:'refresh-oauth',expiresIn:90000});
});

test('new app refreshes only own db row after 18h and rotates both tokens', async () => {
  const db = dbMock({access_token:'old',refresh_token:'old-r',updated_at:new Date(Date.now()-19*3600_000)});
  let requests=0;
  const manager=new ZbsDatabaseRefreshManager({config:config(),pgPoolFactory:()=>db.pool,fetchImpl:async()=>{
    requests++; return {ok:true,status:200,json:async()=>fresh(1)};
  }});
  await manager.start();
  assert.equal(requests,1);
  assert.equal(await manager.getAccessToken(),'new-1');
  assert.deepEqual(db.state.updates,[['zalo_missed_call','new-1','refresh-1']]);
  assert.equal(manager.status.rowId,'zalo_missed_call');
  await manager.stop();
  assert.equal(db.state.closed,1);
});

test('no OAuth refresh for a token younger than 18h', async () => {
  const db=dbMock({access_token:'a',refresh_token:'r',updated_at:new Date()});
  const manager=new ZbsDatabaseRefreshManager({config:config(),pgPoolFactory:()=>db.pool,fetchImpl:async()=>{throw Error('Unexpected OAuth call')}});
  await manager.start();
  assert.equal(await manager.getAccessToken(),'a');
  assert.equal(db.state.updates.length,0);
  await manager.stop();
});

test('explicit auth rejection refreshes once; concurrent calls share the result', async () => {
  const db=dbMock({access_token:'a',refresh_token:'r',updated_at:new Date()});
  let count=0;
  const manager=new ZbsDatabaseRefreshManager({config:config(),pgPoolFactory:()=>db.pool,fetchImpl:async()=>{
    count++; await new Promise(r=>setTimeout(r,10));
    return {ok:true,status:200,json:async()=>fresh(2)};
  }});
  await manager.start();
  const [a,b]=await Promise.all([manager.onAuthRejected('a'),manager.onAuthRejected('a')]);
  assert.equal(a,'new-2');assert.equal(b,'new-2');
  assert.equal(count,1);
  assert.equal(await manager.onAuthRejected('a'),'new-2');
  assert.equal(count,1);
  await manager.stop();
});

test('app cannot use DCE_shipbot default row for db_refresh', async () => {
  const m=new ZbsDatabaseRefreshManager({config:config({ZBS_TOKEN_DB_ROW_ID:'default'})});
  await assert.rejects(m.start(),/khác default/);
});

test('database row must be pre-inserted; never silently creates or overwrites default row',async()=>{
  const db=dbMock({});
  const m=new ZbsDatabaseRefreshManager({config:config(),pgPoolFactory:()=>db.pool});
  await assert.rejects(m.start(),/Thiếu cặp token/);
  assert.equal(db.state.updates.length,0);
});

test('failed OAuth leaves the database pair unchanged', async()=>{
  const db=dbMock({access_token:'old',refresh_token:'old-r',updated_at:new Date(Date.now()-19*3600_000)});
  const m=new ZbsDatabaseRefreshManager({config:config(),pgPoolFactory:()=>db.pool,fetchImpl:async()=>({ok:false,status:401,json:async()=>({error:-1})})});
  await m.start();
  assert.equal(db.state.row.access_token,'old');
  assert.equal(db.state.row.refresh_token,'old-r');
  assert.equal(db.state.rollbacks,1);
  await m.stop();
});
