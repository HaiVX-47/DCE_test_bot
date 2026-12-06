import { randomBytes, randomUUID } from 'node:crypto';
import type { ExpressBasicResponse, ExpressBasicSession, ExpressSessionOwner } from './types';
import { createEmptyDraft } from './draft';

const SESSION_TTL_MS = 24 * 60 * 60 * 1_000;
const sessions = new Map<string, ExpressBasicSession>();
const experimentSessions = new Map<string, string>();
const zaloOwnerSessions = new Map<string, string>();
const zaloAliasSessions = new Map<string, string>();
const tokenOwners = new Map<string, string>();
const locks = new Map<string, Promise<void>>();
type IdempotentEntry = { createdAt: number; sessionId: string; result: ExpressBasicResponse };
const idempotency = new Map<string, Map<string, IdempotentEntry>>();

const ownerKey = (owner: Extract<ExpressSessionOwner, { channel: 'ZALO' }>) => JSON.stringify([owner.oaId, owner.conversationSessionId]);
const aliasKey = (oaId: string, id: string) => JSON.stringify([oaId, id]);

function newSession(sessionId: string, owner: ExpressSessionOwner, experimentId?: string): ExpressBasicSession {
  const now = Date.now();
  return {
    sessionId,
    owner,
    ...(experimentId ? { experimentId } : {}),
    formSent: false,
    formToken: null,
    draftVersion: 0,
    status: 'ACTIVE',
    draft: createEmptyDraft(),
    history: [],
    quoteHistory: [],
    pendingUpdateIssues: [],
    quoteDelivery: {},
    createdAt: now,
    updatedAt: now,
  };
}

function removeIndexes(session: ExpressBasicSession): void {
  if (session.owner.channel === 'WEB_TEST') experimentSessions.delete(session.owner.experimentId);
  else {
    zaloOwnerSessions.delete(ownerKey(session.owner));
    for (const [key, id] of zaloAliasSessions) if (id === session.sessionId) zaloAliasSessions.delete(key);
  }
}

function deleteSession(sessionId: string): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session.formToken) tokenOwners.delete(session.formToken);
  removeIndexes(session);
  sessions.delete(sessionId);
  idempotency.delete(sessionId);
}

function resolveSessionId(id: string): string | undefined {
  return sessions.has(id) ? id : experimentSessions.get(id) || zaloOwnerSessions.get(id);
}

export function invalidateFormToken(session: ExpressBasicSession, options: { register?: boolean } = {}): void {
  if (options.register !== false && session.formToken) tokenOwners.delete(session.formToken);
  session.formToken = null;
}

export function pruneExpiredSessions(now = Date.now()): void {
  for (const [id, session] of sessions) {
    if (now - session.updatedAt > SESSION_TTL_MS) deleteSession(id);
  }
  for (const [sessionId, entries] of idempotency) {
    if (!sessions.has(sessionId)) { idempotency.delete(sessionId); continue; }
    for (const [messageId, entry] of entries) if (now - entry.createdAt > SESSION_TTL_MS) entries.delete(messageId);
    if (!entries.size) idempotency.delete(sessionId);
  }
}

export function getSession(experimentId: string): ExpressBasicSession | undefined {
  pruneExpiredSessions();
  const sessionId = resolveSessionId(experimentId);
  return sessionId ? sessions.get(sessionId) : undefined;
}

/** Web playground access must never resolve a Zalo-owned session ID. */
export function getExperimentSession(experimentId: string): ExpressBasicSession | undefined {
  pruneExpiredSessions();
  const sessionId = experimentSessions.get(experimentId);
  return sessionId ? sessions.get(sessionId) : undefined;
}

export function getOrCreateSession(experimentId: string): ExpressBasicSession {
  pruneExpiredSessions();
  const existingId = experimentSessions.get(experimentId);
  const existing = existingId ? sessions.get(existingId) : undefined;
  if (existing) return existing;
  const session = newSession(randomUUID(), { channel: 'WEB_TEST', experimentId }, experimentId);
  sessions.set(session.sessionId, session);
  experimentSessions.set(experimentId, session.sessionId);
  return session;
}

/** Create a Zalo-owned session only from already-authenticated webhook identity. */
export function getOrCreateZaloSession(
  owner: Extract<ExpressSessionOwner, { channel: 'ZALO' }>,
  linkedCustomerIds: string[] = [],
): { session: ExpressBasicSession; isNewSession: boolean } {
  pruneExpiredSessions();
  const key = ownerKey(owner);
  const existingId = zaloOwnerSessions.get(key);
  const existing = existingId ? sessions.get(existingId) : undefined;
  if (existing) {
    existing.owner = { ...owner };
    existing.updatedAt = Date.now();
    for (const id of new Set([owner.customerId, owner.recipientUserId, ...linkedCustomerIds])) {
      if (id) zaloAliasSessions.set(aliasKey(owner.oaId, id), existing.sessionId);
    }
    return { session: existing, isNewSession: false };
  }

  // A linked identifier may point at the previous 24-hour conversation. The
  // conversationSessionId is authoritative; remove that stale draft/token.
  for (const id of new Set([owner.customerId, owner.recipientUserId, ...linkedCustomerIds])) {
    if (!id) continue;
    const previousId = zaloAliasSessions.get(aliasKey(owner.oaId, id));
    if (previousId && previousId !== existingId) deleteSession(previousId);
  }

  const session = newSession(randomUUID(), { ...owner });
  sessions.set(session.sessionId, session);
  zaloOwnerSessions.set(key, session.sessionId);
  for (const id of new Set([owner.customerId, owner.recipientUserId, ...linkedCustomerIds])) {
    if (id) zaloAliasSessions.set(aliasKey(owner.oaId, id), session.sessionId);
  }
  return { session, isNewSession: true };
}

export function resetZaloSession(owner: Extract<ExpressSessionOwner, { channel: 'ZALO' }>, linkedCustomerIds: string[] = []): ExpressBasicSession {
  const oldId = zaloOwnerSessions.get(ownerKey(owner));
  if (oldId) deleteSession(oldId);
  return getOrCreateZaloSession(owner, linkedCustomerIds).session;
}

export function ensureFormToken(session: ExpressBasicSession, options: { register?: boolean } = {}): string {
  if (!session.formToken) session.formToken = randomBytes(32).toString('hex');
  if (options.register !== false) tokenOwners.set(session.formToken, session.sessionId);
  return session.formToken;
}

/** Apply a completed working copy and update token ownership atomically. */
export function commitSessionChanges(target: ExpressBasicSession, working: ExpressBasicSession): void {
  const previousToken = target.formToken;
  const next = structuredClone(working);
  Object.assign(target, next);
  if (previousToken && previousToken !== target.formToken) tokenOwners.delete(previousToken);
  if (target.formToken && target.status === 'ACTIVE') tokenOwners.set(target.formToken, target.sessionId);
}

export function getSessionByFormToken(token: string): ExpressBasicSession | undefined {
  pruneExpiredSessions();
  const sessionId = tokenOwners.get(token);
  if (!sessionId) return undefined;
  const session = sessions.get(sessionId);
  if (!session || session.formToken !== token || session.status !== 'ACTIVE') return undefined;
  return session;
}

export function removeSession(id: string): void {
  const sessionId = resolveSessionId(id);
  if (sessionId) deleteSession(sessionId);
}

export function removeExperimentSession(experimentId: string): void {
  const sessionId = experimentSessions.get(experimentId);
  if (sessionId) deleteSession(sessionId);
}

export async function withSessionLock<T>(id: string, operation: () => Promise<T> | T): Promise<T> {
  const key = resolveSessionId(id) || id;
  const previous = locks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(key, current);
  await previous;
  try { return await operation(); }
  finally { release(); if (locks.get(key) === current) locks.delete(key); }
}

export async function withExperimentSessionLock<T>(experimentId: string, operation: () => Promise<T> | T): Promise<T> {
  const key = `web-test:${experimentId}`;
  const previous = locks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(key, current);
  await previous;
  try { return await operation(); }
  finally { release(); if (locks.get(key) === current) locks.delete(key); }
}

export function getIdempotentResult(sessionId: string, messageId: string): ExpressBasicResponse | undefined {
  const resolvedId = resolveSessionId(sessionId);
  const item = resolvedId ? idempotency.get(resolvedId)?.get(messageId) : undefined;
  return item ? structuredClone(item.result) : undefined;
}

export function getExperimentIdempotentResult(experimentId: string, messageId: string): ExpressBasicResponse | undefined {
  const sessionId = experimentSessions.get(experimentId);
  const item = sessionId ? idempotency.get(sessionId)?.get(messageId) : undefined;
  return item ? structuredClone(item.result) : undefined;
}

export function storeIdempotentResult(sessionId: string, messageId: string, result: ExpressBasicResponse): void {
  const resolvedId = resolveSessionId(sessionId) || sessionId;
  const entries = idempotency.get(resolvedId) || new Map<string, IdempotentEntry>();
  entries.set(messageId, { createdAt: Date.now(), sessionId: resolvedId, result: structuredClone(result) });
  idempotency.set(resolvedId, entries);
}

export function storeExperimentIdempotentResult(experimentId: string, messageId: string, result: ExpressBasicResponse): void {
  const sessionId = experimentSessions.get(experimentId);
  if (sessionId) storeIdempotentResult(sessionId, messageId, result);
}

export function clearExpressBasicSessionsForTests(): void {
  sessions.clear(); experimentSessions.clear(); zaloOwnerSessions.clear(); zaloAliasSessions.clear();
  tokenOwners.clear(); locks.clear(); idempotency.clear();
}
