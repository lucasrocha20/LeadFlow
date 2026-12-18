// The workflow engine's retry policy (src/workflow/retry.ts): pure backoff and classification.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RETRY_POLICY,
  PermanentError,
  RateLimitedError,
  defaultClassify,
  hasAttemptsLeft,
  resolvePolicy,
  retryDelayMs,
  type RetryPolicy,
} from '../src/workflow/retry.js';

const noJitter: RetryPolicy = {
  maxAttempts: 12,
  initialDelayMs: 1_000,
  multiplier: 2,
  maxDelayMs: 300_000,
  jitter: 0,
};

describe('retryDelayMs', () => {
  it('grows exponentially from the initial delay and stops at the cap', () => {
    expect([1, 2, 3, 4, 5, 9, 10, 11].map((n) => retryDelayMs(noJitter, n))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 256_000, 300_000, 300_000,
    ]);
  });

  it('adds up to the documented budget for database steps (11 delays ≈ 18.5 min)', () => {
    const total = Array.from({ length: 11 }, (_, i) => retryDelayMs(noJitter, i + 1)).reduce(
      (a, b) => a + b,
    );
    expect(total).toBe(1_111_000); // 18 min 31 s
  });

  it('spreads the delay over ±jitter, using the injected random source', () => {
    const policy = { ...noJitter, jitter: 0.2 };
    expect(retryDelayMs(policy, 3, () => 0)).toBe(3_200); // 4000 × 0.8
    expect(retryDelayMs(policy, 3, () => 0.5)).toBe(4_000);
    expect(retryDelayMs(policy, 3, () => 0.999_999)).toBe(4_800); // just under × 1.2
    for (let i = 0; i < 200; i++) {
      const d = retryDelayMs(policy, 10, Math.random);
      expect(d).toBeGreaterThanOrEqual(240_000);
      expect(d).toBeLessThanOrEqual(360_000); // jitter applies after the cap
    }
  });

  it('handles a constant policy, zero delays and huge failure counts', () => {
    expect(retryDelayMs({ ...noJitter, multiplier: 1 }, 7)).toBe(1_000);
    expect(retryDelayMs({ ...noJitter, initialDelayMs: 0 }, 5)).toBe(0);
    expect(retryDelayMs(noJitter, 10_000)).toBe(300_000);
  });

  it('rejects a failure number below 1', () => {
    expect(() => retryDelayMs(noJitter, 0)).toThrow('failure must be ≥ 1');
    expect(() => retryDelayMs(noJitter, 1.5)).toThrow();
  });
});

describe('resolvePolicy', () => {
  it('overrides the base field by field', () => {
    expect(resolvePolicy(DEFAULT_RETRY_POLICY, { maxAttempts: 6, initialDelayMs: 5_000 })).toEqual({
      ...DEFAULT_RETRY_POLICY,
      maxAttempts: 6,
      initialDelayMs: 5_000,
    });
    expect(resolvePolicy(DEFAULT_RETRY_POLICY, undefined)).toEqual(DEFAULT_RETRY_POLICY);
  });

  it.each([
    [{ maxAttempts: 0 }, 'maxAttempts'],
    [{ maxAttempts: 2.5 }, 'maxAttempts'],
    [{ initialDelayMs: -1 }, 'negative'],
    [{ maxDelayMs: -1 }, 'negative'],
    [{ multiplier: 0.5 }, 'multiplier'],
    [{ jitter: 1.5 }, 'jitter'],
    [{ jitter: -0.1 }, 'jitter'],
  ])('rejects %o', (override, message) => {
    expect(() => resolvePolicy(DEFAULT_RETRY_POLICY, override)).toThrow(message);
  });
});

describe('classification', () => {
  it('maps PermanentError, RateLimitedError and everything else', () => {
    expect(defaultClassify(new PermanentError('400 bad recipient'))).toBe('permanent');
    expect(defaultClassify(new RateLimitedError(30_000))).toEqual({ retryAfterMs: 30_000 });
    expect(defaultClassify(new Error('ECONNRESET'))).toBe('retryable');
    expect(defaultClassify('a string')).toBe('retryable');
    expect(new RateLimitedError(5).message).toBe('rate limited; retry after 5 ms');
  });

  it('counts the budget: a failure is retried while failures < maxAttempts', () => {
    expect(hasAttemptsLeft({ maxAttempts: 3 }, 1)).toBe(true);
    expect(hasAttemptsLeft({ maxAttempts: 3 }, 2)).toBe(true);
    expect(hasAttemptsLeft({ maxAttempts: 3 }, 3)).toBe(false);
    expect(hasAttemptsLeft({ maxAttempts: 1 }, 1)).toBe(false);
  });
});
