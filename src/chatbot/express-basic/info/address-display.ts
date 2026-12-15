import type { ExpressFormInput } from '../../../modules/forms/express/types';

export function formatAddressForCustomer(
  draft: ExpressFormInput,
  field: 'pickup' | 'destination',
): string {
  const raw = draft[field]?.trim() || '';
  const resolution = draft.addressResolution?.[field];
  const validResolution = resolution?.rawAddress.trim() === raw
    && resolution.status === 'RESOLVED';
  if (validResolution) {
    const normalized = resolution.normalizedAddress?.trim();
    if (normalized && normalized !== raw) return normalized;
    if (resolution.city && /^https?:\/\//iu.test(raw)) return `${raw} (${resolution.city})`;
  }
  return raw;
}
