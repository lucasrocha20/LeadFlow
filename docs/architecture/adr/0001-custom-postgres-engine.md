# ADR 0001 — Custom engine with PostgreSQL as the source of truth

- Status: Accepted (2026-12-18)
- Related: assessment.md §4 (gaps G1, G4, G5, G8), workflow-engine.md

## Context

LeadFlow's execution state (pending work, attempt counts, retry times, locks) lives only in
Redis/BullMQ, while its business state lives in PostgreSQL. A Redis data loss or a short
database outage can strand leads (gap G5, verified). The plan requires an independently
implemented engine that owns workflow state, with PostgreSQL as the source of truth and BullMQ at
most as transport.

## Decision

Build the engine in `src/workflow/` on the existing PostgreSQL database, with its own tables
(`WorkflowRun`, `WorkflowStep`, `StepAttempt`, `OutboxMessage`, `WorkflowWorker`) managed by the
project's migrations and the committed Prisma client. No new runtime dependency.

## Alternatives

- **Temporal / Restate / Inngest**: mature durable execution, but a separate server to run, and
  the plan requires an independent implementation.
- **pg-boss / Graphile Worker**: PostgreSQL job queues; they solve claiming and retries but not
  workflow state, transitions or history, and the plan asks for the engine to own them.
- **BullMQ Flows**: state stays in Redis, the problem being solved.

## Consequences

- One transaction can change business state and workflow state together (no dual write).
- The database carries the polling and row churn; volumes are measured in Phase 5.
- The engine must be built and proven (Phases 2–5), including its failure behavior.
