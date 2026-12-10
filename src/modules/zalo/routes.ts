import { sendOrderBill } from './messaging/notifications/customer';
import { probeZaloOAToken } from './messaging/client';
import { liveZalo, setZaloLive } from "../../config/env";
import { Request, Response } from 'express';
import { Router } from 'express';
import { generateShipmentTextSummary } from '../booking/format';
import { recordCrmInteraction } from '../customer/service';
import { getPortalAccessToken, getPortalTokenProviderStatus } from './portal-token-provider';
import { zaloLogHistory } from './events';
import { databaseState } from '../../database/connection';
import { supplierState } from '../supplier/state';
import { zaloUserSessions } from '../../chatbot/conversation/state';

export const router = Router();

router.post('/api/zalo/send-order-bill', async (req: Request, res: Response) => {
  const { userId, shippingInfo, trackingCode } = req.body || {};
  if (!userId || !shippingInfo) {
    return res.status(400).json({ error: 'userId and shippingInfo are required' });
  }
  const summaryText = generateShipmentTextSummary(shippingInfo, trackingCode);
  const success = await sendOrderBill(userId, summaryText);
  if (success) {
    await recordCrmInteraction(userId, 'bot', summaryText, shippingInfo, 'Phiếu Vận Đơn (ShipBot)');
  }
  return res.json({ success, message: summaryText });
});

export function getOAuthRedirectUri(req: Request): string {
  const base = (process.env.APP_URL || `${req.protocol}://${req.get('host') || 'localhost:2700'}`).replace(/\/+$/, '');
  return `${base}/api/zalo/oauth/callback`;
}

const tokenMoved = (_req: Request, res: Response) => res.status(410).json({
  error: 'TOKEN_MANAGEMENT_MOVED',
  message: 'Token được quản lý qua SMS Service / Portal.',
  managementUrl: '/call-monitoring/'
});
router.get('/api/zalo/oauth/login', tokenMoved);
router.get('/api/zalo/oauth/callback', tokenMoved);
router.post('/api/zalo/update-token', tokenMoved);
router.post('/api/zalo/refresh-now', tokenMoved);

router.get('/api/zalo/status', async (_req: Request, res: Response) => {
  const providerStatus = getPortalTokenProviderStatus();
  let tokenValid: boolean | null = null;
  let zaloError: any = null;
  let zaloMessage = liveZalo ? 'Portal token provider unavailable' : 'Zalo live disabled';
  if (liveZalo && providerStatus.available) {
    try {
      const token = await getPortalAccessToken();
      const testRes = await probeZaloOAToken(token);
      const data = await testRes.json();
      zaloError = data?.error ?? null;
      tokenValid = [0, -213, -201].includes(data?.error);
      zaloMessage = tokenValid ? 'Portal trả token được Zalo chấp nhận' : `Zalo trả về: [${data?.error}] ${data?.message || ''}`;
    } catch (error: any) {
      tokenValid = false;
      zaloMessage = error?.message || 'Zalo token check failed';
    }
  }
  res.json({
    connected: tokenValid === true,
    tokenValid,
    zaloError,
    zaloMessage,
    tokenOwner: 'SMS_SERVICE_PORTAL',
    refreshOwner: 'SMS_SERVICE_PORTAL',
    localRefreshEnabled: false,
    localTokenPersistence: false,
    tokenProviderAvailable: providerStatus.available,
    smsGateway: { configured: Boolean(process.env.SMS_SERVICE_URL && process.env.SMS_SERVICE_CLIENT_KEY), connected: null, statusEndpoint: '/call-monitoring/api/status' },
    database: { connected: Boolean(databaseState.dbPool), type: databaseState.dbPool ? 'PostgreSQL' : 'RAM only' },
    config: { appId: process.env.ZALO_APP_ID || '', hasAppSecret: Boolean(process.env.ZALO_APP_SECRET), liveEnabled: liveZalo },
    ops: { phone: supplierState.dceOpsPhone, isLinked: Boolean(supplierState.dceOpsUserId), userId: supplierState.dceOpsUserId || null },
    routing: {
      opsPhone: supplierState.dceOpsPhone, opsUserId: supplierState.dceOpsUserId || null,
      isOpsLinked: Boolean(supplierState.dceOpsUserId), supplierName: supplierState.defaultSupplierName,
      supplierPhone: supplierState.defaultSupplierPhone, supplierUserId: supplierState.defaultSupplierUserId || null,
      isSupplierLinked: Boolean(supplierState.defaultSupplierUserId)
    },
    stats: { activeSessions: zaloUserSessions.size, serverTime: new Date().toISOString(), uptimeSeconds: Math.floor(process.uptime()) },
    logs: zaloLogHistory.slice(0, 20),
  });
});

router.post('/api/zalo/live', async (req: Request, res: Response) => {
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled must be a boolean' });
  }
  if (!databaseState.dbPool) {
    return res.status(503).json({ error: 'PostgreSQL is required to persist the Zalo live setting' });
  }
  try {
    await databaseState.dbPool.query(
      `INSERT INTO bot_settings (key, value, updated_at) VALUES ('zalo_live', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [String(enabled)]
    );
    setZaloLive(enabled);
    console.log(`[Config] Zalo live changed to ${enabled} from Web UI.`);
    return res.json({ success: true, liveEnabled: liveZalo });
  } catch (error: any) {
    console.error('[Config] Failed to update Zalo live setting:', error?.message || error);
    return res.status(500).json({ error: 'Could not save Zalo live setting' });
  }
});

router.get('/api/zalo/webhook', (_req: Request, res: Response) => {
  res.status(200).send('ZALO_WEBHOOK_OK');
});
