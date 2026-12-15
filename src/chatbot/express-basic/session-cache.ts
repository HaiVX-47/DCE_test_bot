/**
 * SESSION CACHE WITH TTL
 * Deduplicates and caches customer messages within 30-minute sessions
 * Prevents redundant API calls for repeated questions
 */

export interface CachedMessage {
  messageHash: string;
  originalMessage: string;
  result: any;
  timestamp: number;
  ttlMs: number;
}

export interface SessionCache {
  customerId: string;
  messages: Map<string, CachedMessage>;
  createdAt: number;
  lastAccessedAt: number;
  ttlMs: number;
}

/**
 * Simple hash function for message deduplication
 */
function hashMessage(message: string): string {
  const normalized = message
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

  // Simple hash: sum of char codes mod large prime
  let hash = 0;
  for (let i = 0; i < normalized.length; i++) {
    hash = ((hash << 5) - hash) + normalized.charCodeAt(i);
    hash = hash & hash; // Convert to 32-bit integer
  }

  return Math.abs(hash).toString(16);
}

/**
 * Session cache manager (single instance per customer)
 */
export class SessionCacheManager {
  private cache: Map<string, SessionCache> = new Map();
  private readonly DEFAULT_TTL_MS = 30 * 60 * 1000; // 30 minutes

  /**
   * Get or create session cache for customer
   */
  getOrCreateSession(customerId: string): SessionCache {
    if (!this.cache.has(customerId)) {
      this.cache.set(customerId, {
        customerId,
        messages: new Map(),
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
        ttlMs: this.DEFAULT_TTL_MS,
      });
    }

    const session = this.cache.get(customerId)!;
    session.lastAccessedAt = Date.now();
    return session;
  }

  /**
   * Check if message is cached and valid
   */
  getCachedResult(customerId: string, message: string): any | null {
    const session = this.cache.get(customerId);
    if (!session) return null;

    // Check if session expired
    const now = Date.now();
    if (now - session.createdAt > session.ttlMs) {
      this.cache.delete(customerId);
      return null;
    }

    // Check if message is cached
    const messageHash = hashMessage(message);
    const cached = session.messages.get(messageHash);

    if (!cached) return null;

    // Check if cache entry expired
    if (now - cached.timestamp > cached.ttlMs) {
      session.messages.delete(messageHash);
      return null;
    }

    return cached.result;
  }

  /**
   * Cache message result
   */
  cacheResult(customerId: string, message: string, result: any, ttlMs?: number): void {
    const session = this.getOrCreateSession(customerId);
    const messageHash = hashMessage(message);

    session.messages.set(messageHash, {
      messageHash,
      originalMessage: message,
      result,
      timestamp: Date.now(),
      ttlMs: ttlMs || session.ttlMs,
    });
  }

  /**
   * Clear expired sessions
   */
  cleanupExpiredSessions(): number {
    let count = 0;
    const now = Date.now();

    for (const [customerId, session] of this.cache.entries()) {
      if (now - session.createdAt > session.ttlMs) {
        this.cache.delete(customerId);
        count++;
      }
    }

    return count;
  }

  /**
   * Get cache statistics
   */
  getStats(): {
    activeSessions: number;
    totalCachedMessages: number;
    totalMemoryBytes: number;
  } {
    let totalMessages = 0;
    let totalBytes = 0;

    for (const session of this.cache.values()) {
      totalMessages += session.messages.size;

      // Rough estimate of memory usage
      for (const cached of session.messages.values()) {
        totalBytes += cached.originalMessage.length * 2; // UTF-16
        totalBytes += JSON.stringify(cached.result).length * 2;
      }
    }

    return {
      activeSessions: this.cache.size,
      totalCachedMessages: totalMessages,
      totalMemoryBytes: totalBytes,
    };
  }

  /**
   * Clear all caches
   */
  clear(): void {
    this.cache.clear();
  }

  /**
   * Calculate cost savings from cache hits
   */
  calculateCostSavings(averageCostPerMessage: number): {
    messageCached: number;
    costSaved: number;
  } {
    let messageCached = 0;

    for (const session of this.cache.values()) {
      messageCached += session.messages.size;
    }

    return {
      messageCached,
      costSaved: messageCached * averageCostPerMessage,
    };
  }
}

/**
 * Global session cache instance
 */
export const globalSessionCache = new SessionCacheManager();

/**
 * Deduplication strategy for similar messages
 */
export interface DeduplicationStrategy {
  similarity(msg1: string, msg2: string): number; // 0-1
  threshold: number; // 0.85 = 85% similar
}

/**
 * Simple Levenshtein distance-based similarity
 */
export function calculateSimilarity(str1: string, str2: string): number {
  const s1 = str1.toLowerCase();
  const s2 = str2.toLowerCase();

  const longer = s1.length > s2.length ? s1 : s2;
  const shorter = s1.length > s2.length ? s2 : s1;

  if (longer.length === 0) return 1.0;

  const editDistance = getEditDistance(longer, shorter);
  return (longer.length - editDistance) / longer.length;
}

/**
 * Calculate Levenshtein distance
 */
function getEditDistance(s1: string, s2: string): number {
  const costs: number[] = [];

  for (let i = 0; i <= s1.length; i++) {
    let lastValue = i;
    for (let j = 0; j <= s2.length; j++) {
      if (i === 0) {
        costs[j] = j;
      } else if (j > 0) {
        let newValue = costs[j - 1];
        if (s1.charAt(i - 1) !== s2.charAt(j - 1)) {
          newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
        }
        costs[j - 1] = lastValue;
        lastValue = newValue;
      }
    }
    if (i > 0) costs[s2.length] = lastValue;
  }

  return costs[s2.length];
}

/**
 * Find similar cached messages
 */
export function findSimilarMessages(
  customerId: string,
  message: string,
  threshold: number = 0.85
): CachedMessage[] {
  const cache = globalSessionCache.getOrCreateSession(customerId);
  const similar: CachedMessage[] = [];

  for (const cached of cache.messages.values()) {
    const similarity = calculateSimilarity(message, cached.originalMessage);
    if (similarity >= threshold) {
      similar.push(cached);
    }
  }

  return similar;
}
