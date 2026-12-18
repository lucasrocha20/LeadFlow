// Retry policy of the workflow engine (docs/architecture/reliability.md §1, ADR 0005). Pure:
// no database, no clock; randomness is injected so tests are deterministic.

export interface RetryPolicy {
  /** Failures allowed before the step fails (≥ 1). Rate limits and releases don't count. */
  maxAttempts: number;
  /** Delay after the first failure. */
  initialDelayMs: number;
  /** Growth per further failure (≥ 1). */
  multiplier: number;
  /** Cap on any single delay. */
  maxDelayMs: number;
  /** 0..1: the delay is spread uniformly over ±jitter of its value. */
  jitter: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  initialDelayMs: 1_000,
  multiplier: 2,
  maxDelayMs: 5 * 60_000,
  jitter: 0.2,
};

/** A failure that retrying won't fix: the step fails at once. */
export class PermanentError extends Error {
  override name = 'PermanentError';
}

/** The other side asked us to wait: retried after `retryAfterMs`, without charging the budget. */
export class RateLimitedError extends Error {
  override name = 'RateLimitedError';
  constructor(
    readonly retryAfterMs: number,
    message = `rate limited; retry after ${retryAfterMs} ms`,
  ) {
    super(message);
  }
}

export type ErrorClass = 'retryable' | 'permanent' | { retryAfterMs: number };

/** Default classification: PermanentError → permanent, RateLimitedError → rate limited. */
export function defaultClassify(err: unknown): ErrorClass {
  if (err instanceof PermanentError) return 'permanent';
  if (err instanceof RateLimitedError) return { retryAfterMs: err.retryAfterMs };
  return 'retryable';
}

export function resolvePolicy(
  base: RetryPolicy,
  override: Partial<RetryPolicy> | undefined,
): RetryPolicy {
  const policy = { ...base, ...override };
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    throw new Error(`retry maxAttempts must be an integer ≥ 1 (got ${policy.maxAttempts})`);
  }
  if (policy.initialDelayMs < 0 || policy.maxDelayMs < 0) {
    throw new Error('retry delays must not be negative');
  }
  if (policy.multiplier < 1) throw new Error('retry multiplier must be ≥ 1');
  if (policy.jitter < 0 || policy.jitter > 1) throw new Error('retry jitter must be within 0..1');
  return policy;
}

/**
 * Delay before the next attempt after the `failure`-th failure (1-based):
 * min(maxDelayMs, initialDelayMs × multiplier^(failure-1)) × (1 ± jitter), never negative.
 * `random` returns a number in [0, 1).
 */
export function retryDelayMs(
  policy: RetryPolicy,
  failure: number,
  random: () => number = Math.random,
): number {
  if (!Number.isInteger(failure) || failure < 1) throw new Error('failure must be ≥ 1');
  const base = Math.min(
    policy.maxDelayMs,
    policy.initialDelayMs * policy.multiplier ** (failure - 1),
  );
  const spread = policy.jitter * (2 * random() - 1);
  return Math.max(0, Math.round(base * (1 + spread)));
}

/** Whether a failure leaves budget for another attempt. `failures` counts the new one. */
export const hasAttemptsLeft = (policy: Pick<RetryPolicy, 'maxAttempts'>, failures: number) =>
  failures < policy.maxAttempts;
