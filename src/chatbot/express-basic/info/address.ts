import { safeDetail } from '../../chains/trace';
import type { AITraceStep } from '../../../shared/types';
import { expandMapsUrl } from '../../../shared/data/googleMapsLinks';
import {
  extractGoogleMapsMetadata,
  parseGoogleMapsLocation,
  resolveProvinceFromAddress,
} from '../../../shared/data/vnAdministrative';
import type {
  ExpressAddressResolutionState,
  ExpressFormInput,
  FormValidationIssue,
} from '../../../modules/forms/express/types';

export type ExpressAddressField = 'pickup' | 'destination';
export type ExpressAddressSource = 'CHAT' | 'FORM';

export interface ExpressAddressResolution {
  field: ExpressAddressField;
  state: ExpressAddressResolutionState;
  /** Always the trimmed customer-provided address, never an inferred replacement. */
  valueToSave: string | null;
  traceSteps: AITraceStep[];
  geminiCalls: 0;
  tokenUsage: { promptTokenCount: 0; candidatesTokenCount: 0; totalTokenCount: 0 };
}

const MAPS_HOSTS = new Set([
  'maps.app.goo.gl', 'goo.gl', 'maps.google.com', 'google.com', 'www.google.com',
  'maps.google.com.vn', 'google.com.vn', 'www.google.com.vn',
]);
const isUrl = (value: string) => /^https?:\/\//iu.test(value);
const isCoordinate = (value: string) => /^(?:loc:)?\s*-?\d{1,2}\.\d{3,8}\s*,\s*-?\d{1,3}\.\d{3,8}\s*$/iu.test(value);

function allowedMapsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !MAPS_HOSTS.has(url.hostname.toLowerCase())) return false;
    return ['maps.app.goo.gl', 'goo.gl'].includes(url.hostname.toLowerCase())
      ? url.pathname.length > 1
      : url.pathname.toLowerCase().startsWith('/maps');
  } catch {
    return false;
  }
}

function issueFor(field: ExpressAddressField, code: string): FormValidationIssue {
  const label = field === 'pickup' ? 'điểm lấy hàng' : 'điểm giao hàng';
  return {
    field,
    code,
    message: code === 'ADDRESS_URL_NOT_ALLOWED'
      ? 'Vui lòng gửi link Google Maps hợp lệ hoặc nhập địa chỉ bằng chữ.'
      : `Em đã ghi nhận địa chỉ. Anh/chị vui lòng bổ sung tỉnh/thành phố của ${label} để em tính giá ạ.`,
  };
}

function provinceFromMapText(text: string): string | null {
  return resolveProvinceFromAddress(text).city;
}

/**
 * Express Basic address handling preserves what the customer entered and
 * resolves only the city needed by Pricing Engine. It never geocodes a street,
 * adds administrative levels, or calls Gemini for address normalization.
 */
export async function resolveExpressBasicAddress(
  _currentDraft: ExpressFormInput,
  field: ExpressAddressField,
  rawAddress: string,
  source: ExpressAddressSource,
  _call?: unknown,
  shouldContinue?: () => Promise<boolean> | boolean,
): Promise<ExpressAddressResolution> {
  const started = Date.now();
  const value = rawAddress.trim();
  let addressToStore = value;
  const inputType = isUrl(value) ? 'GOOGLE_MAPS_URL' : isCoordinate(value) ? 'COORDINATES' : 'TEXT';
  const traceSteps: AITraceStep[] = [{
    node: 'address_resolution_start', status: 'info', reason: 'ADDRESS_COLLECTED',
    detail: safeDetail({ source, field, inputType, rawAddress: value }),
  }];

  let city: string | null = null;
  let resolutionSource = 'CUSTOMER_TEXT';
  let issueCode: string | null = null;
  let mapsTrace: Record<string, unknown> | null = null;

  if (!value) {
    issueCode = 'REQUIRED';
  } else if (value.length > 2_000) {
    issueCode = 'VALUE_TOO_LONG';
  } else if (isUrl(value)) {
    if (!allowedMapsUrl(value)) {
      issueCode = 'ADDRESS_URL_NOT_ALLOWED';
      resolutionSource = 'UNRESOLVED';
    } else {
      try {
        const expanded = await expandMapsUrl(value);
        const finalUrl = expanded?.url.href || value;
        const parsed = parseGoogleMapsLocation(finalUrl);
        const metadata = extractGoogleMapsMetadata(finalUrl);
        mapsTrace = {
          finalUrl,
          followedUrls: expanded?.followed || [value],
          parserMatched: Boolean(parsed || metadata.placeName),
          parsedPlace: parsed?.address || null,
          metadata,
        };
        const placeCity = provinceFromMapText(parsed?.address || metadata.placeName || '');
        // A selected place/query coordinate is useful geographic evidence. A
        // viewport center is not, because it may only represent the map view.
        const areaCity = metadata.coordinateSource === 'PLACE' || metadata.coordinateSource === 'QUERY'
          ? provinceFromMapText(metadata.areaHint || '')
          : null;
        city = placeCity || areaCity;
        resolutionSource = city ? 'GOOGLE_MAPS_LOCAL_DATA' : 'GOOGLE_MAPS_UNRESOLVED';
        if (!city) issueCode = 'PROVINCE_REQUIRED';
      } catch {
        // Keep the original URL; a failed/unsupported expansion only means we
        // cannot determine the city yet.
        issueCode = 'PROVINCE_REQUIRED';
        resolutionSource = 'GOOGLE_MAPS_UNRESOLVED';
      }
    }
  } else {
    const direct = resolveProvinceFromAddress(value);
    city = direct.city;
    resolutionSource = direct.source;
    if (!city && isCoordinate(value)) {
      const metadata = extractGoogleMapsMetadata(value);
      if (metadata.coordinateSource === 'QUERY') city = provinceFromMapText(metadata.areaHint || '');
      if (city) resolutionSource = 'GOOGLE_MAPS_LOCAL_DATA';
    }
    if (!city) issueCode = 'PROVINCE_REQUIRED';
  }

  // If the customer answers a city clarification with only the city name,
  // preserve an already-collected street/Maps address when it has no city or
  // already points to this same city. The city remains stored separately.
  if (city && !isUrl(value) && !isCoordinate(value)) {
    const normalizedValue = value.replace(/\s+/gu, ' ').trim().toLocaleLowerCase('vi-VN');
    const normalizedCity = city.replace(/\s+/gu, ' ').trim().toLocaleLowerCase('vi-VN');
    const previousAddress = _currentDraft[field].trim();
    const previousCity = resolveProvinceFromAddress(previousAddress).city;
    if (previousAddress && normalizedValue === normalizedCity && (!previousCity || previousCity === city)) {
      addressToStore = previousAddress;
      resolutionSource = 'CUSTOMER_PROVIDED_CITY_FOR_EXISTING_ADDRESS';
    }
  }

  if (shouldContinue && !await shouldContinue()) {
    issueCode = 'AUTOMATION_PAUSED_ADDRESS_REVIEW';
    city = null;
    resolutionSource = 'AUTOMATION_PAUSED';
  }

  const issue = issueCode && issueCode !== 'REQUIRED' && issueCode !== 'VALUE_TOO_LONG'
    ? issueFor(field, issueCode)
    : issueCode
      ? { field, code: issueCode, message: issueCode === 'VALUE_TOO_LONG' ? 'Địa chỉ không được dài quá 2.000 ký tự.' : `Vui lòng nhập ${field === 'pickup' ? 'địa chỉ lấy hàng' : 'địa chỉ giao hàng'}.` }
      : undefined;
  const state: ExpressAddressResolutionState = {
    rawAddress: addressToStore,
    normalizedAddress: addressToStore || null,
    city,
    status: city ? 'RESOLVED' : 'UNRESOLVED',
    source: resolutionSource,
    reason: city ? 'PROVINCE_READY' : issueCode || 'PROVINCE_REQUIRED',
    ...(issue ? { issue } : {}),
  };

  if (inputType === 'GOOGLE_MAPS_URL' || inputType === 'COORDINATES') {
    traceSteps.push({
      node: 'google_maps_parsing',
      status: city ? 'ok' : 'info',
      reason: city ? 'PROVINCE_RESOLVED_FROM_MAPS_DATA' : 'MAPS_DATA_DOES_NOT_IDENTIFY_PROVINCE',
      detail: safeDetail({ source, field, rawAddress: value, maps: mapsTrace, city, apiVerified: false }),
    });
  }
  traceSteps.push({
    node: 'address_validation',
    status: city ? 'ok' : 'info',
    reason: city ? 'PROVINCE_READY' : issueCode || 'PROVINCE_REQUIRED',
    detail: safeDetail({ source, field, addressCollected: Boolean(addressToStore), rawAddress: value, storedAddress: addressToStore, city, accepted: Boolean(value) && value.length <= 2_000, issue: issue || null }),
  });
  traceSteps.push({
    node: 'address_resolution_result',
    status: city ? 'ok' : 'info',
    reason: city ? 'PROVINCE_READY' : 'ADDRESS_COLLECTED_PROVINCE_REQUIRED',
    elapsedMs: Date.now() - started,
    detail: safeDetail({ source, field, inputType, rawAddress: value, storedAddress: addressToStore, city, status: state.status, geminiCalls: 0 }),
  });

  return {
    field,
    state,
    valueToSave: value && value.length <= 2_000 ? addressToStore : null,
    traceSteps,
    geminiCalls: 0,
    tokenUsage: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
  };
}
