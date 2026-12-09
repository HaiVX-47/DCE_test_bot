import { Type } from '../services/gemini-client';
import type { WeightUnit } from '../../modules/forms/express/types';

const weightUnits: WeightUnit[] = ['kg', 'g', 'lạng', 'yến', 'tạ', 'tấn'];
const nullableString = { type: Type.STRING, nullable: true };
const nullableNumber = { type: Type.NUMBER, nullable: true };
const dimensionsSchema = {
  type: Type.OBJECT,
  nullable: true,
  required: ['length', 'width', 'height'],
  properties: {
    length: nullableNumber,
    width: nullableNumber,
    height: nullableNumber,
  },
};

export const EXPRESS_BASIC_SCHEMA = {
  type: Type.OBJECT,
  required: ['fields', 'unresolvedFields', 'requestQuote', 'stopRequested', 'spamAssessment', 'reply'],
  properties: {
    fields: {
      type: Type.OBJECT,
      required: ['pickup', 'destination', 'items', 'deliveryTime', 'senderName', 'senderPhone', 'receiverName', 'receiverPhone', 'notes'],
      properties: {
        pickup: nullableString,
        destination: nullableString,
        items: {
          type: Type.ARRAY,
          nullable: true,
          items: {
            type: Type.OBJECT,
            required: ['operationId', 'operation', 'id', 'name', 'quantity', 'weight', 'weightUnit', 'dimensions'],
            properties: {
              operationId: { type: Type.STRING },
              operation: { type: Type.STRING, enum: ['ADD', 'UPDATE', 'REMOVE'] },
              id: nullableString,
              name: nullableString,
              quantity: { type: Type.INTEGER, nullable: true },
              weight: nullableNumber,
              weightUnit: { type: Type.STRING, enum: weightUnits, nullable: true },
              dimensions: dimensionsSchema,
            },
          },
        },
        deliveryTime: nullableString,
        senderName: nullableString,
        senderPhone: nullableString,
        receiverName: nullableString,
        receiverPhone: nullableString,
        notes: nullableString,
      },
    },
    unresolvedFields: { type: Type.ARRAY, items: { type: Type.STRING } },
    requestQuote: { type: Type.BOOLEAN },
    stopRequested: { type: Type.BOOLEAN },
    spamAssessment: {
      type: Type.OBJECT,
      required: ['isSpam', 'reason'],
      properties: { isSpam: { type: Type.BOOLEAN }, reason: { type: Type.STRING } },
    },
    reply: { type: Type.STRING },
  },
} satisfies Record<string, unknown>;

export const EXPRESS_BASIC_FINAL_SCHEMA = {
  type: Type.OBJECT,
  required: ['reply'],
  properties: { reply: { type: Type.STRING } },
} satisfies Record<string, unknown>;
