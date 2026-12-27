/** Limite de pedidos por chave, em memória e com tamanho máximo. */
export interface BoundedRateLimiter {
  checkAndRecord(
    key: string,
    now?: number,
  ): { allowed: boolean; remaining: number; retryAfterSec: number };
  size(): number;
}

interface SlidingCounterBucket {
  windowStart: number;
  count: number;
  prevCount: number;
}

export function createBoundedRateLimiter(options: {
  windowMs: number;
  maxPerWindow: number;
  maxKeys?: number;
}): BoundedRateLimiter {
  const { windowMs, maxPerWindow, maxKeys = 5000 } = options;
  const buckets = new Map<string, SlidingCounterBucket>();
  let lastPruneAt = 0;

  const prune = (now: number) => {
    lastPruneAt = now;
    const expireBefore = now - windowMs * 2;
    for (const [k, b] of buckets.entries()) {
      if (b.windowStart < expireBefore) {
        buckets.delete(k);
      }
    }
    while (buckets.size >= maxKeys) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  };

  return {
    checkAndRecord(key: string, now = Date.now()) {
      const safeKey = String(key || 'unknown').slice(0, 64);
      const currentWindowStart = Math.floor(now / windowMs) * windowMs;
      let bucket = buckets.get(safeKey);

      if (!bucket) {
        if (buckets.size >= maxKeys && now - lastPruneAt > 1_000) {
          prune(now);
        } else if (buckets.size >= maxKeys) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) buckets.delete(oldestKey);
        }
        bucket = { windowStart: currentWindowStart, count: 0, prevCount: 0 };
      } else if (bucket.windowStart !== currentWindowStart) {
        const windowsElapsed = Math.floor((currentWindowStart - bucket.windowStart) / windowMs);
        bucket.prevCount = windowsElapsed === 1 ? bucket.count : 0;
        bucket.count = 0;
        bucket.windowStart = currentWindowStart;
      }

      const elapsedRatio = Math.min(1, Math.max(0, (now - currentWindowStart) / windowMs));
      const weightedCount = bucket.prevCount * (1 - elapsedRatio) + bucket.count;

      if (weightedCount >= maxPerWindow) {
        buckets.delete(safeKey);
        buckets.set(safeKey, bucket);
        const retryAfterSec = Math.max(1, Math.ceil((currentWindowStart + windowMs - now) / 1000));
        return { allowed: false, remaining: 0, retryAfterSec };
      }

      bucket.count += 1;
      buckets.delete(safeKey);
      buckets.set(safeKey, bucket);
      const remaining = Math.max(0, Math.floor(maxPerWindow - (weightedCount + 1)));
      return { allowed: true, remaining, retryAfterSec: 0 };
    },
    size() {
      return buckets.size;
    },
  };
}
