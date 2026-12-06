import { Router, type Request, type Response } from 'express';
import { handleZaloConversationEvent } from '../../chatbot/conversation/controller';
import { verifyZaloWebhookSignature } from './webhook-signature';

type ZaloEventProcessor = (payload: unknown, auth: { authenticated: boolean }) => Promise<void> | void;

interface DirectWebhookOptions {
  processEvent?: ZaloEventProcessor;
  appId?: () => string;
  appSecret?: () => string;
}

/** Exported factory keeps HTTP verification testable without replacing the production controller. */
export function createZaloWebhookRouter(options: DirectWebhookOptions = {}) {
  const router = Router();
  const processEvent = options.processEvent || handleZaloConversationEvent;
  const configuredAppId = options.appId || (() => process.env.ZALO_APP_ID || '');
  const configuredAppSecret = options.appSecret || (() => process.env.ZALO_APP_SECRET || '');

  router.post('/api/zalo/webhook', (req: Request, res: Response) => {
    const payload = req.body;
    const validSignature = verifyZaloWebhookSignature({
      payload,
      rawBody: (req as Request & { rawBody?: Buffer }).rawBody,
      signature: req.get('x-zevent-signature'),
      appSecret: configuredAppSecret(),
      expectedAppId: configuredAppId(),
    });

    if (!validSignature) {
      console.warn('[Zalo Direct] Invalid webhook signature');
      return res.status(401).json({ error: 'Invalid webhook signature.' });
    }

    res.status(200).json({ error: 0, message: 'Received' });
    const eventName = typeof payload?.event_name === 'string' ? payload.event_name : 'unknown';
    console.info(`[Zalo Direct] Received event: ${eventName}`);
    setImmediate(() => {
      void Promise.resolve()
        .then(() => processEvent(payload, { authenticated: true }))
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : 'unknown error';
          console.error(`[Zalo Direct] Processing failed: ${message}`);
        });
    });
  });

  return router;
}

export const messageRouter = createZaloWebhookRouter();
