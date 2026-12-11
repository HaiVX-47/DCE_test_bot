import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { registerOpsAccount } from '../src/modules/supplier/ops-registration';
import { supplierState } from '../src/modules/supplier/state';
import { sendExpressBasicOpsNotification } from '../src/chatbot/express-basic/ops-notification';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';
import type { ExpressBasicSession } from '../src/chatbot/express-basic/types';

function mockDatabase(initial: Record<string, string> = {}) {
  const stored = new Map(Object.entries(initial));
  const pool = {
    connect: async () => ({
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT key, value FROM bot_settings')) {
          return { rows: [...stored].map(([key, value]) => ({ key, value })) };
        }
        if (sql.includes('INSERT INTO bot_settings')) {
          stored.set(String(params[0]), String(params[1]));
          return { rows: [] };
        }
        return { rows: [] };
      },
      release: () => undefined,
    }),
  };
  return { dbPool: pool as never, stored };
}

test('Ops registration validates phone and preserves Zalo User ID as a digit string', async () => {
  const database = mockDatabase();
  const supplier = { dceOpsPhone: '', dceOpsUserId: '' } as typeof supplierState;
  const result = await registerOpsAccount(
    { phone: '+84 903 456 789', userId: '12345678901234567890' },
    { database, supplier },
  );
  assert.equal(result.status, 200);
  assert.equal(database.stored.get('dce_ops_phone'), '0903456789');
  assert.equal(database.stored.get('dce_ops_user_id'), '12345678901234567890');
  assert.equal(supplier.dceOpsUserId, '12345678901234567890');
});

test('Ops registration rejects malformed phone and non-digit Zalo IDs without persistence', async () => {
  const database = mockDatabase();
  const supplier = { dceOpsPhone: '', dceOpsUserId: '' } as typeof supplierState;
  const badPhone = await registerOpsAccount(
    { phone: '123', userId: '12345' }, { database, supplier },
  );
  const badId = await registerOpsAccount(
    { phone: '0903456789', userId: '12345x' }, { database, supplier },
  );
  assert.equal(badPhone.status, 400);
  assert.equal(badId.status, 400);
  assert.equal(database.stored.size, 0);
  assert.equal(supplier.dceOpsUserId, '');
});

test('replacing a linked Ops account requires explicit confirmation', async () => {
  const database = mockDatabase({ dce_ops_phone: '0901111222', dce_ops_user_id: '111222333' });
  const supplier = { dceOpsPhone: '0901111222', dceOpsUserId: '111222333' } as typeof supplierState;
  const pending = await registerOpsAccount(
    { phone: '0903456789', userId: '999888777' }, { database, supplier },
  );
  assert.equal(pending.status, 409);
  assert.equal(pending.body.error, 'OPS_REPLACEMENT_CONFIRMATION_REQUIRED');
  assert.equal(database.stored.get('dce_ops_user_id'), '111222333');

  const accepted = await registerOpsAccount(
    { phone: '0903456789', userId: '999888777', confirmReplacement: true },
    { database, supplier },
  );
  assert.equal(accepted.status, 200);
  assert.equal(database.stored.get('dce_ops_user_id'), '999888777');
  assert.equal(supplier.dceOpsUserId, '999888777');
});

test('Ops notification uses the newly registered runtime Zalo User ID', async () => {
  const oldPhone = supplierState.dceOpsPhone;
  const oldUserId = supplierState.dceOpsUserId;
  const database = mockDatabase();
  try {
    const registration = await registerOpsAccount(
      { phone: '0903456789', userId: '12345678901234567890' },
      { database, supplier: supplierState },
    );
    assert.equal(registration.status, 200);

    const session = {
      sessionId: 'ops-register-test',
      owner: { channel: 'ZALO', mode: 'NORMAL', oaId: 'oa', customerId: 'customer', recipientUserId: 'customer', conversationSessionId: 'conversation' },
      formSent: false, formToken: null, draftVersion: 1, status: 'ACTIVE',
      draft: { ...createEmptyDraft(), pickup: 'A', destination: 'B', deliveryTime: 'Ngày mai' },
      history: [], quoteHistory: [], pendingUpdateIssues: [], quoteDelivery: {},
      createdAt: Date.now(), updatedAt: Date.now(),
    } as unknown as ExpressBasicSession;
    const sentTo: string[] = [];
    const result = await sendExpressBasicOpsNotification(session, null, async (userId) => {
      sentTo.push(userId);
      return { success: true };
    });
    assert.equal(result.status, 'ok');
    assert.deepEqual(sentTo, ['12345678901234567890']);
  } finally {
    supplierState.dceOpsPhone = oldPhone;
    supplierState.dceOpsUserId = oldUserId;
  }
});
