# ADR 0004 — Transactional outbox; BullMQ for wake-ups only; polling is authoritative

- Status: Accepted (2026-12-18)
- Related: reliability.md §3, workflow-engine.md §7–§8

## Context

Today a handler commits, then enqueues the next job; a crash in between loses the job, and
10-minute sweeps compensate. The plan requires a transactional outbox and allows BullMQ as
transport, but not as the owner of state.

## Decision

- Every transaction that makes a step claimable also inserts an `OutboxMessage`
  (`workflow.step.ready`, `{stepId}`).
- A dispatcher in each worker publishes due rows to the BullMQ queue `workflow.steps`
  (`jobId = outbox-<id>`) and marks them dispatched; failures back off and retry indefinitely.
- A BullMQ consumer claims the named step by id; if it isn't claimable, the message is dropped.
- A poller claims due steps directly from PostgreSQL. It alone guarantees progress; the outbox
  and BullMQ only lower latency.

## Alternatives

- **Polling only**: simplest and correct, but either slow or heavy on the database; doesn't use
  the existing BullMQ infrastructure the plan wants reused.
- **Outbox delivery as the only trigger**: a lost Redis message would strand a step until some
  recovery sweep, the problem being solved.
- **PostgreSQL `LISTEN/NOTIFY`**: transactional, but notifications are lost while a listener is
  disconnected and need a dedicated connection per process; kept as a possible later
  optimization.

## Consequences

- Redis can be down or wiped without losing work; latency rises to the poll interval.
- Two claim paths (poller, claim-by-id) must both be tested, including racing each other.
- The outbox can later carry integration events with the same guarantees.
