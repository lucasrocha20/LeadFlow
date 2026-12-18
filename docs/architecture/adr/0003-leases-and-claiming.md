# ADR 0003 — `SKIP LOCKED` claims, leases, fencing tokens, database clock

- Status: Accepted (2026-12-18)
- Related: workflow-engine.md §5–§6, state-machine.md §2

## Context

Several worker processes must share work without running a step twice at the same time, and a
crashed or stalled worker's step must be recovered. A plain row lock held for a whole step
would keep a transaction open across provider calls.

## Decision

- Claim with one statement: `SELECT … FOR UPDATE SKIP LOCKED` on due `pending` steps, set
  `leased`, owner, `leaseExpiresAt = clock_timestamp() + lease`, `leaseVersion + 1`, and insert
  the `StepAttempt`. The claim commits before any work starts.
- Renew with heartbeats; a reaper returns expired leases to the retry policy.
- `leaseVersion` is a fencing token: every write by a worker requires it; a lost lease makes the
  write affect 0 rows and the whole commit transaction roll back.
- All times come from the database clock.

## Alternatives

- **Advisory locks held for the step**: lost with the session, but tie a connection to every
  in-flight step and give no history.
- **Redis locks (BullMQ's)**: state outside PostgreSQL; no fencing.
- **Leader-based scheduler assigning work**: needs election; `SKIP LOCKED` makes it unnecessary.

## Consequences

- No long transactions; provider calls run with no transaction open.
- A worker that loses its lease may still have made an external call (ADR 0006).
- Verified in Phase 1 against PostgreSQL 17 (disjoint concurrent claims, fencing, expiry and
  reclaim): `docs/architecture/proposal/check-proposal.mjs`.
