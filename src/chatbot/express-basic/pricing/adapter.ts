import type { ShippingInfo } from '../../../shared/types';
import { normalizeFormWeight, validDimensions, validQuantity } from '../../../modules/forms/express/validator';
import type { ExpressFormInput } from '../../../modules/forms/express/types';

export type PricingAdapterResult =
  | { ok: true; shippingInfo: ShippingInfo }
  | { ok: false; reason: string };

const toKg = (weight: number | null, unit: string): number | null =>
  weight === null ? null : normalizeFormWeight(weight, unit);

/**
 * The legacy engine accepts per-item weights but only one shared dimensions
 * tuple. Refuse layouts whose volumetric weight cannot be represented exactly.
 */
export function adaptExpressDraftToPricing(draft: ExpressFormInput): PricingAdapterResult {
  const items = draft.items;
  if (!items.length) return { ok: false, reason: 'NO_CARGO_ITEMS' };
  if (items.some((item) => !validQuantity(item.quantity))) return { ok: false, reason: 'INVALID_ITEM_QUANTITY' };
  const hasRepeatedDimensions = items.some((item) => item.quantity! > 1 && item.dimensions !== null);
  if (hasRepeatedDimensions) return { ok: false, reason: 'LEGACY_ENGINE_CANNOT_REPRESENT_MULTIPLE_PACKAGE_DIMENSIONS' };
  const weighted = items.map((item) => {
    const unitWeight = toKg(item.weight, item.weightUnit);
    return unitWeight === null ? null : unitWeight * item.quantity!;
  });
  if (weighted.some((weight) => weight !== null && (!Number.isFinite(weight) || weight <= 0))) {
    return { ok: false, reason: 'INVALID_NORMALIZED_WEIGHT' };
  }
  const hasAnyDimensions = items.some((item) => item.dimensions !== null);
  if (hasAnyDimensions && items.length > 1) {
    return { ok: false, reason: 'LEGACY_ENGINE_SUPPORTS_ONE_SHARED_DIMENSIONS_TUPLE' };
  }
  if (items.length > 1 && weighted.some((weight) => weight === null)) {
    return { ok: false, reason: 'LEGACY_ENGINE_REQUIRES_WEIGHT_FOR_EACH_ITEM' };
  }

  const normalizedItems = items.map((item, index) => ({
    name: item.name,
    weight: weighted[index] === null ? '' : `${weighted[index]} kg`,
    weightKg: weighted[index] ?? 0,
  }));
  const onlyItem = items.length === 1 ? items[0] : null;
  const dimensions = onlyItem?.dimensions && validDimensions(onlyItem.dimensions)
    ? {
      length: onlyItem.dimensions.length,
      width: onlyItem.dimensions.width,
      height: onlyItem.dimensions.height,
      raw: `${onlyItem.dimensions.length} x ${onlyItem.dimensions.width} x ${onlyItem.dimensions.height} cm`,
    }
    : { length: null, width: null, height: null, raw: '' };
  const totalWeight = weighted.every((weight): weight is number => weight !== null)
    ? Math.round(weighted.reduce((sum, weight) => sum + weight, 0) * 1_000_000) / 1_000_000
    : null;

  const shippingInfo: ShippingInfo = {
    sender: { address: draft.pickup.trim() },
    receiver: { address: draft.destination.trim() },
    cargo: {
      items: totalWeight !== null ? normalizedItems : [],
      name: items.map((item) => item.name).join(', '),
      weight: totalWeight === null ? '' : `${totalWeight} kg`,
      weightKg: totalWeight,
      dimensions,
      category: '',
      specialNotes: draft.notes.trim(),
    },
    deliveryTime: draft.deliveryTime.trim(),
    missingFields: [],
    missingKeys: [],
    completionRate: 100,
    isComplete: true,
  };

  if (items.length === 1 && weighted[0] === null && !dimensions.length) {
    return { ok: false, reason: 'NO_PRICEABLE_WEIGHT_OR_DIMENSIONS' };
  }
  return { ok: true, shippingInfo };
}
