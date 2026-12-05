export const conversationLocks = new Map<string, Promise<void>>();

const conversationGenerations = new Map<string, number>();
function generationKey(ids: string[]): string {
  return Array.from(new Set(ids.map((id) => String(id || '').trim()).filter(Boolean))).sort().join('|');
}
export function getConversationGeneration(ids: string[]): number {
  return conversationGenerations.get(generationKey(ids)) || 0;
}
export function invalidateConversationGeneration(ids: string[]): number {
  const key = generationKey(ids);
  const next = (conversationGenerations.get(key) || 0) + 1;
  conversationGenerations.set(key, next);
  return next;
}
