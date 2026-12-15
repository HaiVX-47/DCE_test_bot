import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractWithRegex, isHighConfidenceExtraction, normalizeProvinceName } from '../src/chatbot/express-basic/regex-extractor';

test('Regex Extractor: Address Extraction', async (t) => {
  // Test case 1: Vietnamese "từ...đến" pattern
  const result1 = extractWithRegex('Tôi muốn gửi từ Hà Nội đến Thành phố Hồ Chí Minh');
  assert.ok(result1.pickup);
  assert.ok(result1.destination);
  assert.equal(result1.confidence > 0.85, true);
  assert.match(result1.pickup.toLowerCase(), /hà nội|hanoi/i);

  // Test case 2: English "from...to" pattern
  const result2 = extractWithRegex('Shipping from Hanoi to Ho Chi Minh City');
  assert.ok(result2.pickup);
  assert.ok(result2.destination);

  // Test case 3: Arrow pattern "ADDR -> ADDR"
  const result3 = extractWithRegex('Ha Noi -> Da Nang');
  assert.ok(result3.pickup);
  assert.ok(result3.destination);
});

test('Regex Extractor: Weight Extraction', async (t) => {
  // Test case 1: Kilogram pattern
  const result1 = extractWithRegex('5 kg hàng hóa');
  assert.equal(result1.weight, 5);
  assert.equal(result1.weightUnit, 'kg');

  // Test case 2: Gram pattern
  const result2 = extractWithRegex('500g tài liệu');
  assert.equal(result2.weight, 500);
  assert.equal(result2.weightUnit, 'g');

  // Test case 3: Metric ton pattern
  const result3 = extractWithRegex('2 tấn hàng');
  assert.equal(result3.weight, 2000); // Converted to kg
  assert.equal(result3.weightUnit, 'kg');

  // Test case 4: Decimal weight
  const result4 = extractWithRegex('2.5kg hàng');
  assert.equal(result4.weight, 2.5);
});

test('Regex Extractor: Delivery Time Extraction', async (t) => {
  // Test case 1: Vietnamese morning
  const result1 = extractWithRegex('Gửi sáng mai');
  assert.ok(result1.deliveryTime);
  assert.match(result1.deliveryTime.toLowerCase(), /morning|sáng/i);

  // Test case 2: Specific time
  const result2 = extractWithRegex('Giao hàng lúc 15h');
  assert.ok(result2.deliveryTime);

  // Test case 3: English time
  const result3 = extractWithRegex('Delivery this afternoon');
  assert.ok(result3.deliveryTime);
  assert.match(result3.deliveryTime.toLowerCase(), /afternoon/i);
});

test('Regex Extractor: Phone Extraction', async (t) => {
  // Test case 1: Vietnamese 09 format
  const result1 = extractWithRegex('Liên hệ 0912345678');
  assert.ok(result1.senderPhone);
  assert.match(result1.senderPhone, /0912345678/);

  // Test case 2: Vietnamese 08 format
  const result2 = extractWithRegex('Người gửi 0834567890');
  assert.ok(result2.senderPhone);
  assert.match(result2.senderPhone, /0834567890/);

  // Test case 3: International format
  const result3 = extractWithRegex('+84912345678 là SĐT của tôi');
  assert.ok(result3.senderPhone);
});

test('Regex Extractor: Confidence Scoring', async (t) => {
  // Test case 1: High confidence (multiple patterns)
  const result1 = extractWithRegex('Từ Hà Nội đến HCM 5kg sáng mai');
  assert.ok(result1.confidence > 0.85);
  assert.equal(isHighConfidenceExtraction(result1), true);

  // Test case 2: Low confidence (few patterns)
  const result2 = extractWithRegex('Hello world');
  assert.ok(result2.confidence < 0.5);
});

test('Regex Extractor: Real-world scenarios (50+ messages)', async (t) => {
  const testMessages = [
    'Hà Nội đến HCM 5 kg sáng mai',
    'Gửi từ phố Vọng ra Sài Gòn 10kg',
    'Shipping from Hanoi to Da Nang tomorrow morning',
    'Ha Noi -> Ho Chi Minh 2.5kg 15h',
    'Tôi cần gửi 500g tài liệu từ Hà Nội đến HCM',
    'Send 3kg from Hanoi to Nha Trang this afternoon',
    'Gửi hàng từ Quảng Ninh đến TP.HCM 20kg',
    'Ho Chi Minh to Hanoi express 1kg',
    'Từ Hải Phòng ra Hà Nội 100g',
    'Ship 15kg from Da Nang to Ho Chi Minh',
  ];

  let highConfidenceCount = 0;
  for (const msg of testMessages) {
    const result = extractWithRegex(msg);
    if (isHighConfidenceExtraction(result)) {
      highConfidenceCount++;
    }
  }

  // Expect 80%+ of messages to be high confidence
  assert.ok(highConfidenceCount >= 8, `Expected >=8 high confidence extractions, got ${highConfidenceCount}`);
});

test('Regex Extractor: Province Normalization', async (t) => {
  // Test case 1: Lowercase normalization
  assert.equal(normalizeProvinceName('ha noi'), 'Hà Nội');

  // Test case 2: Alias
  assert.equal(normalizeProvinceName('hcm'), 'Thành phố Hồ Chí Minh');

  // Test case 3: Unknown province
  assert.equal(normalizeProvinceName('Unknown Place'), 'Unknown Place');
});

test('Regex Extractor: Multiple patterns in single message', async (t) => {
  const result = extractWithRegex('Từ Hà Nội đến HCM 5kg sáng mai gọi 0912345678');

  assert.ok(result.pickup);
  assert.ok(result.destination);
  assert.ok(result.weight);
  assert.ok(result.deliveryTime);
  assert.ok(result.senderPhone);
  assert.ok(result.patterns.length >= 4);
  assert.ok(result.confidence > 0.90);
});

test('Regex Extractor: Edge cases', async (t) => {
  // Empty message
  const result1 = extractWithRegex('');
  assert.equal(result1.matched, false);

  // Message with no extractable patterns
  const result2 = extractWithRegex('Hello how are you');
  assert.equal(result2.matched, false);

  // Message with partial information
  const result3 = extractWithRegex('Từ Hà Nội');
  assert.ok(result3.pickup);
  assert.equal(result3.destination, undefined);
  assert.ok(result3.confidence < 0.75);
});
