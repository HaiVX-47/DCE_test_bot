import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  processMessage,
  processBatch,
  projectAnnualCost,
  generateCostReport,
} from '../src/chatbot/express-basic/service-integration';
import {
  SessionCacheManager,
  calculateSimilarity,
  findSimilarMessages,
  globalSessionCache,
} from '../src/chatbot/express-basic/session-cache';

test('Service Integration: Layer 1 (Regex) Processing', async (t) => {
  const result = await processMessage('Từ Hà Nội đến HCM 5kg sáng mai');

  assert.equal(result.layer, 'regex');
  assert.ok(result.matched);
  assert.equal(result.cost, 0);
  assert.ok(result.data.pickup);
  assert.ok(result.data.destination);
  assert.equal(result.data.weight, 5);
});

test('Service Integration: Layer 2 (Template) Processing', async (t) => {
  const result = await processMessage('Hàng của tôi ở đâu?');

  assert.equal(result.layer, 'template');
  assert.ok(result.matched);
  assert.equal(result.cost, 0);
  assert.equal(result.intent, 'tracking_status');
});

test('Service Integration: Cascading Fallback', async (t) => {
  // Test that service processes messages through layers
  const result = await processMessage('xyzabc pqrstu vwxyz');

  // Should have valid result structure
  assert.ok(result.layer);
  assert.ok(result.intent);
  assert.ok(typeof result.confidence === 'number');
  assert.ok(typeof result.cost === 'number');
});

test('Service Integration: Cost Calculation - 50% Regex', async (t) => {
  const costs = projectAnnualCost(5000, {
    totalMessages: 100,
    layer1_regex: 50,
    layer2_template: 30,
    layer3_gemini25: 15,
    layer4_full_gemini: 5,
    totalCost: 0.0015,
    averageCostPerMessage: 0.000015,
  });

  // 50% × 5000 = 2500 messages/day at $0 = $0
  assert.equal(costs.layer1Cost, 0);
});

test('Service Integration: Cost Calculation - 30% Templates', async (t) => {
  const costs = projectAnnualCost(5000, {
    totalMessages: 100,
    layer1_regex: 50,
    layer2_template: 30,
    layer3_gemini25: 15,
    layer4_full_gemini: 5,
    totalCost: 0.0015,
    averageCostPerMessage: 0.000015,
  });

  // 30% × 5000 = 1500 messages/day at $0 = $0
  assert.equal(costs.layer2Cost, 0);
});

test('Service Integration: Cost Calculation - 15% GEMINI_2.5', async (t) => {
  const costs = projectAnnualCost(5000, {
    totalMessages: 100,
    layer1_regex: 50,
    layer2_template: 30,
    layer3_gemini25: 15,
    layer4_full_gemini: 5,
    totalCost: 0.0015,
    averageCostPerMessage: 0.000015,
  });

  // 15% × 5000 = 750 messages/day × $0.00003 = $0.0225/day = $8.22/year
  assert.ok(costs.layer3Cost > 8 && costs.layer3Cost < 9);
});

test('Service Integration: Annual Cost Projection', async (t) => {
  const costs = projectAnnualCost(5000, {
    totalMessages: 100,
    layer1_regex: 50,
    layer2_template: 30,
    layer3_gemini25: 15,
    layer4_full_gemini: 5,
    totalCost: 0.0015,
    averageCostPerMessage: 0.000015,
  });

  // Total should be ~$32.52/year (97% reduction from $1,260)
  assert.ok(costs.totalAnnualCost > 20 && costs.totalAnnualCost < 50);
});

test('Service Integration: Batch Processing', async (t) => {
  const messages = [
    'Từ Hà Nội đến HCM 5kg',
    'Hàng ở đâu?',
    'Giá bao nhiêu?',
    'Cảm ơn',
  ];

  const { results, metrics } = await processBatch(messages);

  assert.equal(results.length, 4);
  assert.equal(metrics.totalMessages, 4);
  assert.ok(metrics.layer1_regex > 0);
  assert.ok(metrics.layer2_template > 0);
});

test('Session Cache: Create and retrieve', async (t) => {
  const cache = new SessionCacheManager();
  const customerId = 'customer-123';

  const result = { intent: 'test', confidence: 0.95 };
  const message = 'Test message';

  cache.cacheResult(customerId, message, result);
  const cached = cache.getCachedResult(customerId, message);

  assert.deepEqual(cached, result);
});

test('Session Cache: Deduplication via hash', async (t) => {
  const cache = new SessionCacheManager();
  const customerId = 'customer-456';

  const result1 = { intent: 'test1' };
  const result2 = { intent: 'test2' };

  // Same message with different whitespace
  const msg1 = 'Send   5kg   from   HaNoi   to   HCM';
  const msg2 = 'send 5kg from hanoi to hcm';

  cache.cacheResult(customerId, msg1, result1);
  cache.cacheResult(customerId, msg2, result2); // Should overwrite

  const cached = cache.getCachedResult(customerId, msg2);
  assert.deepEqual(cached, result2);
});

test('Session Cache: TTL expiration', async (t) => {
  const cache = new SessionCacheManager();
  const customerId = 'customer-ttl';

  const result = { intent: 'test' };
  const message = 'TTL test';

  // Cache with 1ms TTL (will expire immediately)
  cache.cacheResult(customerId, message, result, 1);

  // Wait a bit to ensure TTL expires
  await new Promise(resolve => setTimeout(resolve, 50));

  const cached = cache.getCachedResult(customerId, message);
  assert.equal(cached, null);
});

test('Session Cache: Cleanup expired sessions', async (t) => {
  const cache = new SessionCacheManager();

  // Create session
  const session = cache.getOrCreateSession('customer-cleanup');

  // Modify TTL to 1ms
  session.ttlMs = 1;

  // Wait for expiration
  await new Promise(resolve => setTimeout(resolve, 50));

  const cleaned = cache.cleanupExpiredSessions();
  assert.equal(cleaned, 1);
});

test('Session Cache: Statistics', async (t) => {
  const cache = new SessionCacheManager();

  cache.cacheResult('cust-1', 'message 1', { data: 'result1' });
  cache.cacheResult('cust-1', 'message 2', { data: 'result2' });
  cache.cacheResult('cust-2', 'message 3', { data: 'result3' });

  const stats = cache.getStats();

  assert.equal(stats.activeSessions, 2);
  assert.equal(stats.totalCachedMessages, 3);
  assert.ok(stats.totalMemoryBytes > 0);
});

test('Session Cache: Cost savings calculation', async (t) => {
  const cache = new SessionCacheManager();

  cache.cacheResult('cust-1', 'msg1', { intent: 'test' });
  cache.cacheResult('cust-1', 'msg2', { intent: 'test' });
  cache.cacheResult('cust-2', 'msg3', { intent: 'test' });

  const savings = cache.calculateCostSavings(0.00003);

  assert.equal(savings.messageCached, 3);
  assert.ok(savings.costSaved > 0);
});

test('Session Cache: Similarity detection', async (t) => {
  const sim1 = calculateSimilarity('send 5kg from hanoi', 'send 5kg from hanoi');
  assert.equal(sim1, 1.0); // Identical

  const sim2 = calculateSimilarity('send 5kg from hanoi', 'send 5kg from hanoi now');
  assert.ok(sim2 > 0.8 && sim2 < 1.0); // Very similar

  const sim3 = calculateSimilarity('send 5kg from hanoi', 'track order');
  assert.ok(sim3 < 0.5); // Quite different
});

test('Session Cache: Find similar messages', async (t) => {
  const customerId = 'cust-similar-' + Date.now();

  // Use globalSessionCache directly for consistency
  globalSessionCache.cacheResult(customerId, 'Send 5kg from Hanoi to HCM', { intent: 'order1' });
  globalSessionCache.cacheResult(customerId, 'send 5kg from hanoi to hcm', { intent: 'order2' });
  globalSessionCache.cacheResult(customerId, 'Track my package', { intent: 'track' });

  const similar = findSimilarMessages(customerId, 'send 5 kg from Hanoi to hcm', 0.85);

  // Should find at least one very similar message
  assert.ok(similar.length >= 1);

  // Clean up
  globalSessionCache.clear();
});

test('Service Integration: Cost Report Generation', async (t) => {
  const report = generateCostReport(5000, {
    totalMessages: 100,
    layer1_regex: 50,
    layer2_template: 30,
    layer3_gemini25: 15,
    layer4_full_gemini: 5,
    totalCost: 0.0015,
    averageCostPerMessage: 0.000015,
  });

  assert.ok(report.includes('ANNUAL COST PROJECTION'));
  assert.ok(report.includes('$'));
  assert.ok(report.includes('97%'));
  assert.ok(report.includes('Layer 1'));
  assert.ok(report.includes('Layer 2'));
  assert.ok(report.includes('Layer 3'));
  assert.ok(report.includes('Layer 4'));
});

test('Session Cache: Clear all caches', async (t) => {
  const cache = new SessionCacheManager();

  cache.cacheResult('cust-1', 'msg1', { intent: 'test' });
  cache.cacheResult('cust-2', 'msg2', { intent: 'test' });

  let stats = cache.getStats();
  assert.equal(stats.activeSessions, 2);

  cache.clear();

  stats = cache.getStats();
  assert.equal(stats.activeSessions, 0);
  assert.equal(stats.totalCachedMessages, 0);
});
