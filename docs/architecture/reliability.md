# Workflow Engine — Reliability Design

Phase 1 design: retries and backoff, idempotency, the transactional outbox, crash recovery and
the delivery guarantees. States are defined in [state-machine.md](state-machine.md); the
execution model, schema and leases in [workflow-engine.md](workflow-engine.md).

## 1. Retry and backoff

([ADR 0005](adr/0005-retry-policy.md).) Retries are owned by the engine and stored in
PostgreSQL (`failures`, `maxAttempts`, `availableAt`, `lastError`, plus one `StepAttempt` per
try). BullMQ attempts are not used.

```ts
interface RetryPolicy {
  maxAttempts: number; // failures allowed before the step fails (≥ 1)
  initialDelayMs: number; // delay after the first failure
  multiplier: number; // default 2
  maxDelayMs: number; // cap
  jitter: number; // 0..1, default 0.2: delay × (1 ± jitter), uniformly
}
// delay(n) for the n-th failure (n ≥ 1):
//   min(maxDelayMs, initialDelayMs × multiplier^(n-1)) × (1 + jitter × (2·random − 1))
```

`delay` is a pure function (unit-tested with a seeded random source). It is applied as
`availableAt = clock_timestamp() + delay`, so worker clocks don't matter.

**Error classification** (handler `classify`, with engine defaults):

| Class        | Examples in LeadFlow                                                                                                          | Effect                                                                                   |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| retryable    | network errors, 5xx, 429 without `Retry-After`, timeouts, deadlocks (40P01), serialization failures, database connection loss | `failures + 1`; back to `pending` with backoff, or `failed` when the budget is exhausted |
| permanent    | `PermanentSendError` (4xx, invalid template, no recipient), `CrmPermanentError`, invalid input                                | `failed` at once; `onFailed` hook                                                        |
| rate limited | `CrmRateLimitError(retryAfterMs)`                                                                                             | back to `pending` at `now + retryAfter`; budget not charged                              |
| lease lost   | `LeaseLostError` (fenced write affected 0 rows)                                                                               | nothing to write: another worker owns the step, or the reaper already handled it         |

**Terminal failure**: the step becomes `failed` (immutable), its `onFailed` hook runs in the same
transaction (LeadFlow: `message_failed`, `crm_sync_failed` events), and the run either fails
(`onFailure: 'fail_run'`; its pending steps stay pending, not claimable) or continues. Failed runs are listed by the
admin API (Phase 7) and can be retried by an operator (`failed → running`, failed steps back to
`pending` with a fresh budget).

Defaults proposed for LeadFlow (carried over from today's BullMQ settings, except where the
assessment found them too short):

| Step                                 | maxAttempts | initial | cap   | Why                                                                                                                         |
| ------------------------------------ | ----------- | ------- | ----- | --------------------------------------------------------------------------------------------------------------------------- |
| `qualify`, `plan-contact`, `advance` | 12          | 1 s     | 5 min | Database-only work; today's ≈15 s budget let a short outage strand leads (gap G5). 11 delays add up to ≈18.5 min of outage. |
| `send` (messages and rep alerts)     | 6           | 5 s     | 2 min | Same as today (≈2.5 min).                                                                                                   |
| `sync` (`crm-sync`)                  | 8           | 30 s    | 1 h   | Same as today (≈64 min).                                                                                                    |

## 2. Idempotency strategy

Six layers, each with its own key:

| Layer                     | Key                                                                                                                | Mechanism                                                                                                                                                                | Prevents                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Incoming event            | today's `LeadEvent.dedupeKey` (`<source>:<externalId>`, `reply:<channel>:<id>`)                                    | unique index, unchanged                                                                                                                                                  | the same webhook creating two leads or replies                          |
| Run creation              | `(type, idempotencyKey)`, derived from the triggering event (`captured:<event id>`)                                | unique index, `ON CONFLICT DO NOTHING`, existing run returned                                                                                                            | duplicate logical workflows                                             |
| Step registration         | `(runId, key)`                                                                                                     | unique index, `ON CONFLICT DO NOTHING`                                                                                                                                   | a step registered twice (e.g. a commit retried after a lost connection) |
| Step execution (internal) | step id + `leaseVersion`                                                                                           | fenced commit; `completed` immutable                                                                                                                                     | committed internal writes repeated                                      |
| External call             | `ctx.idempotencyKey` = the step's business key (`first-contact:<lead>:<channel>`, `follow-up:<enrollment>:<step>`) | passed to providers that support it (Resend `Idempotency-Key`, 24 h); today's `LeadEvent` dedupe key is also checked before sending                                      | a repeated provider call, **only where the provider dedupes**           |
| Outbox                    | `messageKey` = `ready:<stepId>:<availableAt ms>`; BullMQ `jobId` = `outbox-<id>`                                   | unique `messageKey` with `ON CONFLICT DO NOTHING` (producer); `jobId` dedupes a republished row (broker); claim-by-id is a no-op unless the step is claimable (consumer) | duplicate wake-ups running a step twice                                 |

Run creation happens **inside the business transaction** that causes it (capture, the first
contact's commit), so there is no window where the business fact exists without its workflow,
or the reverse. This removes today's dual write (enqueue after commit) and the sweeps that
compensate for it.

## 3. Transactional outbox

([ADR 0004](adr/0004-outbox-and-transport.md).) Every transaction that makes a step claimable
(start, step registration, retry scheduling, resume, operator retry) inserts an
`OutboxMessage` (`topic = 'workflow.step.ready'`, `payload = {stepId, availableAt}`,
`availableAt = step.availableAt`, `messageKey = ready:<stepId>:<availableAt ms>`). Each of those
transitions sets a new `availableAt`, so the key identifies one wake-up; the insert uses
`ON CONFLICT DO NOTHING`.

**Dispatcher** (each worker process):

1. `SELECT … FROM "OutboxMessage" WHERE "dispatchedAt" IS NULL AND "availableAt" <= clock_timestamp() ORDER BY id LIMIT n FOR UPDATE SKIP LOCKED`.
2. Publish each to BullMQ (`workflow.steps`, `jobId = outbox-<id>`, delay 0).
3. Success: `dispatchedAt = clock_timestamp()`. Failure: `attempts + 1`, `lastError`,
   `availableAt = now + backoff` (capped at 1 min, never given up: the poller covers the step
   meanwhile).
4. Commit. Rows dispatched more than 7 days ago are deleted by housekeeping.

| Failure                                            | Result                                                                                                            |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Crash before the business transaction commits      | No state, no outbox row.                                                                                          |
| Crash after commit, before dispatch                | Row stays pending; any dispatcher sends it later; the poller may run the step first.                              |
| Crash after publish, before `dispatchedAt` commits | Republished; BullMQ dedupes by `jobId` while it retains the job; otherwise the consumer's claim-by-id is a no-op. |
| Redis down                                         | Dispatch fails and backs off; the poller runs due steps.                                                          |
| Redis loses its data                               | Wake-ups lost; the poller runs due steps. No state lost.                                                          |

Delivery to BullMQ is at-least-once; consumers are idempotent. **Correctness never depends on
the outbox being delivered**: it only reduces latency. The outbox table is also the place to
publish integration events later, with the same guarantees.

## 4. Guarantees

| #   | Guarantee                                                                                                                                                                                                     | Scope                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| R1  | A run, once `start()` commits, survives any process crash and any Redis data loss.                                                                                                                            | internal                      |
| R2  | At any moment at most one worker holds a valid lease on a step.                                                                                                                                               | internal                      |
| R3  | A step's commit-phase writes are committed at most once, and exactly once if the step completes. A completed step never runs again.                                                                           | internal ("effectively once") |
| R4  | A logical run (type + idempotency key) and a logical step (run + key) are created once.                                                                                                                       | internal                      |
| R5  | A due, pending step of a running run is claimed within one poll interval of a worker with its handler being up and PostgreSQL reachable.                                                                      | internal                      |
| R6  | Every failure is recorded (attempt row), retried per policy, and ends `completed` or `failed`; nothing is retried forever or silently dropped.                                                                | internal                      |
| R7  | A step's `perform` (external call) runs **at least once** per completed step, and more than once only when an attempt ended without committing after the call (crash, timeout, lost lease, database failure). | external                      |

**Not guaranteed: exactly-once delivery to external systems.** It would need the provider to
take part in a transaction or to dedupe on our key forever. Resend dedupes the same
`Idempotency-Key` for 24 hours, which covers every retry inside that window; WhatsApp Cloud API
and HubSpot notes have no such key, so a crash between the call and the commit can duplicate
one message or one note. This is the same window as today, now detected and recorded
(`lease_expired` attempt on a step with `perform`), instead of invisible.

## 5. Crash recovery

| #   | Failure point                                                                 | What survives                          | Recovery                                                                                                                                                            | Duplicate risk              |
| --- | ----------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| C1  | Before the claim commits                                                      | nothing changed                        | step still `pending`; claimed again                                                                                                                                 | none                        |
| C2  | After the claim, before `perform`                                             | `leased`, attempt `running`            | reaper after `leaseExpiresAt`: attempt `lease_expired`, step `pending` with backoff (or `failed` if the budget is exhausted)                                        | none                        |
| C3  | During or after `perform`, before the commit transaction commits              | same as C2                             | same as C2; the retry calls the provider again with the same idempotency key                                                                                        | **external only** (R7)      |
| C4  | During the commit transaction                                                 | PostgreSQL rolls it back atomically    | same as C2                                                                                                                                                          | external only               |
| C5  | After the commit, before the outbox wake-up is dispatched                     | committed step, next steps, outbox row | dispatcher or poller                                                                                                                                                | none                        |
| C6  | Worker paused (GC, network partition) past its lease, then resumes            | another worker may have the step       | old worker's heartbeat or commit affects 0 rows → `LeaseLostError` → rollback; its signal is aborted                                                                | external only               |
| C7  | PostgreSQL unavailable                                                        | everything committed                   | claims, heartbeats and commits fail; workers back off; in-flight attempts abort when their lease can't be renewed; after recovery the reaper handles expired leases | external only (C3)          |
| C8  | PostgreSQL restarts mid-transaction                                           | committed state                        | transactions in flight are rolled back; as C7                                                                                                                       | external only               |
| C9  | Redis unavailable or data lost                                                | everything                             | poller; dispatcher backs off                                                                                                                                        | none                        |
| C10 | Whole application restart                                                     | everything committed                   | new worker ids; old leases expire and are reaped; due steps claimed                                                                                                 | as C3 for interrupted calls |
| C11 | Crash during a run transition (cancel, pause, complete)                       | the transition committed or not at all | conditional writes make a retry of the transition a no-op or valid                                                                                                  | none                        |
| C12 | Clock skew between workers                                                    | —                                      | not a failure: all comparisons use the database clock                                                                                                               | none                        |
| C13 | Recovery itself fails (a failure hook throws while the reaper fails the step) | the step, its lease and its run        | the reaper defers the step for 5 minutes (`lastError` = `recovery failed: …`, counted as `poisonSteps`) and recovers it once the hook works (ADR 0011)              | none                        |

**Step outcome unknown.** For C3/C4/C6 the engine can't know whether the provider acted. Policy:
retry with the same idempotency key (deduped by Resend, repeated by WhatsApp and HubSpot), and
count it in the `outcome_unknown` metric (Phase 7) so duplicates can be investigated. A handler
can declare `perform` non-repeatable to fail the step instead of retrying after an unknown
outcome; no LeadFlow step needs that today.

### Recovery mechanisms at a glance

| Mechanism                      | Recovers from                                                   | Where                                | Runs                                |
| ------------------------------ | --------------------------------------------------------------- | ------------------------------------ | ----------------------------------- |
| Poller (`claimDue`)            | lost or late wake-ups, Redis down, restarts                     | `worker.ts`                          | every 1–5 s per worker              |
| Reaper (`reapExpiredLeases`)   | crashed, hung or partitioned workers; lost database mid-attempt | `engine.ts`                          | every 5 s per worker                |
| Lease fencing (`leaseVersion`) | a stale worker writing after it lost its lease                  | `repository.ts` (every worker write) | on every write                      |
| Heartbeat abort                | a worker that can't renew its lease stops its own attempt       | `engine.ts` `runLease`               | every `leaseMs / 3`                 |
| Retry with backoff             | transient provider and database errors                          | `retry.ts`, `engine.ts`              | per failed attempt                  |
| Bookkeeping retries            | dead pooled connections after a database restart                | `engine.ts` (`bookkeeping`)          | up to 4 tries per bookkeeping write |
| Outbox dispatcher              | wake-ups not delivered (crash after commit, Redis down)         | `outbox.ts`                          | continuously, with backoff          |
| Poison-step deferral           | recovery that throws (C13)                                      | `engine.ts` `deferPoison`            | per failed reap, every 5 min        |
| Graceful release               | shutdown with steps in flight                                   | `worker.ts` `stop`                   | on SIGTERM                          |
| Operator retry/resume          | failed or paused runs after the cause is fixed                  | admin API, `engine.retry`/`resume`   | on demand                           |

What recovery has left to do at any moment: `recoveryStatus()` and
`GET /admin/api/workflows/recovery` ([operations.md](operations.md)).

## 6. Failure-injection points for Phase 5

The design exposes hooks so each row of §5 can be tested deterministically: a `faults` option
on the executor (`afterClaim`, `afterPerform`, `beforeCommit`, `afterCommit`), the existing
dry-run provider failures and latency, child-process `SIGKILL` (as in
`test/e2e/crash-recovery.test.ts`), and stopping/starting the test PostgreSQL and Redis
connections. Phase 5 lists the scenarios.

## 7. Implementation status

Implemented in Phase 4 (decisions refined in [ADR 0009](adr/0009-phase4-reliability-refinements.md)).

| Area                | Implementation                                                                                                                                                                                                                                  | Tests                                        |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Retry policy        | `retry.ts` (pure): `RetryPolicy`, `retryDelayMs` (injectable random), `resolvePolicy` (validated when the engine is created), `DEFAULT_RETRY_POLICY` (3 attempts, 1 s, ×2, 5 min cap, ±20 %); per handler `retry`, per engine `retry`           | `test/workflow-retry.test.ts`                |
| Classification      | `PermanentError`, `RateLimitedError(retryAfterMs)`, handler `classify`; everything else is retryable                                                                                                                                            | `test/db/workflow-reliability.test.ts`       |
| Retry scheduling    | `availableAt = clock_timestamp() + delay`, for handler errors, timeouts **and** reaped leases; rate limits don't charge the budget; terminal failure runs `onFailed` and fails the run (or continues)                                           | same                                         |
| Outbox              | `OutboxMessage` (migration `20261219100000_workflow_outbox`); written by start (also inside a caller's transaction), continuations, retry scheduling, release, reaping, resume and operator retry; `messageKey` dedupes                         | same                                         |
| Dispatcher          | `outbox.ts`: `SKIP LOCKED` batches, publish, then mark dispatched in the same transaction; failures back off (1 s doubling, 1 min cap, never dropped); `nudge()` after commits; hourly prune of messages dispatched > 7 days ago                | same + `workflow-scheduler.test.ts` (BullMQ) |
| Consumer dedupe     | BullMQ `jobId = outbox-<id>`; a claim by id is a no-op unless the step is claimable                                                                                                                                                             | same                                         |
| Outcome unknown     | `StepAttempt.outcomeUnknown`; `onUnknownOutcome: 'retry' \| 'fail'`                                                                                                                                                                             | same                                         |
| Recovery report     | `recovery.ts` `recoveryStatus()`: expired leases, overdue steps, unknown outcomes, outbox backlog, stale workers                                                                                                                                | same                                         |
| Bookkeeping retries | the engine's own fenced transactions after an attempt (record failure, reschedule, release) are retried up to 4 times, so dead pooled connections after a database restart don't leave a step leased until its lease expires (found in Phase 5) | `workflow-failures.test.ts`                  |
| Consistency check   | `consistency.ts` `checkConsistency()`: nine invariants across runs, steps and attempts (read-only)                                                                                                                                              | `workflow-failures.test.ts`                  |
| Fault injection     | engine `faults` (`afterClaim`, `afterPerform`, `beforeCommit`, `afterCommit`); a `SimulatedCrash` stops the attempt with no writes and no cleanup, like a process dying                                                                         | same                                         |

Crash points verified (§5): C2 (`afterClaim`), C3 (`afterPerform`: the call repeats with the same
key, the commit happens once), C4 (`beforeCommit`: atomic rollback), C5 (`afterCommit`: nothing
re-executed), C6 (Phase 3 fencing tests), C10 (a worker dies across 12 runs; a restarted
worker completes all 24 steps, each commit exactly once), and C11 (a crashed cancel leaves the old
state). C7/C8 (PostgreSQL outages and restarts) were verified in Phase 5: see [failure-testing.md](failure-testing.md).

**External delivery limitation** (unchanged, R7). The engine repeats an external call whose
outcome is unknown, with the same `ctx.idempotencyKey`. Only providers that dedupe on that key
make the repeat harmless. Every such case is recorded (`outcomeUnknown`) and counted by
`recoveryStatus()`, so duplicates can be investigated. A handler whose call must not be repeated
sets `onUnknownOutcome: 'fail'`.

## 8. Known limitations

- External delivery is at-least-once (R7); duplicates are possible for WhatsApp and HubSpot in
  the C3/C4/C6 windows, and for Resend after 24 h.
- Throughput is bounded by PostgreSQL. Expected LeadFlow volume (hundreds to thousands of leads
  a day) is far below it: about 300 engine steps/s were measured in Phase 8
  ([final-report.md §7](final-report.md#7-throughput-and-latency)).
- Scheduling precision is the poll interval (≤ 5 s idle) unless the BullMQ wake-up arrives
  first.
- A step already leased when its run is cancelled finishes (its sends re-check eligibility).

The full list, including observability and the LeadFlow integration: [limitations.md](limitations.md).
