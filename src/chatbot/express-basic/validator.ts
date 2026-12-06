import type { ExpressBasicAnalysis } from './types';
import { INTENT_PRIORITY } from './intent-priority';
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateAnalysis(value: unknown): ExpressBasicAnalysis {
  if (!isRecord(value)) throw new Error('EXPRESS_BASIC_RESULT_NOT_OBJECT');
  const intents = new Set<string>(INTENT_PRIORITY);
  if (typeof value.intent !== 'string' || !intents.has(value.intent)) throw new Error('EXPRESS_BASIC_INVALID_INTENT');
  if (typeof value.reason !== 'string' || value.reason.length > 500) throw new Error('EXPRESS_BASIC_INVALID_REASON');
  if (typeof value.reply !== 'string' || value.reply.length > 2_000) throw new Error('EXPRESS_BASIC_INVALID_REPLY');
  if (Object.keys(value).some((key) => !['intent', 'matchedIntents', 'reason', 'reply', 'spamAssessment', 'inquiryTarget'].includes(key))) throw new Error('EXPRESS_BASIC_UNEXPECTED_RESULT_PROPERTY');
  const spam = value.spamAssessment;
  if (!isRecord(spam) || typeof spam.isSpam !== 'boolean' || typeof spam.reason !== 'string' || spam.reason.length > 300 || Object.keys(spam).some((key) => !['isSpam', 'reason'].includes(key))) throw new Error('EXPRESS_BASIC_INVALID_SPAM_ASSESSMENT');
  const matchedIntents = Array.isArray(value.matchedIntents)
    ? value.matchedIntents.filter((candidate): candidate is ExpressBasicAnalysis['intent'] => typeof candidate === 'string' && intents.has(candidate))
    : [];
  const inquiryTargets = new Set(['CURRENT_QUOTE', 'QUOTE_HISTORY', 'BUSINESS_INFO', 'CURRENT_INFO', 'OTHER']);
  const inquiryTarget = typeof value.inquiryTarget === 'string' && inquiryTargets.has(value.inquiryTarget)
    ? value.inquiryTarget as NonNullable<ExpressBasicAnalysis['inquiryTarget']>
    : null;
  return { intent: value.intent as ExpressBasicAnalysis['intent'], matchedIntents, reason: value.reason, reply: value.reply, spamAssessment: { isSpam: spam.isSpam, reason: spam.reason.trim() }, inquiryTarget };
}

