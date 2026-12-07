import { Type } from '../../services/gemini-client';
import type { WeightUnit } from '../../../modules/forms/express/types';

const WEIGHT_UNITS: WeightUnit[] = ['kg', 'g', 'lạng', 'yến', 'tạ', 'tấn'];

const dimensionsSchema = {
  type: Type.OBJECT,
  description: 'Kích thước của một kiện theo centimét, đúng cấu trúc Express Form. Các chiều chưa được khách nêu phải là null. Nếu không có chiều nào được nêu thì dùng null cho toàn bộ dimensions.',
  required: ['length', 'width', 'height'],
  properties: {
    length: { type: Type.NUMBER, nullable: true, description: 'Chiều dài cm nếu khách cung cấp; nếu chưa biết thì null.' },
    width: { type: Type.NUMBER, nullable: true, description: 'Chiều rộng cm nếu khách cung cấp; nếu chưa biết thì null.' },
    height: { type: Type.NUMBER, nullable: true, description: 'Chiều cao cm nếu khách cung cấp; nếu chưa biết thì null.' },
  },
};

const itemSchema = {
  type: Type.OBJECT,
  description: 'Một thao tác độc lập trên một mặt hàng. Nhiều thao tác ADD, UPDATE, REMOVE có thể cùng xuất hiện trong một lượt. operationId phải ổn định giữa EXTRACT và REPAIR.',
  required: ['operationId', 'operation', 'id', 'name', 'quantity', 'weight', 'weightUnit', 'dimensions'],
  properties: {
    operationId: { type: Type.STRING, description: 'Định danh duy nhất, ổn định của thao tác trong lượt; REPAIR phải giữ nguyên.' },
    operation: { type: Type.STRING, enum: ['ADD', 'UPDATE', 'REMOVE'], description: 'Operation riêng cho mặt hàng này.' },
    id: { type: Type.STRING, nullable: true, description: 'ID hiện có của mặt hàng mục tiêu cho UPDATE/REMOVE; ADD luôn null trong EXTRACT. REPAIR phải giữ ID được cấp trong originalOperations.' },
    name: { type: Type.STRING, nullable: true, description: 'Tên/loại hàng hóa, không kèm cân nặng hoặc địa chỉ. Null nếu chưa có.' },
    quantity: { type: Type.INTEGER, nullable: true, description: 'Số kiện có cùng đặc điểm; số nguyên dương. Null nếu chưa xác định hoặc không có cập nhật mới.' },
    weight: { type: Type.NUMBER, nullable: true, description: 'Cân nặng của một kiện, không phải tổng cân nặng của nhóm. Null nếu chưa có.' },
    weightUnit: { type: Type.STRING, enum: WEIGHT_UNITS, nullable: true, description: 'Đơn vị được Form hỗ trợ: kg, g, lạng, yến, tạ hoặc tấn. Null nếu chưa có cân nặng.' },
    dimensions: { ...dimensionsSchema, nullable: true, description: `${dimensionsSchema.description} Dùng null nếu khách chưa cung cấp kích thước nào.` },
  },
};

export const INFORMATION_EXTRACTION_SCHEMA = {
  type: Type.OBJECT,
  description: 'Kết quả trích xuất thông tin vận chuyển. Mỗi item mang operation riêng. Luôn trả đủ mọi trường bắt buộc; null nghĩa là không có thông tin mới, không phải lỗi.',
  required: ['status', 'fields', 'unresolvedFields'],
  properties: {
    status: { type: Type.STRING, enum: ['DONE', 'NEED_CUSTOMER_INFO'], description: 'DONE khi đã rà soát các nhóm; NEED_CUSTOMER_INFO chỉ khi dữ liệu đã nêu thực sự mơ hồ hoặc không thể sửa nếu thiếu làm rõ.' },
    fields: {
      type: Type.OBJECT,
      description: 'Thông tin mới hoặc thông tin khách yêu cầu thay đổi. Luôn có đủ năm thuộc tính; không lặp lại dữ liệu draft cũ.',
      required: ['pickup', 'destination', 'items', 'deliveryTime', 'notes'],
      properties: {
        pickup: { type: Type.STRING, nullable: true, description: 'Địa chỉ lấy hàng dạng văn bản hoặc URL Google Maps gốc; không tự thêm cấp hành chính. Null nếu không có thông tin mới.' },
        destination: { type: Type.STRING, nullable: true, description: 'Địa chỉ giao hàng dạng văn bản hoặc URL Google Maps gốc; không nhầm với pickup và không tự thêm cấp hành chính. Null nếu không có thông tin mới.' },
        items: { type: Type.ARRAY, items: itemSchema, nullable: true, description: 'Danh sách từng mặt hàng mới/cập nhật; mỗi món giữ riêng tên, cân nặng, đơn vị và kích thước. Null nếu không có thông tin hàng mới.' },
        deliveryTime: { type: Type.STRING, nullable: true, description: 'Thời gian giao nhận mong muốn theo cách diễn đạt rõ nghĩa, không tự tạo ngày/giờ. Null nếu không có thông tin mới.' },
        notes: { type: Type.STRING, nullable: true, description: 'Yêu cầu bổ sung liên quan vận chuyển, ví dụ hàng dễ vỡ hoặc gọi trước khi giao. Null nếu không có ghi chú mới.' },
      },
    },
    unresolvedFields: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Chỉ tên trường có dữ liệu khách đã nêu nhưng vẫn cần làm rõ; không liệt kê các trường đơn giản là chưa được cung cấp.' },
  },
} satisfies Record<string, unknown>;

export const INFORMATION_CLARIFICATION_SCHEMA = {
  type: Type.OBJECT,
  required: ['reply'],
  properties: { reply: { type: Type.STRING } },
} satisfies Record<string, unknown>;
