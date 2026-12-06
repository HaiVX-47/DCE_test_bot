/** Canonical Express Basic intent precedence, shared by prompt, schema and routing. */
export const INTENT_PRIORITY = [
  'STOP',
  'SUPPORT',
  'PROVIDE_INFO',
  'INQUIRY',
  'SERVICE_REQUEST',
  'GREETING',
  'UNKNOWN',
] as const;

export type ExpressBasicIntent = typeof INTENT_PRIORITY[number];

/** Return the highest-priority recognized candidate; null means invalid contract data. */
export function resolveIntentPriority(matchedIntents: unknown): ExpressBasicIntent | null {
  if (!Array.isArray(matchedIntents)) return null;

  const recognized = new Set<ExpressBasicIntent>();
  for (const candidate of matchedIntents) {
    if (typeof candidate === 'string' && (INTENT_PRIORITY as readonly string[]).includes(candidate)) {
      recognized.add(candidate as ExpressBasicIntent);
    }
  }

  return INTENT_PRIORITY.find((intent) => recognized.has(intent)) ?? null;
}
