import type { ExpressBasicDraft, ExpressSessionOwner } from '../types';
import type { QuoteRecord } from '../pricing/types';

export type QuoteWorkflowPhase = 'WAITING_OPS' | 'WAITING_SUPPLIER';
export type QuoteWorkflowStatus = QuoteWorkflowPhase | 'PAUSED' | 'CANCELLED' | 'SYSTEM_QUOTED';
export type QuoteWorkflowRecipientGroup = 'OPS' | 'SUPPLIER';

export interface QuoteWorkflowState {
  sessionId: string;
  owner: Extract<ExpressSessionOwner, { channel: 'ZALO' }>;
  status: QuoteWorkflowStatus;
  resumeStatus?: QuoteWorkflowPhase;
  draft: ExpressBasicDraft;
  draftVersion: number;
  validatedDeliveryTime?: string;
  deadlineAt: number | null;
  updatedAt: number;
  generation: number;
  batch: number;
  attemptedRecipients: { OPS: string[]; SUPPLIER: string[] };
  lastBatchResult?: { group: QuoteWorkflowRecipientGroup; sentCount: number; failedCount: number };
  quoteAttempted: boolean;
  quoteRecord?: QuoteRecord;
  quoteReply?: string;
  customerDeliveryStatus?: 'SENT' | 'FAILED';
}
