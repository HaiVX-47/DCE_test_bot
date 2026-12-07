import type { ExpressFormDimensions, WeightUnit } from '../../../modules/forms/express/types';

export type InformationMode = 'EXTRACT' | 'REPAIR';
export type InformationStatus = 'DONE' | 'NEED_CUSTOMER_INFO';
export type ItemOperation = 'ADD' | 'UPDATE' | 'REMOVE';

/** Gemini extraction contract: required keys use null when there is no new value. */
export interface ExtractedInfoItem {
  operationId: string;
  operation: ItemOperation;
  id: string | null;
  name: string | null;
  quantity: number | null;
  weight: number | null;
  weightUnit: WeightUnit | null;
  dimensions: ExpressFormDimensions | null;
}

export interface ExtractedInfoFields {
  pickup: string | null;
  destination: string | null;
  items: ExtractedInfoItem[] | null;
  deliveryTime: string | null;
  notes: string | null;
}

export interface InformationExtractionResult {
  status: InformationStatus;
  fields: ExtractedInfoFields;
  unresolvedFields: string[];
}

export interface ValidationFeedback {
  field: string;
  rejectedValue: unknown;
  code: string;
  reason: string;
  condition: string;
  relatedContext?: Record<string, unknown> & {
    operationId?: string;
    itemOperation?: ItemOperation;
    itemId?: string;
  };
}

export interface InformationExtractionOutcome {
  status: InformationStatus | 'SYSTEM_ERROR';
  complete: boolean;
  replySource: 'GEMINI' | 'RULE_BASE' | 'RULE_FALLBACK';
  draft: import('../../../modules/forms/express/types').ExpressFormInput;
  validation: import('../../../modules/forms/express/types').FormValidationResult;
  reply: string;
  traceSteps: import('../../../shared/types').AITraceStep[];
  attempts: { extract: number; repair: number };
}
