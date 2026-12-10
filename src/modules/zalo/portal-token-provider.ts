export interface PortalTokenProviderConfig {
  endpoint?: string;
  clientKey?: string;
  oaId?: string;
  apiConfirmed?: boolean;
  timeoutMs?: number;
}

export function createPortalTokenProvider(config: PortalTokenProviderConfig, fetchImpl: typeof fetch = fetch) {
  let lastError: string | null = null;
  const available = Boolean(config.apiConfirmed && config.endpoint && config.clientKey && config.oaId);

  async function getAccessToken(): Promise<string> {
    if (!available) {
      lastError = 'PORTAL_TOKEN_PROVIDER_UNAVAILABLE';
      throw new Error(lastError);
    }
    let endpoint: URL;
    try { endpoint = new URL(config.endpoint!); }
    catch { lastError = 'PORTAL_TOKEN_ENDPOINT_INVALID'; throw new Error(lastError); }
    if (endpoint.protocol !== 'https:' || endpoint.hostname !== 'portal.dichung.vn') {
      lastError = 'PORTAL_TOKEN_ENDPOINT_INVALID';
      throw new Error(lastError);
    }
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', client: config.clientKey! },
        body: JSON.stringify({ oa_id: config.oaId }),
        signal: AbortSignal.timeout(config.timeoutMs ?? 5000),
        cache: 'no-store',
      });
      if (!response.ok) { lastError = `PORTAL_TOKEN_HTTP_${response.status}`; throw new Error(lastError); }
      const data = await response.json() as { access_token?: unknown };
      if (typeof data.access_token !== 'string' || !data.access_token.trim()) {
        lastError = 'PORTAL_TOKEN_UNAVAILABLE'; throw new Error(lastError);
      }
      lastError = null;
      return data.access_token.trim();
    } catch (error: any) {
      if (!lastError) lastError = error?.name === 'TimeoutError' ? 'PORTAL_TOKEN_TIMEOUT' : 'PORTAL_TOKEN_PROVIDER_UNAVAILABLE';
      throw new Error(lastError);
    }
  }
  return {
    getAccessToken,
    getStatus: () => ({ owner: 'SMS_SERVICE_PORTAL', available, configured: available, error: lastError }),
  };
}

function currentProvider() {
  return createPortalTokenProvider({
    endpoint: process.env.PORTAL_TOKEN_ENDPOINT,
    clientKey: process.env.PORTAL_TOKEN_CLIENT_KEY,
    oaId: process.env.PORTAL_TOKEN_OA_ID || process.env.SMS_SERVICE_ZALO_OA,
    apiConfirmed: process.env.PORTAL_TOKEN_API_CONFIRMED === 'true',
    timeoutMs: Number(process.env.PORTAL_TOKEN_TIMEOUT_MS || 5000),
  });
}

export const getPortalAccessToken = () => currentProvider().getAccessToken();
export const getPortalTokenProviderStatus = () => currentProvider().getStatus();
