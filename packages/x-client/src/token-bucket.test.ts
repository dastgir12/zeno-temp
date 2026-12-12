import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireLimiter, configureRateLimits, resetRateLimiter, TokenBucket } from './token-bucket.js';

describe('TokenBucket', () => {
  it('returns immediately for the first acquire on a fresh bucket', async () => {
    const b = new TokenBucket(60, 0);
    const t0 = Date.now();
    await b.acquire();
    expect(Date.now() - t0).toBeLessThan(50);
  });

  it('enforces minDelayMs between consecutive acquires', async () => {
    const b = new TokenBucket(60, 200);
    await b.acquire();
    const t0 = Date.now();
    await b.acquire();
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(180);
    expect(elapsed).toBeLessThan(500);
  });

  it('serialises concurrent acquires through the same bucket', async () => {
    const b = new TokenBucket(60, 150);
    const timestamps: number[] = [];
    await Promise.all(Array.from({ length: 3 }, () => b.acquire().then(() => timestamps.push(Date.now()))));
    expect(timestamps.length).toBe(3);
    expect((timestamps[1] ?? 0) - (timestamps[0] ?? 0)).toBeGreaterThanOrEqual(130);
    expect((timestamps[2] ?? 0) - (timestamps[1] ?? 0)).toBeGreaterThanOrEqual(130);
  });

  it('halves throughput after throttle()', async () => {
    // Fake timers: the waits are asserted exactly instead of raced against a
    // loaded machine. Capacity 600/min = 10/s, so one token every 100 ms once
    // the burst is drained; throttled to 300/min it is one every 200 ms.
    vi.useFakeTimers();
    try {
      const b = new TokenBucket(600, 0);
      for (let i = 0; i < 600; i++) await b.acquire(); // drains the burst at t=0

      let first = false;
      const p1 = b.acquire().then(() => (first = true));
      await vi.advanceTimersByTimeAsync(99);
      expect(first).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await p1;
      expect(first).toBe(true);

      b.throttle(0.5, 60_000);
      let second = false;
      const p2 = b.acquire().then(() => (second = true));
      await vi.advanceTimersByTimeAsync(199);
      expect(second).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await p2;
      expect(second).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('module limiter', () => {
  afterEach(() => resetRateLimiter());

  it('is a no-op without an account id', async () => {
    const t0 = Date.now();
    await acquireLimiter(undefined, 'sendDM');
    await acquireLimiter(undefined, 'sendDM');
    expect(Date.now() - t0).toBeLessThan(50);
  });

  it('applies configured pacing per account and operation', async () => {
    configureRateLimits({ sendDM: { capacityPerMin: 60, minDelayMs: 120 } });
    await acquireLimiter('acct', 'sendDM');
    const t0 = Date.now();
    await acquireLimiter('acct', 'sendDM');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    // A different operation on the same account has its own bucket.
    const t1 = Date.now();
    await acquireLimiter('acct', 'followUser');
    expect(Date.now() - t1).toBeLessThan(50);
  });
});
