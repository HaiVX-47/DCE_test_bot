import fs from 'node:fs';
import { tokenMode } from '../../config/env';
import { tokenState } from './state';
import { sharedTokenStatus } from './shared-token-manager';

function readSharedAccessToken(): string {
  const cacheFile = process.env.ZALO_SHARED_TOKEN_CACHE_FILE?.trim();
  if (!cacheFile) throw new Error('ZALO_SHARED_TOKEN_CACHE_FILE_NOT_CONFIGURED');
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const token = (parsed as { access_token?: unknown }).access_token;
    if (typeof token !== 'string' || !token.trim()) throw new Error();
    return token.trim();
  } catch {
    throw new Error('ZALO_SHARED_ACCESS_TOKEN_UNAVAILABLE');
  }
}

/** Reads the shared Shipbot token afresh on every call when shared mode is enabled. */
export async function getPortalAccessToken(): Promise<string> {
  if (process.env.ZALO_SHARED_TOKEN_CACHE_FILE?.trim()) return readSharedAccessToken();
  if (tokenMode === 'disabled') throw new Error('ZALO_TOKEN_DISABLED');
  if (!tokenState.currentZaloAccessToken) throw new Error('ZALO_ACCESS_TOKEN_UNAVAILABLE');
  return tokenState.currentZaloAccessToken;
}

export function getPortalTokenProviderStatus() {
  const sharedMode = Boolean(process.env.ZALO_SHARED_TOKEN_CACHE_FILE?.trim());
  let available = false;
  if (sharedMode) {
    try { readSharedAccessToken(); available = true; } catch { available = false; }
  } else available = tokenMode !== 'disabled' && Boolean(tokenState.currentZaloAccessToken);
  return {
    owner: sharedMode ? 'SHIPBOT' : 'TEST_BOT',
    available,
    configured: sharedMode || (tokenMode !== 'disabled' && Boolean(tokenState.currentZaloAccessToken)),
    source: sharedMode ? 'SHARED_READ_ONLY_FILE' : 'LOCAL_TOKEN_STATE',
    portalSynced: sharedTokenStatus.portalSaved,
    syncState: sharedTokenStatus.state,
    error: available ? null : sharedMode ? 'ZALO_SHARED_ACCESS_TOKEN_UNAVAILABLE' : 'ZALO_ACCESS_TOKEN_UNAVAILABLE',
  };
}
