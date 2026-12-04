import { liveZalo } from '../../../config/env';
import { hasTestSendUnlock } from './test-send-unlock';
export { hasTestSendUnlock } from './test-send-unlock';

// Preserve the existing live switch and per-user 30-minute #test exception.
export function canSendZaloOA(userId: string): boolean {
  return liveZalo || hasTestSendUnlock(userId);
}
