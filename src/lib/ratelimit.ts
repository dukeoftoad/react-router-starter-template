/**
 * Minimal in-memory sliding-window rate limiter (per process instance).
 * Good enough for a single-user home server; documented as such.
 */

interface Bucket {
  hits: number[];
}

const g = globalThis as unknown as { __nbRateBuckets?: Map<string, Bucket> };
const buckets: Map<string, Bucket> = (g.__nbRateBuckets ??= new Map());

export function rateLimit(key: string, limit: number, windowMs = 60_000): boolean {
  const now = Date.now();
  const bucket = buckets.get(key) ?? { hits: [] };
  bucket.hits = bucket.hits.filter((t) => now - t < windowMs);
  if (bucket.hits.length >= limit) {
    buckets.set(key, bucket);
    return false;
  }
  bucket.hits.push(now);
  buckets.set(key, bucket);

  // opportunistic cleanup to bound memory
  if (buckets.size > 5000) {
    for (const [k, b] of buckets) {
      if (b.hits.length === 0 || now - b.hits[b.hits.length - 1] > windowMs * 4) {
        buckets.delete(k);
      }
    }
  }
  return true;
}

export function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.headers.get("x-real-ip") ?? "local";
}
