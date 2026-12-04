import { Router, type Request, type Response } from 'express';
import { handleZaloConversationEvent } from '../../chatbot/conversation/controller';

// Transport adapter: acknowledge before processing to preserve Zalo webhook behavior.
export const messageRouter = Router();
messageRouter.post('/api/zalo/webhook', async (req: Request, res: Response) => {
  res.status(200).json({ error: 0, message: 'Received' });
  await handleZaloConversationEvent(req.body);
});
