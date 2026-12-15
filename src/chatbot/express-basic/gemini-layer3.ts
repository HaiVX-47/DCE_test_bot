/**
 * LAYER 3: GEMINI_2.5 MICRO-CLASSIFICATION LAYER
 * Fast classification for ambiguous messages using GEMINI Flash-Lite
 * Handles 15% of messages with 75-85% confidence at $0.00003 cost/message
 *
 * Cost: 200 tokens input + 50 tokens output = $0.00003 per classification
 * Example: 5000 messages/day × 15% = 750 messages × $0.00003 = $0.0225/day = $8.22/year
 */

import { GoogleGenAI } from '@google/genai';

export interface Layer3ClassificationResult {
  intent: string;
  confidence: number;
  fields: {
    pickup?: string;
    destination?: string;
    weight?: number;
    weightUnit?: string;
    deliveryTime?: string;
    senderPhone?: string;
    action?: string;
  };
  reasoning: string;
  matched: boolean;
}

/**
 * GEMINI_2.5 System prompt optimized for ultra-fast classification
 * Focus: Intent classification + field extraction in 1 call
 * Token target: ~200 input, ~50 output
 */
const SYSTEM_PROMPT = `You are a shipping intent classifier. Classify customer messages into ONE of these intents:

INTENTS:
1. "new_order" - Customer wants to send something
2. "track_order" - Customer asking about existing shipment status
3. "modify_order" - Customer wants to change/update an order
4. "cancel_order" - Customer wants to cancel
5. "pricing_inquiry" - Customer asking about cost/pricing
6. "contact_update" - Customer providing/updating contact info
7. "contextual_ambiguity" - Temporal/contextual confusion (e.g., "I usually send X, but this time Y")
8. "other" - Doesn't fit above

RESPOND ONLY with valid JSON (no markdown, no explanation):
{
  "intent": "one of the 8 intents above",
  "confidence": 0.75-0.95,
  "fields": {
    "pickup": "extracted source location or null",
    "destination": "extracted destination or null",
    "weight": number or null,
    "weightUnit": "kg|g or null",
    "deliveryTime": "extracted time reference or null",
    "senderPhone": "extracted phone or null",
    "action": "primary action being requested"
  },
  "reasoning": "1 sentence explaining the classification"
}`;

/**
 * Layer 3 Classifier using GEMINI_2.5
 */
export async function classifyWithGemini(
  message: string,
  apiKey?: string
): Promise<Layer3ClassificationResult> {
  const key = apiKey || process.env.GEMINI_API_KEY;

  if (!key) {
    return {
      intent: 'error',
      confidence: 0,
      fields: {},
      reasoning: 'No GEMINI API key available',
      matched: false,
    };
  }

  try {
    const client = new GoogleGenAI({ apiKey: key });

    const result = await client.models.generateContent({
      model: 'gemini-2.5-flash-lite',
      contents: [
        {
          role: 'user',
          parts: [{ text: `${SYSTEM_PROMPT}\n\nMessage to classify: ${message}` }],
        },
      ],
    });
    const responseText = result.text || '';

    // Parse JSON response
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('Invalid JSON response from Gemini');
    }

    const classification = JSON.parse(jsonMatch[0]);

    return {
      intent: classification.intent,
      confidence: classification.confidence,
      fields: classification.fields || {},
      reasoning: classification.reasoning,
      matched: classification.confidence >= 0.75,
    };
  } catch (error) {
    console.error('Gemini Layer 3 error:', error);
    return {
      intent: 'error',
      confidence: 0,
      fields: {},
      reasoning: `Classification failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      matched: false,
    };
  }
}

/**
 * Batch classification for multiple messages
 * Useful for testing and analysis
 */
export async function batchClassify(
  messages: string[],
  apiKey?: string
): Promise<Layer3ClassificationResult[]> {
  const results: Layer3ClassificationResult[] = [];

  for (const message of messages) {
    const result = await classifyWithGemini(message, apiKey);
    results.push(result);
    // Add small delay to avoid rate limiting
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  return results;
}

/**
 * Check if classification is high enough confidence for use
 */
export function isHighConfidenceClassification(result: Layer3ClassificationResult): boolean {
  return result.matched && result.confidence >= 0.80;
}

/**
 * Map Layer 3 intent to unified intent naming
 */
export function mapToUnifiedIntent(layer3Intent: string): string {
  const mapping: Record<string, string> = {
    'new_order': 'shipping_request',
    'track_order': 'tracking_status',
    'modify_order': 'modify_order',
    'cancel_order': 'cancel_order',
    'pricing_inquiry': 'need_payment',
    'contact_update': 'need_contact_info',
    'contextual_ambiguity': 'contextual_ambiguity',
    'other': 'generic_inquiry',
  };

  return mapping[layer3Intent] || 'generic_inquiry';
}

/**
 * Calculate cost of classification
 * Input tokens: ~200, Output tokens: ~50
 * Rate: $0.075/M input, $0.30/M output
 */
export function calculateClassificationCost(inputTokens = 200, outputTokens = 50): number {
  const inputCost = (inputTokens / 1_000_000) * 0.075;
  const outputCost = (outputTokens / 1_000_000) * 0.30;
  return inputCost + outputCost;
}

/**
 * Example: Annual cost for 5000 messages/day, 15% Layer 3
 * 5000 × 0.15 = 750 messages/day
 * 750 × $0.00003 = $0.0225/day
 * $0.0225 × 365 = $8.22/year
 */
export function estimateAnnualCost(messagesPerDay: number, layerPercentage: number): number {
  const messagesPerDayAtLayer = messagesPerDay * layerPercentage;
  const costPerMessage = calculateClassificationCost();
  const costPerDay = messagesPerDayAtLayer * costPerMessage;
  return costPerDay * 365;
}
