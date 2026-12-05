import { Router, type Request, type Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { handleZaloConversationEvent } from '../../chatbot/conversation/controller';
import { classifyZaloEvent } from './event-classifier';
import { verifyZaloWebhookSignature } from './webhook-signature';

// Zalo posts to production. Production forwards the original event over the private
// Docker network to this authenticated internal receiver.
export const messageRouter = Router();
const relayOnly = process.env.ZALO_WEBHOOK_RELAY_ONLY === 'true';

function hasValidRelaySecret(req: Request): boolean {
  const expected = (process.env.ZALO_WEBHOOK_RELAY_SECRET || '').trim();
  const authorization = req.get('authorization') || '';
  const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!expected || !supplied) return false;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

function processEvent(payload: unknown, source: string, authenticated: boolean): void {
  void handleZaloConversationEvent(payload, { authenticated }).catch((error: any) => {
    console.error(`[Zalo ${source}] Event processing failed: ${error?.message || 'unknown error'}`);
  });
}

messageRouter.post('/api/zalo/webhook', (req: Request, res: Response) => {
  if (relayOnly) {
    return res.status(410).json({ error: 'Zalo events must arrive through the internal relay.' });
  }
  if (classifyZaloEvent(req.body) === 'OA_ADMIN') {
    const validSignature = verifyZaloWebhookSignature({
      payload: req.body,
      rawBody: (req as Request & { rawBody?: Buffer }).rawBody,
      signature: req.get('x-zevent-signature'),
      appSecret: process.env.ZALO_APP_SECRET,
    });
    if (!validSignature) {
      console.warn('[ZALO_EVENT] type=oa_send source=OA_ADMIN authenticated=false action=ignored');
      return res.status(401).json({ error: 'Invalid webhook signature.' });
    }
    res.status(200).json({ error: 0, message: 'Received' });
    processEvent(req.body, 'Webhook', true);
    return;
  }
  res.status(200).json({ error: 0, message: 'Received' });
  processEvent(req.body, 'Webhook', false);
});

messageRouter.post('/api/internal/zalo/webhook', (req: Request, res: Response) => {
  if (!process.env.ZALO_WEBHOOK_RELAY_SECRET?.trim()) {
    return res.status(503).json({ error: 'Webhook relay is not configured.' });
  }
  if (!hasValidRelaySecret(req)) {
    return res.status(401).json({ error: 'Unauthorized relay request.' });
  }
  res.status(202).json({ accepted: true });
  processEvent(req.body, 'Relay', true);
});
