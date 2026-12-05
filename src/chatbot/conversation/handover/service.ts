import { getLinkedZaloIds, linkZaloIds } from '../../../modules/zalo/messaging/outbound-tracking';
import { normalizeZaloId } from '../../../modules/zalo/event-classifier';
import { zaloUserSessions } from '../state';
import { inMemoryCustomers } from '../../../modules/customer/state';
import { ensureActiveChatSession, saveSessionsCache } from '../service';
import { logZaloEvent } from '../../../modules/zalo/events';
import { recordCrmInteraction } from '../../../modules/customer/service';
import { HUMAN_PAUSE_MS, getHumanPauseUntil, setHumanPauseUntil } from './pause';
import { invalidateConversationGeneration } from '../locks';

export interface OAAdminIntervention {
  eventName: string;
  adminId: string;
  recipient?: { id?: unknown; user_id?: unknown };
  userIdByApp?: unknown;
  message?: { msg_id?: unknown; text?: unknown };
  timestamp?: unknown;
  oaId?: unknown;
}

const seenAdminMessages = new Map<string, number>();
const ADMIN_EVENT_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SEEN_ADMIN_MESSAGES = 20_000;

function eventTime(value: unknown, now: number): number {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(number) || number <= 0) return now;
  const ms = number < 100_000_000_000 ? number * 1000 : number;
  // Ignore absurd future/ancient values as clock/data corruption.
  return ms < now - 7 * 24 * 60 * 60 * 1000 || ms > now + 5 * 60 * 1000 ? now : ms;
}

function isDuplicateAdminEvent(event: OAAdminIntervention, customerId: string, timestamp: number): boolean {
  const messageId = normalizeZaloId(event.message?.msg_id);
  // Never deduplicate on text alone. If there's no message ID, process the event.
  if (!messageId) return false;
  const oaId = normalizeZaloId(event.oaId) || 'oa';
  const key = `${oaId}:${customerId}:${messageId}`;
  const now = Date.now();
  for (const [existing, expiresAt] of seenAdminMessages) {
    if (expiresAt > now) continue;
    seenAdminMessages.delete(existing);
  }
  const existingExpiry = seenAdminMessages.get(key);
  if (existingExpiry && existingExpiry > now) return true;
  if (seenAdminMessages.size >= MAX_SEEN_ADMIN_MESSAGES) {
    const oldestKey = seenAdminMessages.keys().next().value;
    if (oldestKey) seenAdminMessages.delete(oldestKey);
  }
  seenAdminMessages.set(key, Math.max(now, timestamp) + ADMIN_EVENT_DEDUPE_TTL_MS);
  return false;
}

/** Caller must only invoke this for an authenticated OA webhook/relay event. */
export async function handleOAIntervention(event: OAAdminIntervention): Promise<void> {
  const adminId = normalizeZaloId(event.adminId);
  if (!adminId || adminId === '0') return;

  // sender.id is the OA; it and admin_id must never enter customer aliases.
  const recipientId = normalizeZaloId(event.recipient?.id) || normalizeZaloId(event.recipient?.user_id);
  if (!recipientId) {
    console.warn(`[HUMAN_HANDOVER_SKIP] reason=MISSING_CUSTOMER_RECIPIENT event=${event.eventName}`);
    return;
  }
  const appUserId = normalizeZaloId(event.userIdByApp);
  if (appUserId) linkZaloIds(recipientId, appUserId);
  const customerIds = getLinkedZaloIds(recipientId).filter((id) => id !== adminId);
  if (!customerIds.includes(recipientId)) customerIds.unshift(recipientId);
  const happenedAt = eventTime(event.timestamp, Date.now());

  if (isDuplicateAdminEvent(event, recipientId, happenedAt)) {
    console.info(`[OA_OUTBOUND_DUPLICATE] skipped=true source=OA_ADMIN customer=${recipientId}`);
    return;
  }

  // Persist the deadline first. This path deliberately does not wait for the AI lock.
  invalidateConversationGeneration(customerIds);
  const existingDeadline = await getHumanPauseUntil(customerIds);
  const eventDeadline = happenedAt + HUMAN_PAUSE_MS;
  const now = Date.now();
  const requestedDeadline = Math.max(existingDeadline || 0, eventDeadline);
  if (requestedDeadline > now) await setHumanPauseUntil(customerIds, requestedDeadline);

  const { session } = ensureActiveChatSession(recipientId, {
    forceHumanTakeover: true,
    humanTakeoverBy: 'Tư vấn viên (Zalo OA)',
    linkedIds: customerIds,
  });
  const pausedUntil = Math.max(requestedDeadline, await getHumanPauseUntil(customerIds) || 0);
  const paused = pausedUntil > now;
  session.humanTakeover = paused;
  session.humanTakeoverBy = paused ? 'Tư vấn viên (Zalo OA)' : undefined;
  session.humanTakeoverAt = paused ? happenedAt : undefined;
  session.idleFollowUpSent = true;
  session.lastActive = Math.max(session.lastActive || 0, happenedAt);

  for (const id of customerIds) {
    const aliasSession = zaloUserSessions.get(id);
    if (aliasSession && aliasSession !== session) {
      aliasSession.humanTakeover = paused;
      aliasSession.humanTakeoverBy = paused ? 'Tư vấn viên (Zalo OA)' : undefined;
      aliasSession.humanTakeoverAt = paused ? happenedAt : undefined;
      aliasSession.idleFollowUpSent = true;
      aliasSession.lastActive = Math.max(aliasSession.lastActive || 0, happenedAt);
      aliasSession.sessionId = session.sessionId;
      aliasSession.sessionStartedAt = session.sessionStartedAt;
    }
    const customer = inMemoryCustomers.get(id);
    zaloUserSessions.set(id, session);
    const memoryCustomer = customer || {
      user_id: id,
      name: 'Khách hàng Zalo',
      phone: '',
      address: '',
      avatar: '',
      order_count: 0,
      first_interaction: new Date(happenedAt).toISOString(),
      last_interaction: new Date(happenedAt).toISOString(),
      last_message: '',
      shipping_info: session.currentInfo || {},
    };
    memoryCustomer.human_takeover = paused;
    memoryCustomer.current_session_id = session.sessionId;
    memoryCustomer.human_pause_until = paused ? new Date(pausedUntil).toISOString() : undefined;
    if (session.sessionStartedAt) memoryCustomer.session_started_at = new Date(session.sessionStartedAt).toISOString();
    inMemoryCustomers.set(id, memoryCustomer);
  }

  const text = typeof event.message?.text === 'string' ? event.message.text : `[Nhân viên gửi ${event.eventName.replace(/^oa_send_/i, '')}]`;
  await recordCrmInteraction(recipientId, 'agent', text, session.currentInfo, 'Tư vấn viên (Zalo OA)', session.sessionId);
  saveSessionsCache();
  if (paused) {
    console.info(`[HUMAN_PAUSE_STARTED] duration_ms=${HUMAN_PAUSE_MS} customer=${recipientId} until=${new Date(pausedUntil).toISOString()}`);
    logZaloEvent('outgoing_reply', `[Human Handover] OA admin message started pause for customer ${recipientId} until ${new Date(pausedUntil).toISOString()}`);
  } else {
    console.info(`[HUMAN_PAUSE_EXPIRED] ignored_late_admin_event=true customer=${recipientId}`);
  }
}
