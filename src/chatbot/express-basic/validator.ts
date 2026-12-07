import type { ExpressBasicAnalysis } from './types';
import { INTENT_PRIORITY } from './intent-priority';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateAnalysis(value: unknown): ExpressBasicAnalysis {
  if (!isRecord(value)) throw new Error('EXPRESS_BASIC_RESULT_NOT_OBJECT');

  const intents = new Set<string>(INTENT_PRIORITY);
  const allowedKeys = new Set(['intent', 'matchedIntents', 'reason', 'reply', 'spamAssessment']);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
    throw new Error('EXPRESS_BASIC_UNEXPECTED_RESULT_PROPERTY');
  }
  if (typeof value.intent !== 'string' || !intents.has(value.intent)) {
    throw new Error('EXPRESS_BASIC_INVALID_INTENT');
  }
  if (typeof value.reason !== 'string' || value.reason.length > 500) {
    throw new Error('EXPRESS_BASIC_INVALID_REASON');
  }
  if (typeof value.reply !== 'string' || value.reply.length > 2_000) {
    throw new Error('EXPRESS_BASIC_INVALID_REPLY');
  }

  const spam = value.spamAssessment;
  if (
    !isRecord(spam) ||
    typeof spam.isSpam !== 'boolean' ||
    typeof spam.reason !== 'string' ||
    spam.reason.length > 300 ||
    Object.keys(spam).some((key) => key !== 'isSpam' && key !== 'reason')
  ) {
    throw new Error('EXPRESS_BASIC_INVALID_SPAM_ASSESSMENT');
  }

  const matchedIntents = Array.isArray(value.matchedIntents)
    ? value.matchedIntents.filter(
        (candidate): candidate is ExpressBasicAnalysis['intent'] =>
          typeof candidate === 'string' && intents.has(candidate),
      )
    : [];

  return {
    intent: value.intent as ExpressBasicAnalysis['intent'],
    matchedIntents,
    reason: value.reason,
    reply: value.reply,
    spamAssessment: { isSpam: spam.isSpam, reason: spam.reason.trim() },
  };
}
