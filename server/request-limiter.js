// Fixed-window request buckets. The caller keys buckets by session identity
// (hashed token) + bucket class, so each user session has its own quota:
// one user/company exhausting theirs never consumes another's. Unauthenticated
// traffic falls back to per-IP buckets in the caller.
export function createRequestLimiter({windowMs = 60000, maxBuckets = 20000,
  now = () => Date.now()} = {}) {
  const buckets = new Map();
  return {
    check(key, limit) {
      const at = now();
      let bucket = buckets.get(key);
      if (!bucket || at >= bucket.reset) {
        bucket = {count: 0, reset: at + windowMs};
        buckets.set(key, bucket);
      }
      bucket.count++;
      if (buckets.size > maxBuckets) {
        for (const [k, v] of buckets) if (v.reset <= at) buckets.delete(k);
        if (buckets.size > maxBuckets) buckets.delete(buckets.keys().next().value);
      }
      return {
        allowed: bucket.count <= limit,
        count: bucket.count,
        remaining: Math.max(0, limit - bucket.count),
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.reset - at) / 1000))
      };
    },
    size: () => buckets.size
  };
}
