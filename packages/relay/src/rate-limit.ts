/**
 * The relay is an unauthenticated public pipe, so caps live here rather than only
 * at the edge — a self-hosted deployment behind no CDN inherits the same limits.
 */

/** Refills continuously at `ratePerSec`, capped at `burst`. */
export class TokenBucket {
  private tokens: number;
  private lastRefillAt: number;

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
    now: number,
  ) {
    this.tokens = burst;
    this.lastRefillAt = now;
  }

  tryConsume(now: number, cost = 1): boolean {
    const elapsedSec = Math.max(0, now - this.lastRefillAt) / 1000;
    this.tokens = Math.min(this.burst, this.tokens + elapsedSec * this.ratePerSec);
    this.lastRefillAt = now;

    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}

/**
 * Fixed-window counter keyed by client IP.
 *
 * IPs are held only as map keys for the length of one window and are never
 * written to a log line.
 */
export class WindowedCounter {
  private windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  tryIncrement(key: string, now: number): boolean {
    const existing = this.windows.get(key);
    if (!existing || now >= existing.resetAt) {
      this.windows.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    if (existing.count >= this.limit) return false;
    existing.count += 1;
    return true;
  }

  sweep(now: number): void {
    for (const [key, window] of this.windows) {
      if (now >= window.resetAt) this.windows.delete(key);
    }
  }
}
