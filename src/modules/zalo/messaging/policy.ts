import { liveZalo } from '../../../config/env';
import { hasTestSendUnlock, isTestUserAllowed } from './test-send-unlock';
export { hasTestSendUnlock } from './test-send-unlock';
import { getLinkedZaloIds } from './outbound-tracking';

// Preserve the existing live switch and per-user 30-minute #test exception.
export function canSendZaloOA(userId: string): boolean {
  const linkedIds = getLinkedZaloIds(userId);
  return liveZalo || (isTestUserAllowed(linkedIds) && linkedIds.some((id) => hasTestSendUnlock(id)));
}
