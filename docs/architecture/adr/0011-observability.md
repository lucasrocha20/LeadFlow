# ADR 0011 — Observability: correlation, attempt metadata, SQL metrics, poison steps, retention

- Status: Accepted (2026-12-18)
- Refines: [0003](0003-leases-and-claiming.md) (reaper), [0008](0008-leadflow-integration.md)
  (correlation, retention), [0010](0010-leadflow-workflow-mapping.md) (open items)
- Related: workflow-engine.md §11, operations.md

## Context

Phase 7 has to let an operator answer, for any run: what happened, on which worker, how many
times, why it failed or waited, and what recovery did. It has to answer it for the system as a
whole too: is work piling up, are workers alive, how much is being retried or failing.
Phase 6 also left two open items: completed runs accumulate, and a step whose `onFailed` hook
throws makes the reaper retry it on every pass.

## Decisions

1. **Correlation ids.** Every run has a `correlationId`: the one given to `start`, else the run's
   own id. A step's context exposes it, and runs started from a step pass it on, so every run
   caused by one lead capture shares one id. Capture passes the HTTP request id. Fastify's
   default ids (`req-1`, `req-2`, … per process) aren't unique across processes or restarts,
   so the app now generates a random UUID per request. Incoming `X-Request-Id` headers aren't
   trusted: they would let a caller choose what appears in logs. CRM sweep runs start their
   own chain.
2. **Attempt metadata.** `StepAttempt` gains `retryAt`, the time the next attempt became due
   when this one was rescheduled or its lease was reassigned, and `metadata` (JSON). A handler
   adds to `metadata` with `ctx.annotate({...})` during `perform`/`commit`; the engine writes it
   when the attempt ends, whatever the outcome. The same rule as run inputs applies: ids and
   names only. Values are capped at 4 KB serialized; larger ones are replaced by a marker.
3. **Structured logs.** Every engine log line carries `event` (a stable name such as
   `step.completed`, `step.rescheduled`, `lease.expired`, `run.state_changed`), plus whichever
   apply of `workflow`, `runId`, `stepId`, `stepKey`, `handler`, `attempt`, `leaseVersion`,
   `workerId`, `correlationId`, `durationMs`. Log messages stay human-readable; tools filter on
   `event`.
4. **Metrics come from SQL over the workflow tables**, computed on request like LeadFlow's
   existing metrics (`src/admin/metrics.ts`). The tables are the source of truth and are shared
   by every worker, so the numbers are correct across processes and restarts without an
   aggregation service. In-process counters would see only one worker and reset on restart. The
   cost is a few indexed queries per request, which is fine for an admin endpoint.
5. **Poison steps are deferred, not dropped.** When the reaper can't end an expired lease
   because the transaction fails (in practice, a failure hook that throws), it pushes that
   step's `leaseExpiresAt` forward by 5 minutes and records the error in `lastError`. The update
   is fenced on the lease version and still-expired lease. The step keeps its state and its
   hook, and recovers by itself once the code is fixed. The metrics count steps that are
   expired-and-deferred, so it is visible. Failing the step without its hook was rejected: the
   hook writes business records (`message_failed`, the CRM park) that would silently be lost.
6. **Retention.** Terminal runs (completed, failed, cancelled) whose `finishedAt` is older than
   `WORKFLOW_RETENTION_DAYS` (default 30; empty keeps them) are deleted by the hourly retention
   task. Steps, attempts and outbox rows cascade. LeadFlow's business history stays in
   `LeadEvent`, so pruning runs loses only execution detail.

## Alternatives

- **OpenTelemetry tracing and Prometheus metrics.** These add dependencies and a collector to run,
  which the project avoids (offline, no new services). The fields above map directly onto trace
  and span attributes if a later phase adds them.
- **A correlation id per lead (the subject).** The subject already groups a lead's runs. The
  correlation id answers a different question: which runs one event caused.
- **Separate metrics tables updated by the engine.** These are more writes on the hot path, and
  a second source of truth to keep consistent.

## Consequences

- One migration (`StepAttempt.retryAt`, `StepAttempt.metadata`, indexes for listing runs by type
  and state and by correlation id).
- `StepContext` gains `correlationId` and `annotate`. Existing handlers are unaffected.
- A deferred poison step holds its run in `running` until the fix ships. That is intended:
  `failed` would claim the failure hook ran.
