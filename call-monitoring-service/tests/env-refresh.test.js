import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeConfig, loadDotEnv } from '../src/config.js';
import { readEnvTokens, persistEnvTokenPair } from '../src/zbs/env-token-store.js';
import { ZbsTokenManager } from '../src/zbs/token-manager.js';

function fixture(issued = new Date(Date.now() - 17 * 3_600_000).toISOString()) {
  const dir = mkdtempSync(join(tmpdir(), 'zbs-env-refresh-'));
  const file = join(dir, '.env');
  writeFileSync(file, [
    '# Existing environment settings must be preserved exactly',
    'AMI_SECRET=ami_private_123',
    'PORTAL_COOKIE_TOKEN=jwt_private_456',
    'ZBS_TOKEN_MODE=env_refresh',
    'ZBS_ACCESS_TOKEN=access-1',
    'ZBS_REFRESH_TOKEN=refresh-1',
    `ZBS_ACCESS_TOKEN_ISSUED_AT=${issued}`,
  ].join('\n')+'\n', { mode: 0o600 });
  const config = makeConfig({
    ZBS_TOKEN_MODE: 'env_refresh',
    ZBS_APP_ID: 'test-id',
    ZBS_APP_SECRET: 'test-secret',
    ZBS_ENV_FILE: file,
    ZBS_ACCESS_TOKEN: 'access-1',
    ZBS_REFRESH_TOKEN: 'refresh-1',
    ZBS_ACCESS_TOKEN_ISSUED_AT: issued,
  });
  return { file, config };
}

test('env_refresh: rotate token pair in .env atomically; preserve AMI and Portal configs and restart', async () => {
  const { file, config } = fixture();
  let calls=0;
  const mgr = new ZbsTokenManager({config, fetchImpl: async (url, req) => {
    calls++;
    assert.equal(url, 'https://oauth.zaloapp.com/v4/oa/access_token');
    assert.match(req.body, /grant_type=refresh_token/);
    return {ok:true,status:200,json:async()=>({access_token:'access-2',refresh_token:'refresh-2',expires_in:90000})};
  }});
  await mgr.start();
  assert.equal(calls,0);
  assert.equal(await mgr.getAccessToken(),'access-1');
  mgr.issuedAt = Date.now() - 19*3_600_000;
  assert.equal(await mgr.checkRefresh(), true);
  assert.equal(calls,1);
  assert.equal(await mgr.getAccessToken(),'access-2');
  const contents=readFileSync(file,'utf8');
  assert.match(contents,/^AMI_SECRET=ami_private_123$/m);
  assert.match(contents,/^PORTAL_COOKIE_TOKEN=jwt_private_456$/m);
  assert.match(contents,/^ZBS_ACCESS_TOKEN=access-2$/m);
  assert.match(contents,/^ZBS_REFRESH_TOKEN=refresh-2$/m);
  assert.match(contents,/^ZBS_ACCESS_TOKEN_ISSUED_AT=\d{4}-\d{2}-\d{2}T/m);
  assert.equal(statSync(file).mode & 0o777,0o600);
  await mgr.stop();
  const freshConfigEnv={ ZBS_TOKEN_MODE:'env_refresh', ZBS_ENV_FILE:file, ZBS_APP_ID:'test-id', ZBS_APP_SECRET:'test-secret' };
  loadDotEnv(file,freshConfigEnv);
  const restarted=new ZbsTokenManager({config:makeConfig(freshConfigEnv),fetchImpl:async()=>{throw new Error('unexpected OAuth request on restart');}});
  await restarted.start();
  assert.equal(await restarted.getAccessToken(),'access-2');
  assert.equal(restarted.refreshToken,'refresh-2');
  await restarted.stop();
});

test('env_refresh: invalid unknown issue timestamp fails closed instead of refreshing stale pair', async () => {
  const {file,config}=fixture('');
  const mgr=new ZbsTokenManager({config,fetchImpl:async()=>{throw new Error('must not refresh');}});
  await assert.rejects(mgr.start(),/ZBS_ACCESS_TOKEN_ISSUED_AT/);
  assert.equal(readEnvTokens(file).accessToken,'access-1');
});

test('env_refresh: refuses to mutate .env with duplicate token keys', () => {
  const {file}=fixture();
  writeFileSync(file,readFileSync(file,'utf8')+'ZBS_ACCESS_TOKEN=evil\n');
  assert.throws(()=>persistEnvTokenPair(file,{accessToken:'new',refreshToken:'new-refresh',issuedAt:new Date().toISOString()}),/Trùng biến/);
  assert.match(readFileSync(file,'utf8'),/ZBS_ACCESS_TOKEN=access-1/);
});

test('env_refresh: concurrent refresh requests rotate only once', async () => {
  const {file,config}=fixture();
  let calls=0;
  const manager=new ZbsTokenManager({config,fetchImpl:async()=>{
    calls++;
    await new Promise(r=>setTimeout(r,10));
    return {ok:true,status:200,json:async()=>({access_token:'access-3',refresh_token:'refresh-3'})};
  }});
  await manager.start();
  assert.deepEqual(await Promise.all([manager.refreshNow(),manager.refreshNow(),manager.refreshNow()]),['access-3','access-3','access-3']);
  assert.equal(calls,1);
  assert.equal(readEnvTokens(file).refreshToken,'refresh-3');
  await manager.stop();
});
