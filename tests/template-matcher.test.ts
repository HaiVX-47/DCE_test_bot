import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  matchTemplate,
  isHighConfidenceTemplate,
  getTemplateResponse,
  listAvailableIntents,
  getTemplateByIntent,
} from '../src/chatbot/express-basic/template-matcher';

test('Template Matcher: Tracking Status Intent', async (t) => {
  const result1 = matchTemplate('Hàng của tôi ở đâu?');
  assert.equal(result1.intent, 'tracking_status');
  assert.ok(result1.matched);

  const result2 = matchTemplate('Check tracking status');
  assert.equal(result2.intent, 'tracking_status');
  assert.ok(result2.matched);

  const result3 = matchTemplate('Bao giờ tới?');
  assert.equal(result3.intent, 'tracking_status');
  assert.ok(result3.matched);
});

test('Template Matcher: Confirm Details Intent', async (t) => {
  const result1 = matchTemplate('Đúng rồi, xác nhận');
  assert.equal(result1.intent, 'confirm_details');
  assert.ok(result1.matched);

  const result2 = matchTemplate('OK, that looks good');
  assert.equal(result2.intent, 'confirm_details');
  assert.ok(result2.matched);

  const result3 = matchTemplate('Vâng, chính xác');
  assert.equal(result3.intent, 'confirm_details');
  assert.ok(result3.matched);
});

test('Template Matcher: Need Payment Intent', async (t) => {
  const result1 = matchTemplate('Giá bao nhiêu?');
  assert.equal(result1.intent, 'need_payment');
  assert.ok(result1.matched);

  const result2 = matchTemplate('How much does it cost?');
  assert.equal(result2.intent, 'need_payment');
  assert.ok(result2.matched);

  const result3 = matchTemplate('Chi phí vận chuyển là gì?');
  assert.equal(result3.intent, 'need_payment');
  assert.ok(result3.matched);
});

test('Template Matcher: Need Contact Info Intent', async (t) => {
  const result1 = matchTemplate('Tên tôi là Hùng, số điện thoại 0912345678');
  assert.equal(result1.intent, 'need_contact_info');
  assert.ok(result1.matched);

  const result2 = matchTemplate('My address is 123 Main St');
  assert.equal(result2.intent, 'need_contact_info');
  assert.ok(result2.matched);
});

test('Template Matcher: Cancel Order Intent', async (t) => {
  const result1 = matchTemplate('Hủy đơn này');
  assert.equal(result1.intent, 'cancel_order');
  assert.ok(result1.matched);

  const result2 = matchTemplate('I want to cancel this order');
  assert.equal(result2.intent, 'cancel_order');
  assert.ok(result2.matched);

  const result3 = matchTemplate('Không gửi nữa');
  assert.equal(result3.intent, 'cancel_order');
  assert.ok(result3.matched);
});

test('Template Matcher: Change Pickup Time Intent', async (t) => {
  const result1 = matchTemplate('Thay đổi thời gian lấy hàng thành chiều');
  assert.equal(result1.intent, 'change_pickup_time');
  assert.ok(result1.matched);

  const result2 = matchTemplate('Can I change the pickup time to tomorrow morning?');
  assert.equal(result2.intent, 'change_pickup_time');
  assert.ok(result2.matched);
});

test('Template Matcher: Thank You Intent', async (t) => {
  const result1 = matchTemplate('Cảm ơn bạn!');
  assert.equal(result1.intent, 'thank_you');
  assert.ok(result1.matched);

  const result2 = matchTemplate('Thank you so much');
  assert.equal(result2.intent, 'thank_you');
  assert.ok(result2.matched);

  const result3 = matchTemplate('Tạm biệt');
  assert.equal(result3.intent, 'thank_you');
  assert.ok(result3.matched);
});

test('Template Matcher: Greeting Intent', async (t) => {
  const result1 = matchTemplate('Xin chào');
  assert.equal(result1.intent, 'greeting');
  assert.ok(result1.matched);

  const result2 = matchTemplate('Hello there');
  assert.equal(result2.intent, 'greeting');
  assert.ok(result2.matched);

  const result3 = matchTemplate('Hi');
  assert.equal(result3.intent, 'greeting');
  assert.ok(result3.matched);
});

test('Template Matcher: Generic Inquiry Intent', async (t) => {
  // Test that generic_inquiry is available
  const intents = listAvailableIntents();
  assert.ok(intents.includes('generic_inquiry'));

  // Test English inquiry pattern
  const result = matchTemplate('What is the process?');
  assert.equal(result.intent, 'generic_inquiry');
  assert.ok(result.matched);
});

test('Template Matcher: Confidence Scoring', async (t) => {
  const result1 = matchTemplate('Hàng ở đâu?');
  assert.equal(result1.confidence, 0.95);
  assert.ok(isHighConfidenceTemplate(result1));

  const result2 = matchTemplate('no match xyz abc');
  assert.equal(result2.confidence, 0);
  assert.ok(!isHighConfidenceTemplate(result2));
});

test('Template Matcher: Multiple Keywords Match', async (t) => {
  // Message with multiple keywords for same intent
  const result = matchTemplate('Tôi muốn thay đổi giờ chiều');
  assert.ok(result.matched);
  assert.ok(result.confidence >= 0.90);
});

test('Template Matcher: Get Template Response', async (t) => {
  const match = matchTemplate('Giá bao nhiêu?');
  const response = getTemplateResponse(match, {
    price: '50,000',
  });

  assert.ok(response.includes('50,000'));
  assert.ok(response.includes('thanh toán'));
});

test('Template Matcher: List Available Intents', async (t) => {
  const intents = listAvailableIntents();

  assert.ok(intents.length >= 8);
  assert.ok(intents.includes('tracking_status'));
  assert.ok(intents.includes('confirm_details'));
  assert.ok(intents.includes('need_payment'));
  assert.ok(intents.includes('cancel_order'));
});

test('Template Matcher: Get Template by Intent', async (t) => {
  const template = getTemplateByIntent('tracking_status');

  assert.ok(template);
  assert.equal(template?.intent, 'tracking_status');
  assert.ok(template?.response.length > 0);
});

test('Template Matcher: Real-world scenarios (20+ messages)', async (t) => {
  const testMessages = [
    'Xin chào',
    'Bao giờ hàng tới?',
    'Giá bao nhiêu',
    'Tôi chính xác',
    'Hủy đơn này',
    'Thay đổi thời gian',
    'Cảm ơn',
    'Số điện thoại tôi là 0912345678',
    'Check tracking',
    'How much?',
    'Cancel order',
    'Change time to morning',
    'Thanks',
    'Hi there',
    'Làm sao để gửi hàng',
    'Tên tôi Hùng',
    'Địa chỉ ở HCM',
    'Không gửi nữa',
    'Trạng thái vận chuyển',
    'Vị trí hàng hiện tại',
  ];

  let matchCount = 0;
  for (const msg of testMessages) {
    const result = matchTemplate(msg);
    if (result.matched) {
      matchCount++;
    }
  }

  // Expect 90%+ of messages to match a template
  assert.ok(matchCount >= 18, `Expected >=18 matches, got ${matchCount}`);
});

test('Template Matcher: No Match Handling', async (t) => {
  const result = matchTemplate('xyzabc pqrstu vwxyz');
  assert.equal(result.intent, 'no_match');
  assert.equal(result.matched, false);
  assert.equal(result.confidence, 0);
});

test('Template Matcher: Case Insensitivity', async (t) => {
  const result1 = matchTemplate('HÀNG CỦA TÔI Ở ĐÂU?');
  assert.ok(result1.matched);

  const result2 = matchTemplate('CHECK TRACKING STATUS');
  assert.ok(result2.matched);

  const result3 = matchTemplate('GIÁ BAO NHIÊU?');
  assert.ok(result3.matched);
});
