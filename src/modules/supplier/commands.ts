import { sendOpsLinkAck, sendSupplierLinkAck, sendSupplierQuoteAck, sendSupplierQuoteError } from '../zalo/messaging/notifications/supplier';
import { supplierEnabled } from '../../config/env';
import { supplierState } from './state';
import { databaseState } from '../../database/connection';
import { recordCrmInteraction } from '../customer/service';
import { logZaloEvent } from '../zalo/events';
import { applyOrderQuote, parseVietnameseMoney } from '../pricing/quotes';
import { formatVnd } from '../pricing/engine';
import { isOpsRegistrationCommand, isOpsRemovalCommand, registerOpsAccount, removeOpsAccount } from './ops-registration';

export async function handleSupplierCommand(userId: string, trimmed: string): Promise<boolean> {
      const isOpsCommand = isOpsRegistrationCommand(trimmed);

      if (isOpsCommand) {
        let reply: string;
        try {
          const registration = await registerOpsAccount(
            { userId },
            { database: databaseState, supplier: supplierState },
          );
          if (registration.status !== 200) {
            throw new Error(String(registration.body.error || 'Không thể lưu UID Ops.'));
          }
          reply = `✅ ${String(registration.body.message)}\nUID Zalo: ${userId}`;
        } catch (error: any) {
          reply = '⚠️ Chưa thể đăng ký tài khoản Ops vì PostgreSQL chưa lưu được UID. Vui lòng thử lại sau.';
          console.error('[DCE Ops] Registration failed:', error?.message || error);
          await sendOpsLinkAck(userId, reply);
          return true;
        }

        await recordCrmInteraction(userId, 'bot', reply, {}, 'Xác Nhận Kích Hoạt DCE Ops').catch((error) => {
          console.warn('[DCE Ops] Could not record registration confirmation in CRM:', error?.message || error);
        });
        logZaloEvent('token_update', `Đã đăng ký Zalo UID ${userId} vào danh sách DCE Ops`);
        await sendOpsLinkAck(userId, reply);
        return true;
      }

      if (isOpsRemovalCommand(trimmed)) {
        let reply: string;
        try {
          const removal = await removeOpsAccount(userId, {
            database: databaseState,
            supplier: supplierState,
          });
          if (removal.status !== 200) {
            throw new Error(String(removal.body.error || 'Không thể gỡ UID Ops.'));
          }
          reply = removal.body.removed === true
            ? `✅ Đã gỡ vai trò DCE Ops khỏi tài khoản Zalo này. Bạn có thể nhắn #ops để đăng ký lại bất kỳ lúc nào.`
            : 'Tài khoản Zalo này chưa thuộc danh sách DCE Ops.';
          if (removal.body.removed === true) {
            logZaloEvent('token_update', `Đã gỡ Zalo UID ${userId} khỏi danh sách DCE Ops`);
          }
        } catch (error: any) {
          reply = '⚠️ Chưa thể gỡ vai trò DCE Ops vì PostgreSQL chưa xác nhận thay đổi. Vui lòng thử lại sau.';
          console.error('[DCE Ops] Removal failed:', error?.message || error);
        }

        await sendOpsLinkAck(userId, reply);
        return true;
      }

      const isSupplierCommand = Boolean(supplierState.defaultSupplierPhone) && (
        /^(?:#supplier|supplier|#ncc)(?:\s+(0\d{9,10}|\+?84\d{9,10}))?$/i.test(trimmed) ||
        trimmed.toLowerCase() === '#supplier' ||
        trimmed.includes(supplierState.defaultSupplierPhone)
      );

      if (isSupplierCommand && supplierEnabled) {
        supplierState.defaultSupplierUserId = userId;
        console.log(`[Default Supplier] Linked Zalo User ID: ${userId} to ${supplierState.defaultSupplierName} (${supplierState.defaultSupplierPhone})`);

        if (databaseState.dbPool) {
          databaseState.dbPool.query(
            `INSERT INTO bot_settings (key, value, updated_at)
             VALUES ('default_supplier_user_id', $1, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();`,
            [userId]
          ).catch(() => {});

          databaseState.dbPool.query(
            `UPDATE crm_customers SET name = $1, phone = $2 WHERE user_id = $3;`,
            [`NCC: ${supplierState.defaultSupplierName}`, supplierState.defaultSupplierPhone, userId]
          ).catch(() => {});
        }

        const reply = `✅ Đã kết nối tài khoản Zalo này với vai trò: NHÀ CUNG CẤP MẶC ĐỊNH — ${supplierState.defaultSupplierName} (Zalo: ${supplierState.defaultSupplierPhone})!\n\nCác đơn hàng ngoại lệ chưa có trong bảng giá chuẩn sẽ được tự động gửi tới tài khoản này để báo giá nhanh.\n\nCảm ơn Quý đối tác!`;

        await sendSupplierLinkAck(userId, reply);
        await recordCrmInteraction(userId, 'bot', reply, {}, 'Xác Nhận Kích Hoạt Nhà Cung Cấp Mặc Định');
        logZaloEvent('token_update', `Đã liên kết Zalo user_id ${userId} cho Nhà cung cấp ${supplierState.defaultSupplierName} (${supplierState.defaultSupplierPhone})`);
        return true;
      }

      // Cú pháp phản hồi báo giá trực tiếp trên Zalo của Ops / Supplier: #baogia <MÃ_ĐƠN> <GIÁ> [ghi chú]
      const baogiaMatch = trimmed.match(/^(?:#baogia|baogia|#bg)\s+([A-Za-z0-9-]+)\s+([^\s]+)(?:\s+(.+))?$/i);
      if (baogiaMatch) {
        if (!supplierEnabled || ![supplierState.dceOpsUserId, supplierState.defaultSupplierUserId].filter(Boolean).includes(userId)) return true;
        const codePart = baogiaMatch[1];
        const pricePart = baogiaMatch[2];
        const notePart = baogiaMatch[3]?.trim();
        const parsedAmount = parseVietnameseMoney(pricePart);
        const quotedByLabel =
          userId === supplierState.defaultSupplierUserId
            ? `${supplierState.defaultSupplierName} (${supplierState.defaultSupplierPhone})`
            : userId === supplierState.dceOpsUserId
            ? `DCE Ops (${supplierState.dceOpsPhone})`
            : `Zalo (${userId.slice(-4)})`;

        const qRes = await applyOrderQuote({
          codeOrSuffix: codePart,
          inputAmountVnd: parsedAmount,
          applyMargin: true,
          quotedBy: quotedByLabel,
          quoteNote: notePart,
        });

        if (qRes.success && qRes.order) {
          const replyText = `✅ Đã ghi nhận báo giá cho đơn ${qRes.order.trackingCode}!\n- Giá gốc nhập: ${formatVnd(qRes.baseCostVnd || 0)}\n- Giá báo Khách (+30%): ${formatVnd(qRes.customerQuoteVnd || 0)}${qRes.customerNotified ? '\n📲 Đã tự động gửi báo giá tới Zalo khách hàng!' : ''}`;
          await sendSupplierQuoteAck(userId, replyText);
        } else {
          await sendSupplierQuoteError(userId, `❌ Không thể cập nhật báo giá: ${qRes.error || 'Lỗi không xác định'}\nVí dụ đúng: #baogia VN-LOG-1611-8191 450000`);
        }
        return true;
      }

  return false;
}
