import { timingSafeEqual } from 'node:crypto';
import { liveZalo, tokenMode, databaseEnabled } from '../config/env';
import { runtime } from '../config/runtime';

export function constantTimeEquals(a: string, b: string): boolean {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}

export function validateConfiguration() {
  if (!['disabled', 'access_only', 'local_owner'].includes(tokenMode)) {
    throw new Error('Unknown runtime.zalo.tokenMode');
  }
  if (liveZalo && tokenMode === 'disabled') {
    console.warn('[Config] Zalo token provider is disabled while live sending is enabled.');
  }
  if (databaseEnabled) {
    const url = new URL(process.env.DATABASE_URL || '');
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
      throw new Error('Invalid DATABASE_URL');
    }
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !runtime.database.allowRemote) {
      throw new Error('Remote DB disabled; use dedicated local development DB');
    }
  }
}
