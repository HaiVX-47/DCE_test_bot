import { Router, type Request, type Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { handleZaloConversationEvent } from '../../chatbot/conversation/controller';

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

function processEvent(payload: unknown, source: string): void {
  void handleZaloConversationEvent(payload).catch((error: any) => {
    console.error(`[Zalo ${source}] Event processing failed: ${error?.message || 'unknown error'}`);
  });
}

messageRouter.post('/api/zalo/webhook', (req: Request, res: Response) => {
  if (relayOnly) {
    return res.status(410).json({ error: 'Zalo events must arrive through the internal relay.' });
  }
  res.status(200).json({ error: 0, message: 'Received' });
  processEvent(req.body, 'Webhook');
});

messageRouter.post('/api/internal/zalo/webhook', (req: Request, res: Response) => {
  if (!process.env.ZALO_WEBHOOK_RELAY_SECRET?.trim()) {
    return res.status(503).json({ error: 'Webhook relay is not configured.' });
  }
  if (!hasValidRelaySecret(req)) {
    return res.status(401).json({ error: 'Unauthorized relay request.' });
  }
  res.status(202).json({ accepted: true });
  processEvent(req.body, 'Relay');
});
