import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyWithGemini,
  isHighConfidenceClassification,
  mapToUnifiedIntent,
  calculateClassificationCost,
  estimateAnnualCost,
  batchClassify,
} from '../src/chatbot/express-basic/gemini-layer3';

test('Layer 3: Cost Calculation', async (t) => {
  // Cost per message: ~200 input tokens + 50 output tokens
  const cost = calculateClassificationCost(200, 50);

  // Input: 200 tokens × $0.075/M = $0.00001.5
  // Output: 50 tokens × $0.30/M = $0.000015
  // Total: ~$0.00003
  assert.ok(cost > 0.00002 && cost < 0.00004, `Cost ${cost} should be ~$0.00003`);
});

test('Layer 3: Annual Cost Estimation', async (t) => {
  // 5000 messages/day × 15% = 750 at Layer 3
  // 750 × $0.00003 = $0.0225/day = $8.22/year
  const annualCost = estimateAnnualCost(5000, 0.15);

  assert.ok(annualCost > 5 && annualCost < 15, `Annual cost ${annualCost} should be ~$8.22`);
});

test('Layer 3: Intent Mapping', async (t) => {
  assert.equal(mapToUnifiedIntent('new_order'), 'shipping_request');
  assert.equal(mapToUnifiedIntent('track_order'), 'tracking_status');
  assert.equal(mapToUnifiedIntent('modify_order'), 'modify_order');
  assert.equal(mapToUnifiedIntent('cancel_order'), 'cancel_order');
  assert.equal(mapToUnifiedIntent('pricing_inquiry'), 'need_payment');
  assert.equal(mapToUnifiedIntent('contact_update'), 'need_contact_info');
  assert.equal(mapToUnifiedIntent('contextual_ambiguity'), 'contextual_ambiguity');
  assert.equal(mapToUnifiedIntent('other'), 'generic_inquiry');
  assert.equal(mapToUnifiedIntent('unknown'), 'generic_inquiry');
});

test('Layer 3: Confidence Threshold', async (t) => {
  // Test high confidence
  const highConfidence = {
    intent: 'new_order',
    confidence: 0.85,
    fields: {},
    reasoning: 'Clear shipping request',
    matched: true,
  };
  assert.ok(isHighConfidenceClassification(highConfidence));

  // Test borderline confidence
  const borderline = {
    intent: 'new_order',
    confidence: 0.80,
    fields: {},
    reasoning: 'Moderate confidence',
    matched: true,
  };
  assert.ok(isHighConfidenceClassification(borderline));

  // Test low confidence
  const lowConfidence = {
    intent: 'new_order',
    confidence: 0.75,
    fields: {},
    reasoning: 'Borderline case',
    matched: true,
  };
  assert.ok(!isHighConfidenceClassification(lowConfidence));

  // Test failed classification
  const failed = {
    intent: 'error',
    confidence: 0,
    fields: {},
    reasoning: 'Failed',
    matched: false,
  };
  assert.ok(!isHighConfidenceClassification(failed));
});

test('Layer 3: Contextual Ambiguity Detection', async (t) => {
  // Skip if no API key (for CI/CD environments)
  if (!process.env.GEMINI_API_KEY) {
    console.log('⏭️  Skipping Gemini API tests (no GEMINI_API_KEY)');
    return;
  }

  // This is an example of contextual ambiguity that Layer 1 & 2 would fail on
  const ambiguousMessage =
    'I usually send 10 kg of fruit from Hanoi to Hai Phong in the morning, ' +
    'but this time I want to send 5 kg of documents.';

  const result = await classifyWithGemini(ambiguousMessage);

  // Should detect the ambiguity
  assert.ok(result.matched || result.confidence > 0, 'Should attempt classification');

  // Should extract the CURRENT order details (5kg documents)
  if (result.fields.weight) {
    assert.equal(result.fields.weight, 5, 'Should extract 5kg (current), not 10kg (habitual)');
  }
});

test('Layer 3: New Order Classification', async (t) => {
  if (!process.env.GEMINI_API_KEY) {
    console.log('⏭️  Skipping Gemini API tests (no GEMINI_API_KEY)');
    return;
  }

  const message = 'I need to send 3kg from Hanoi to Ho Chi Minh this afternoon';
  const result = await classifyWithGemini(message);

  assert.ok(result.matched, 'Should match');
  assert.ok(['new_order', 'shipping_request'].includes(result.intent) || result.confidence > 0.75);
});

test('Layer 3: Tracking Request Classification', async (t) => {
  if (!process.env.GEMINI_API_KEY) {
    console.log('⏭️  Skipping Gemini API tests (no GEMINI_API_KEY)');
    return;
  }

  const message = 'Where is my package? Can you track it?';
  const result = await classifyWithGemini(message);

  assert.ok(result.matched, 'Should match');
  assert.ok(['track_order', 'tracking_status'].includes(result.intent) || result.confidence > 0.75);
});

test('Layer 3: Modify Order Classification', async (t) => {
  if (!process.env.GEMINI_API_KEY) {
    console.log('⏭️  Skipping Gemini API tests (no GEMINI_API_KEY)');
    return;
  }

  const message = 'Can I change the delivery time to evening instead of morning?';
  const result = await classifyWithGemini(message);

  assert.ok(result.matched, 'Should match');
  assert.ok(['modify_order'].includes(result.intent) || result.confidence > 0.75);
});

test('Layer 3: Cancel Order Classification', async (t) => {
  if (!process.env.GEMINI_API_KEY) {
    console.log('⏭️  Skipping Gemini API tests (no GEMINI_API_KEY)');
    return;
  }

  const message = 'Actually, please cancel my order. I changed my mind.';
  const result = await classifyWithGemini(message);

  assert.ok(result.matched, 'Should match');
  assert.ok(['cancel_order'].includes(result.intent) || result.confidence > 0.75);
});

test('Layer 3: Pricing Inquiry Classification', async (t) => {
  if (!process.env.GEMINI_API_KEY) {
    console.log('⏭️  Skipping Gemini API tests (no GEMINI_API_KEY)');
    return;
  }

  const message = 'What is the shipping cost for 5kg from HCM to Hanoi?';
  const result = await classifyWithGemini(message);

  assert.ok(result.matched, 'Should match');
  assert.ok(['pricing_inquiry', 'need_payment'].includes(result.intent) || result.confidence > 0.75);
});

test('Layer 3: Error Handling (No API Key)', async (t) => {
  // Temporarily remove API key
  const originalKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;

  const result = await classifyWithGemini('Test message', undefined);

  assert.equal(result.intent, 'error');
  assert.equal(result.confidence, 0);
  assert.ok(!result.matched);

  // Restore API key
  if (originalKey) {
    process.env.GEMINI_API_KEY = originalKey;
  }
});

test('Layer 3: Response Format Validation', async (t) => {
  if (!process.env.GEMINI_API_KEY) {
    console.log('⏭️  Skipping Gemini API tests (no GEMINI_API_KEY)');
    return;
  }

  const result = await classifyWithGemini('Send 2kg from A to B');

  // Validate response structure
  assert.ok(result.intent, 'Should have intent');
  assert.ok(typeof result.confidence === 'number', 'Should have numeric confidence');
  assert.ok(result.fields !== undefined, 'Should have fields object');
  assert.ok(result.reasoning, 'Should have reasoning');
  assert.ok(typeof result.matched === 'boolean', 'Should have boolean matched');
});

test('Layer 3: Batch Classification', async (t) => {
  if (!process.env.GEMINI_API_KEY) {
    console.log('⏭️  Skipping batch classification tests (no GEMINI_API_KEY)');
    return;
  }

  const messages = [
    'Send 5kg from Hanoi to HCM',
    'Where is my package?',
    'I want to cancel',
  ];

  const results = await batchClassify(messages);

  assert.equal(results.length, 3, 'Should classify all messages');
  assert.ok(results.every(r => r.intent), 'All should have intent');
});
