/**
 * In-memory sliding-window counters.
 *
 * Login and registration throttles are per process, not persisted: a restart
 * clears them. That is deliberate — persisting them would add a write to every
 * login attempt, and the lockout that matters (the per-account one) already
 * lives in `auth.sqlite`.
 */

type Bucket = { hits: number[] };

export class SlidingWindow {
  private readonly buckets = new Map<string, Bucket>();
  private readonly limit: number;
  private readonly windowMs: number;
  private lastSweep = 0;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  /** Records a hit and returns how long the caller must wait, in ms (0 = allowed). */
  hit(key: string, now = Date.now()): number {
    this.sweep(now);
    const bucket = this.buckets.get(key) ?? { hits: [] };
    const cutoff = now - this.windowMs;
    bucket.hits = bucket.hits.filter((at) => at > cutoff);
    bucket.hits.push(now);
    this.buckets.set(key, bucket);
    if (bucket.hits.length <= this.limit) return 0;
    const oldest = bucket.hits[bucket.hits.length - this.limit - 1] ?? bucket.hits[0];
    return Math.max(1, oldest + this.windowMs - now);
  }

  /** Number of hits still inside the window, without recording a new one. */
  count(key: string, now = Date.now()): number {
    const bucket = this.buckets.get(key);
    if (!bucket) return 0;
    const cutoff = now - this.windowMs;
    return bucket.hits.filter((at) => at > cutoff).length;
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    const cutoff = now - this.windowMs;
    for (const [key, bucket] of this.buckets) {
      if (bucket.hits.length === 0 || bucket.hits[bucket.hits.length - 1] <= cutoff) {
        this.buckets.delete(key);
      }
    }
  }
}

