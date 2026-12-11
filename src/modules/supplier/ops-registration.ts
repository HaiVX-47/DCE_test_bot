import { cleanPhoneNumber, isValidVNPhone } from '../../chatbot/extraction/express';
import type { databaseState as DatabaseState } from '../../database/connection';
import type { supplierState as SupplierState } from './state';

type OpsRegistrationInput = {
  phone: unknown;
  userId: unknown;
  confirmReplacement?: unknown;
};

type OpsRegistrationResult = {
  status: number;
  body: Record<string, unknown>;
};

type RegistrationDependencies = {
  database: typeof DatabaseState;
  supplier: typeof SupplierState;
};

export async function registerOpsAccount(
  input: OpsRegistrationInput,
  deps: RegistrationDependencies,
): Promise<OpsRegistrationResult> {
  if (typeof input.phone !== 'string') {
    return { status: 400, body: { error: 'Số điện thoại Ops là bắt buộc.' } };
  }
  const phone = cleanPhoneNumber(input.phone.trim());
  if (!isValidVNPhone(phone)) {
    return { status: 400, body: { error: 'Số điện thoại Ops chưa đúng định dạng Việt Nam.' } };
  }
  if (typeof input.userId !== 'string' || !/^\d+$/.test(input.userId.trim())) {
    return { status: 400, body: { error: 'Zalo User ID phải là chuỗi chỉ gồm chữ số.' } };
  }
  if (input.confirmReplacement !== undefined && typeof input.confirmReplacement !== 'boolean') {
    return { status: 400, body: { error: 'confirmReplacement phải là boolean.' } };
  }
  const userId = input.userId.trim();
  const pool = deps.database.dbPool;
  if (!pool) {
    return { status: 503, body: { error: 'PostgreSQL chưa kết nối; chưa lưu thay đổi.' } };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize registrations so concurrent requests cannot bypass replacement confirmation.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('dce_ops_registration'))");
    const current = await client.query<{ key: string; value: string }>(
      "SELECT key, value FROM bot_settings WHERE key IN ('dce_ops_phone', 'dce_ops_user_id') FOR UPDATE",
    );
    const settings = new Map(current.rows.map((row) => [row.key, row.value ?? '']));
    const currentPhone = settings.has('dce_ops_phone')
      ? settings.get('dce_ops_phone')!
      : deps.supplier.dceOpsPhone;
    const currentUserId = settings.has('dce_ops_user_id')
      ? settings.get('dce_ops_user_id')!
      : deps.supplier.dceOpsUserId;
    const replacingLinkedAccount = Boolean(currentUserId)
      && (currentPhone !== phone || currentUserId !== userId);

    if (replacingLinkedAccount && input.confirmReplacement !== true) {
      await client.query('ROLLBACK');
      return {
        status: 409,
        body: {
          error: 'OPS_REPLACEMENT_CONFIRMATION_REQUIRED',
          currentPhone,
          currentUserId,
        },
      };
    }

    for (const [key, value] of [['dce_ops_phone', phone], ['dce_ops_user_id', userId]]) {
      await client.query(
        `INSERT INTO bot_settings (key, value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [key, value],
      );
    }
    await client.query('COMMIT');

    // Make the new linked account active only after the persistent transaction commits.
    deps.supplier.dceOpsPhone = phone;
    deps.supplier.dceOpsUserId = userId;
    return {
      status: 200,
      body: {
        success: true,
        opsPhone: phone,
        opsUserId: userId,
        isOpsLinked: true,
        message: 'Đã lưu và liên kết tài khoản DCE Ops. Chưa gửi tin nhắn thử nghiệm.',
      },
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
