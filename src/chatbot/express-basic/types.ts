import type { ExpressFormDimensions, ExpressFormInput, ExpressFormItem, FormValidationResult, WeightUnit } from '../../modules/forms/express/types';
import type { AITrace } from '../../shared/types';
import { INTENT_PRIORITY, type ExpressBasicIntent } from './intent-priority';
import type { PublicQuoteRecord, QuoteRecord } from './pricing/types';

export const EXPRESS_BASIC_INTENTS = INTENT_PRIORITY;
export type { ExpressBasicIntent };
export type InquiryTarget = 'CURRENT_QUOTE' | 'QUOTE_HISTORY' | 'BUSINESS_INFO' | 'CURRENT_INFO' | 'OTHER';
export type ExpressBasicExtractedItem = Partial<Omit<ExpressFormItem, 'dimensions'>> & {
  name: string;
  dimensions?: Partial<ExpressFormDimensions> | null;
};
export interface ExpressBasicAnalysis {
  intent: ExpressBasicIntent;
  matchedIntents: ExpressBasicIntent[];
  reason: string;
  reply: string;
  spamAssessment: { isSpam: boolean; reason: string };
  inquiryTarget: InquiryTarget | null;
}
export type ExpressSessionOwner =
  | { channel: 'WEB_TEST'; experimentId: string }
  | {
      channel: 'ZALO';
      mode?: 'NORMAL' | 'TEST';
      oaId: string;
      customerId: string;
      recipientUserId: string;
      conversationSessionId: string;
      canonicalCustomerId?: string;
      customerAliases?: string[];
      testExpiresAt?: number;
    };
export type QuoteDeliveryStatus = 'PENDING' | 'SENDING' | 'SENT' | 'FAILED' | 'SUPPRESSED' | 'UNKNOWN';
export interface ExpressBasicSession {
  sessionId: string;
  owner: ExpressSessionOwner;
  /** Temporary compatibility field for existing Web Test routes. Never identifies a Zalo customer. */
  experimentId?: string;
  formSent: boolean;
  formToken: string | null;
  draftVersion: number;
  status: 'ACTIVE' | 'CLOSED';
  draft: ExpressFormInput;
  history: Array<{ role: 'user' | 'model'; content: string }>;
  quoteHistory: QuoteRecord[];
  pendingUpdateIssues: import('../../modules/forms/express/types').FormValidationIssue[];
  quoteDelivery: Record<string, QuoteDeliveryStatus>;
  createdAt: number;
  updatedAt: number;
  lastIntent?: ExpressBasicIntent;
  lastValidation?: FormValidationResult;
}
export interface ExpressBasicResponse {
  architecture: 'EXPRESS_BASIC';
  intent: ExpressBasicIntent | null;
  reply: string;
  formPath: string | null;
  formSent: boolean;
  closed: boolean;
  newOrder?: boolean;
  suppressed?: boolean;
  draft: ExpressFormInput;
  draftVersion: number;
  validation?: FormValidationResult;
  quoteVersion?: number;
  quote?: PublicQuoteRecord;
  spamAssessment?: { isSpam: boolean; reason: string };
  aiTrace?: AITrace;
}
export type { WeightUnit };
