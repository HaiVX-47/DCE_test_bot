import { formatVnd } from '../../modules/pricing/engine';
import { supplierState } from '../../modules/supplier/state';
import { sendOpsShippingNotice } from '../../modules/zalo/messaging/notifications/chatbot';
import type { ExpressBasicSession } from './types';
import type { QuoteRecord } from './pricing/types';

export type OpsNotificationMode = 'PRODUCTION' | 'TEST' | 'WEB_TEST';
export type OpsMessageSender = (userId: string, text: string) => Promise<{ success: boolean }>;

export interface OpsNotificationOutcome {
  mode: OpsNotificationMode;
  orderId: string;
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  duplicateSuppressed: boolean;
  status: 'ok' | 'error' | 'skip';
  reason: string;
}

function formatWeight(item: ExpressBasicSession['draft']['items'][number]): string {
  if (typeof item.weight !== 'number' || !item.weightUnit) return '';
  return `${item.weight} ${item.weightUnit}`;
}

function formatDimensions(item: ExpressBasicSession['draft']['items'][number]): string {
  const dimensions = item.dimensions;
  if (!dimensions || ![dimensions.length, dimensions.width, dimensions.height].every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)) return '';
  return `${dimensions.length} × ${dimensions.width} × ${dimensions.height} cm`;
}

function formatItems(session: ExpressBasicSession): string {
  return session.draft.items.map((item) => {
    const quantity = typeof item.quantity === 'number' && item.quantity > 1 ? `${item.quantity} × ` : '';
    const details = [formatWeight(item), formatDimensions(item)].filter(Boolean).join(', ');
    return `• ${quantity}${item.name}${details ? ` — ${details}` : ''}`;
  }).join('\n');
}

function formatQuote(quote: QuoteRecord | null): string {
  if (!quote || quote.status !== 'SUCCESS' || !quote.services.length) return 'Chưa có báo giá';
  return quote.services.map((service) =>
    `• ${service.serviceName}: ${formatVnd(service.customerQuoteVnd)}${service.estimatedTransitTime ? ` (${service.estimatedTransitTime})` : ''}`
  ).join('\n');
}

export function buildOpsNotificationMessage(
  session: ExpressBasicSession,
  quote: QuoteRecord | null,
  mode: Exclude<OpsNotificationMode, 'WEB_TEST'>,
): string {
  const lines = [
    ...(mode === 'TEST' ? ['⚠️ ĐÂY CHỈ LÀ TEST – KHÔNG XỬ LÝ ĐƠN HÀNG', ''] : []),
    '🔔 YÊU CẦU VẬN CHUYỂN MỚI – ĐI CHUNG EXPRESS',
    '',
    `📍 Địa chỉ lấy hàng: ${session.draft.pickup}`,
    `📍 Địa chỉ giao hàng: ${session.draft.destination}`,
    '📦 Hàng hóa:',
    formatItems(session),
    `🕒 Thời gian giao nhận: ${session.draft.deliveryTime}`,
    `💰 Báo giá: ${formatQuote(quote)}`,
    ...(session.draft.senderName ? [`👤 Khách hàng: ${session.draft.senderName}`] : []),
    ...(session.draft.notes?.trim() ? [`📝 Ghi chú: ${session.draft.notes.trim()}`] : []),
    '',
    'Vui lòng kiểm tra và tiếp nhận yêu cầu.',
  ];
  return lines.join('\n');
}

/**
 * Sends one Ops notification for a newly completed shipping draft.
 * The session marker is set synchronously before the first await, so concurrent
 * replays cannot issue a second Zalo message. FAILED is retained as a terminal
 * attempt state to avoid duplicate delivery when Zalo's response is ambiguous.
 */
export async function sendExpressBasicOpsNotification(
  session: ExpressBasicSession,
  quote: QuoteRecord | null,
  sender: OpsMessageSender = (userId, text) => sendOpsShippingNotice(userId, text),
): Promise<OpsNotificationOutcome> {
  const mode: OpsNotificationMode = session.owner.channel === 'WEB_TEST'
    ? 'WEB_TEST'
    : session.owner.mode === 'TEST' ? 'TEST' : 'PRODUCTION';
  const orderId = session.sessionId;

  if (mode === 'WEB_TEST') {
    return { mode, orderId, recipientCount: 0, sentCount: 0, failedCount: 0, duplicateSuppressed: false, status: 'skip', reason: 'WEB_TEST_LOCAL_NO_REAL_OPS_SEND' };
  }

  if (session.opsNotification) {
    return { mode, orderId, recipientCount: supplierState.dceOpsUserId?.trim() ? 1 : 0, sentCount: 0, failedCount: 0, duplicateSuppressed: true, status: 'skip', reason: `OPS_NOTIFICATION_${session.opsNotification.status}_ALREADY_RECORDED` };
  }

  // Claim before awaiting any external work. The existing session lock also
  // serializes Production and #test controller updates for this session.
  session.opsNotification = { status: 'SENDING', updatedAt: Date.now() };
  const recipientId = supplierState.dceOpsUserId?.trim();
  if (!recipientId) {
    session.opsNotification = { status: 'FAILED', updatedAt: Date.now(), reason: 'OPS_ZALO_ACCOUNT_NOT_LINKED' };
    return { mode, orderId, recipientCount: 0, sentCount: 0, failedCount: 1, duplicateSuppressed: false, status: 'error', reason: 'OPS_ZALO_ACCOUNT_NOT_LINKED' };
  }

  try {
    const message = buildOpsNotificationMessage(session, quote, mode);
    const result = await sender(recipientId, message);
    if (!result.success) {
      session.opsNotification = { status: 'FAILED', updatedAt: Date.now(), reason: 'ZALO_SEND_FAILED' };
      return { mode, orderId, recipientCount: 1, sentCount: 0, failedCount: 1, duplicateSuppressed: false, status: 'error', reason: 'ZALO_SEND_FAILED' };
    }
    session.opsNotification = { status: 'SENT', updatedAt: Date.now() };
    return { mode, orderId, recipientCount: 1, sentCount: 1, failedCount: 0, duplicateSuppressed: false, status: 'ok', reason: 'SHIPPING_INFORMATION_COMPLETE' };
  } catch {
    session.opsNotification = { status: 'FAILED', updatedAt: Date.now(), reason: 'ZALO_SEND_EXCEPTION' };
    return { mode, orderId, recipientCount: 1, sentCount: 0, failedCount: 1, duplicateSuppressed: false, status: 'error', reason: 'ZALO_SEND_EXCEPTION' };
  }
}
