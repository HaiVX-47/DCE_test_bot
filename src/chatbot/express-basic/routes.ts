import { Router } from 'express';
import { processExpressBasic } from './service';
import { getExperimentIdempotentResult, getExperimentSession, getOrCreateSession, removeExperimentSession, storeExperimentIdempotentResult, withExperimentSessionLock } from './session';
import { getDraft, getDraftVersion } from './draft';
import { buildPublicQuoteHistory, getCurrentValidation } from './pricing/service';

export const expressBasicRouter = Router();
const EXPERIMENT_ID = /^[a-zA-Z0-9_-]{1,100}$/u;

expressBasicRouter.get('/api/express-basic/session/:experimentId', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const experimentId = req.params.experimentId;
  if (!EXPERIMENT_ID.test(experimentId)) return res.status(400).json({ error: 'INVALID_EXPERIMENT_ID' });
  const session = getExperimentSession(experimentId);
  if (!session) return res.status(404).json({ error: 'SESSION_NOT_FOUND' });
  return withExperimentSessionLock(experimentId, () => res.json({
    status: session.status,
    version: getDraftVersion(session),
    draft: getDraft(session),
    formSent: session.formSent,
    closed: session.status === 'CLOSED',
    intent: session.lastIntent || null,
    validation: getCurrentValidation(session),
    quoteHistory: buildPublicQuoteHistory(session),
    aiTrace: { source: 'rule', reason: 'EXPRESS_BASIC_DRAFT_READ', architecture: 'EXPRESS_BASIC', elapsedMs: 0, steps: [{ node: 'draft_read', status: 'ok', reason: 'INTERNAL_CONTEXT_PANEL_POLL', detail: { draftVersion: session.draftVersion } }] },
  }));
});

expressBasicRouter.post('/api/express-basic/session/reset', async (req, res) => {
  const body: unknown = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'INVALID_PAYLOAD' });
  const experimentId = (body as Record<string, unknown>).experimentId;
  if (typeof experimentId !== 'string' || !EXPERIMENT_ID.test(experimentId)) return res.status(400).json({ error: 'INVALID_EXPERIMENT_ID' });
  await withExperimentSessionLock(experimentId, () => removeExperimentSession(experimentId));
  return res.json({ ok: true });
});

expressBasicRouter.post('/api/express-basic/playground', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const contentLength = Number(req.get('content-length') || 0);
  if (contentLength > 64 * 1024) return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE' });
  const body: unknown = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'INVALID_PAYLOAD' });
  const value = body as Record<string, unknown>;
  if (Object.keys(value).some((key) => !['experimentId', 'messageId', 'message'].includes(key))) return res.status(400).json({ error: 'UNEXPECTED_PAYLOAD_FIELD' });
  if (typeof value.experimentId !== 'string' || !EXPERIMENT_ID.test(value.experimentId)) return res.status(400).json({ error: 'INVALID_EXPERIMENT_ID' });
  if (typeof value.message !== 'string' || !value.message.trim() || value.message.length > 10_000) return res.status(400).json({ error: 'INVALID_MESSAGE' });
  if (value.messageId !== undefined && (typeof value.messageId !== 'string' || !/^[\w.-]{1,160}$/u.test(value.messageId))) return res.status(400).json({ error: 'INVALID_MESSAGE_ID' });
  const experimentId = value.experimentId;
  const messageId = typeof value.messageId === 'string' ? value.messageId : undefined;
  try {
    const result = await withExperimentSessionLock(experimentId, async () => {
      if (messageId) {
        const cached = getExperimentIdempotentResult(experimentId, messageId);
        if (cached) return cached;
      }
      const session = getOrCreateSession(experimentId);
      const processed = await processExpressBasic(session, value.message as string);
      if (messageId) storeExperimentIdempotentResult(experimentId, messageId, processed);
      return processed;
    });
    return res.status(200).json(result);
  } catch (error) {
    console.error('[Express Basic Playground]', error instanceof Error ? error.message : 'request failed');
    return res.status(500).json({ error: 'EXPRESS_BASIC_REQUEST_FAILED' });
  }
});
