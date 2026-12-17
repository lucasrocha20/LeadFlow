// Simulated provider failures for dry-run adapters, configured per integration with
// DRY_RUN_EMAIL_FAILURE, DRY_RUN_WHATSAPP_FAILURE and DRY_RUN_CRM_FAILURE.
//
//   none          every call succeeds (default)
//   temporary     every call fails with a retryable error
//   temporary:N   the first N calls for the same key fail with a retryable error, then succeed
//   permanent     every call fails with a non-retryable error
//   rate_limit    (CRM only) every call fails with a rate-limit error
//   rate_limit:N  (CRM only) the first N calls for the same key are rate limited
//
// The key is the logical operation (a message's dedupe key, or the CRM contact), so
// BullMQ retries of the same job see the same counter and the outcome is deterministic.
// Counters live in the process that makes the call and reset when it restarts.

export type FailureKind = 'temporary' | 'permanent' | 'rate_limit';

export interface FailureSpec {
  kind: FailureKind | 'none';
  /** Only the first `times` calls per key fail; undefined means every call. */
  times?: number;
}

export const MESSAGE_FAILURE_PATTERN = /^(none|permanent|temporary(:\d+)?)$/;
export const CRM_FAILURE_PATTERN = /^(none|permanent|temporary(:\d+)?|rate_limit(:\d+)?)$/;

export function parseFailureSpec(value: string): FailureSpec {
  const [kind = 'none', times] = value.split(':');
  return {
    kind: kind as FailureSpec['kind'],
    ...(times !== undefined && { times: Number(times) }),
  };
}

/** Decides, call by call, whether a simulated call fails. */
export interface FailurePlan {
  /** Counts this call for `key`; returns the failure to simulate, or null for success. */
  next(key: string): { kind: FailureKind; attempt: number } | { kind: null; attempt: number };
}

export function createFailurePlan(spec: FailureSpec = { kind: 'none' }): FailurePlan {
  const attempts = new Map<string, number>();
  return {
    next(key) {
      const attempt = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, attempt);
      if (spec.kind === 'none') return { kind: null, attempt };
      if (spec.times !== undefined && attempt > spec.times) return { kind: null, attempt };
      return { kind: spec.kind, attempt };
    },
  };
}
