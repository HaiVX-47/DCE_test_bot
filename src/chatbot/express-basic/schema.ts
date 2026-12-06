import { Type } from '../services/gemini-client';
import { INTENT_PRIORITY } from './intent-priority';

export const EXPRESS_BASIC_SCHEMA = {
  type: Type.OBJECT,
  required: ['intent', 'matchedIntents', 'reason', 'reply', 'spamAssessment', 'inquiryTarget'],
  properties: {
    intent: { type: Type.STRING, enum: [...INTENT_PRIORITY] },
    matchedIntents: {
      type: Type.ARRAY,
      items: { type: Type.STRING, enum: [...INTENT_PRIORITY] },
      minItems: '1',
      maxItems: '7',
      description: 'Tất cả intent phù hợp với tin nhắn khách hàng.',
    },
    reason: { type: Type.STRING },
    reply: { type: Type.STRING },
    inquiryTarget: {
      type: Type.STRING,
      enum: ['CURRENT_QUOTE', 'QUOTE_HISTORY', 'BUSINESS_INFO', 'CURRENT_INFO', 'OTHER'],
      nullable: true,
      description: 'Chỉ dùng khi intent là INQUIRY; xác định nguồn dữ liệu câu hỏi cần dùng.',
    },
    spamAssessment: {
      type: Type.OBJECT,
      required: ['isSpam', 'reason'],
      properties: { isSpam: { type: Type.BOOLEAN }, reason: { type: Type.STRING } },
      description: 'Đánh giá tin nhắn có phải spam vô nghĩa/lặp lại hay không; không coi thiếu dữ liệu, câu hỏi nghiệp vụ hoặc lỗi hệ thống là spam.',
    },
  },
} satisfies Record<string, unknown>;
