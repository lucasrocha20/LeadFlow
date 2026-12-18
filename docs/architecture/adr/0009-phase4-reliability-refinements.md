# ADR 0009 — Reliability refinements made while implementing Phase 4

- Status: Accepted (2026-12-18)
- Refines: [0004](0004-outbox-and-transport.md), [0005](0005-retry-policy.md),
  [0006](0006-delivery-semantics.md)
- Related: reliability.md §1, §3, §5, §7

## Context

Implementing the retry manager, the outbox and crash recovery raised five questions that the
Phase 1 records left open. Each one affects later phases: Phase 5 tests against these behaviors,
Phase 6 maps LeadFlow's errors onto them, and Phase 7 reports on them.

## Decisions

1. **Classification API.** Handlers throw `PermanentError` or `RateLimitedError(retryAfterMs)`,
   or supply `classify(err)`. Anything else is retryable. Phase 6 maps `PermanentSendError`,
   `CrmPermanentError` and `CrmRateLimitError` in each handler's `classify`; the adapters
   don't change.
2. **What "outcome unknown" means.** `StepAttempt.outcomeUnknown` is set when an attempt of a
   step with `perform` ends without committing in a way the engine can't see into: its lease
   expired, it timed out, or `commit` failed after `perform` returned. A lease that expires
   before `perform` started is flagged too, because the reaper can't tell the two cases apart.
   It errs towards reporting. An error that `perform` throws itself is _not_ flagged: the
   handler reported the result. `onUnknownOutcome: 'fail'` (per handler) fails such a step
   instead of repeating the call.
3. **Outbox scope.** The only topic is `workflow.step.ready`. Generic domain events are **not**
   published through the outbox yet: no consumer exists, and the plan asks for no speculative
   abstractions. The `topic` column and the dispatcher's topic check leave room for them.
   Rows with an unknown topic are backed off, not dropped.
4. **Dispatcher scope.** A dispatcher can be limited to the workflow types it knows
   (`runTypes`, the worker passes `engine.workflowTypes`). This mirrors the claim filter and
   keeps test runs isolated. A message of a type that no running dispatcher knows is not
   delivered. Nothing runs that type's steps then either.
5. **Resume and retry refresh the schedule.** They move overdue pending steps' `availableAt`
   to now (`GREATEST(availableAt, now)`). The wake-up keys on `availableAt`, and an earlier
   wake-up may have been consumed (a no-op) while the run was paused or failed. With the old
   `availableAt`, the new message would hit the existing key and be skipped.

## Alternatives

- **A separate `resumeCount` in the message key** instead of moving `availableAt`: it needs one
  more column and gives the same result.
- **Never flagging pre-perform crashes**: this would need a durable "perform started" write
  before every external call. That costs one more transaction per attempt only to sharpen a
  metric.
- **A global dispatcher** (no type filter): simpler, but one deployment's dispatcher would
  wake up steps that it can't run, which only wastes work.

## Consequences

- The retry budget, the backoff and the outcome are all visible in PostgreSQL (`StepAttempt`).
- `recoveryStatus()` reports expired leases, overdue steps, unknown outcomes, the outbox
  backlog and stale workers; Phase 7 exposes it in metrics and alerts.
- A resumed run's overdue steps lose their original `availableAt` order relative to each other.
  They are all due at once anyway.
