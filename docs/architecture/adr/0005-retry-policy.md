# ADR 0005 — Engine-owned retries with exponential backoff and error classes

- Status: Accepted (2026-12-18)
- Related: reliability.md §1

## Context

Retries are BullMQ `attempts`/`backoff`, stored in Redis, per queue. The capture and
qualification budget (≈15 s) is shorter than a plausible database outage (gap G5), and only CRM
sync has a dead letter.

## Decision

Each handler declares a `RetryPolicy` (`maxAttempts`, `initialDelayMs`, `multiplier`,
`maxDelayMs`, `jitter`). The engine stores `failures`, `maxAttempts`, `availableAt` and
`lastError` on the step and one `StepAttempt` per try. Errors are classified as retryable,
permanent or rate-limited (with retry-after, not charged to the budget). A terminal failure marks
the step `failed`, runs its `onFailed` hook in the same transaction, and fails the run or
continues per `onFailure`. Operators can retry a failed run.

## Alternatives

- **Keep BullMQ retries**: state stays in Redis.
- **Fixed-interval retries**: hammer providers during outages.
- **Unlimited retries**: hide permanent problems; budgets plus an inspectable `failed` state are
  explicit.

## Consequences

- One mechanism replaces per-queue settings and the CRM-only dead letter.
- Database-only steps get a longer budget (12 failures, ≈18.5 min of delays) than today.
- The backoff function is pure and unit-tested with a seeded random source.
