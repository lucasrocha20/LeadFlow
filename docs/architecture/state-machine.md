# Workflow Engine — State Machine

Phase 1 design. Defines every state and every allowed transition of workflow runs, steps and
attempts. Anything not listed here is invalid and is rejected (see [Enforcement](#enforcement)).

Related: [workflow-engine.md](workflow-engine.md) (execution model, schema, leases),
[reliability.md](reliability.md) (retries, idempotency, outbox, recovery),
[ADR 0007](adr/0007-state-machine-enforcement.md).

## 1. Workflow run

A **run** is one execution of a workflow definition for one business key (for example, one lead
submission). It is created already `running`, together with its first steps, in one transaction.

| State       | Meaning                                                                                               | Terminal                          |
| ----------- | ----------------------------------------------------------------------------------------------------- | --------------------------------- |
| `running`   | Steps may be claimed and executed.                                                                    | no                                |
| `paused`    | An operator paused it. Pending steps stay pending and aren't claimed; a step already leased finishes. | no                                |
| `completed` | Every step reached a terminal state and none failed the run.                                          | yes                               |
| `failed`    | A step failed terminally with `onFailure: 'fail_run'`. Pending steps stay pending (not claimable).    | yes, until an operator retries it |
| `cancelled` | Cancelled by an operator or by business logic (for example, the lead replied).                        | yes                               |

```mermaid
stateDiagram-v2
  [*] --> running: start (idempotent per type + idempotencyKey)
  running --> paused: pause
  paused --> running: resume
  running --> completed: last non-terminal step finished, no run failure
  running --> failed: step failed terminally (onFailure = fail_run)
  paused --> failed: step in flight failed (onFailure = fail_run)
  running --> cancelled: cancel
  paused --> cancelled: cancel
  failed --> running: operator retry
  completed --> [*]
  cancelled --> [*]
```

| From                | To          | Trigger                                    | Actor                        | Guard and side effects (same transaction)                                                                                                     |
| ------------------- | ----------- | ------------------------------------------ | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| —                   | `running`   | `start()`                                  | business code (e.g. capture) | `INSERT … ON CONFLICT (type, idempotencyKey) DO NOTHING`; inserts the first steps and their outbox rows. A conflict returns the existing run. |
| `running`           | `paused`    | `pause(runId)`                             | operator / business          | Row lock on the run. No step changes.                                                                                                         |
| `paused`            | `running`   | `resume(runId)`                            | operator / business          | Row lock. Overdue pending steps get `availableAt = now` and become claimable at once; one outbox wake-up per pending step.                    |
| `running`           | `completed` | step reaches a terminal state              | engine                       | No `pending` or `leased` steps remain, and no step failed with `fail_run`. Sets `finishedAt` and `result`.                                    |
| `running`, `paused` | `failed`    | step `failed` with `onFailure: 'fail_run'` | engine                       | Pending steps stay pending and are not claimed (the run isn't `running`), so a retry resumes them. Sets `finishedAt`, `error`.                |
| `running`, `paused` | `cancelled` | `cancel(runId, reason)`                    | operator / business          | Cancels `pending` steps. `leased` steps are left to finish (see §2). Sets `finishedAt`, `error = reason`.                                     |
| `failed`            | `running`   | `retry(runId)`                             | operator                     | Failed steps go back to `pending` with a fresh failure budget; cancelled steps stay cancelled. Clears `finishedAt`.                           |

Same-state updates are allowed only in non-terminal states (e.g. `updatedAt`). `completed` and
`cancelled` runs are immutable; they can only be deleted (erasure, retention).

## 2. Workflow step

A **step** is one durable unit of work in a run, identified by a deterministic `key`
(`qualify`, `send:email`, `follow-up:2`). Its handler is looked up by `handler` name.

| State       | Meaning                                                                            | Terminal                               |
| ----------- | ---------------------------------------------------------------------------------- | -------------------------------------- |
| `pending`   | Waiting until `availableAt` (first run, retry backoff, or a scheduled delay).      | no                                     |
| `leased`    | Claimed by one worker until `leaseExpiresAt`; `leaseVersion` identifies the lease. | no                                     |
| `completed` | The handler committed. Its committed writes are never repeated.                    | yes                                    |
| `failed`    | Permanent error or retry budget exhausted.                                         | yes, until an operator retries the run |
| `cancelled` | The run was cancelled, failed or finished before the step ran.                     | yes                                    |

```mermaid
stateDiagram-v2
  [*] --> pending: registered (idempotent per runId + key)
  pending --> leased: claim (due, run running, handler registered)
  leased --> completed: commit with current leaseVersion
  leased --> pending: retryable error / timeout / rate limit / lease expired / released
  leased --> failed: permanent error or budget exhausted
  leased --> cancelled: lease expired while the run is cancelled
  pending --> cancelled: run cancelled
  failed --> pending: operator retry of the run
  completed --> [*]
  cancelled --> [*]
```

| From      | To          | Trigger                                                        | Guard (in the `UPDATE … WHERE`)                                                                                              | Side effects (same transaction)                                                                                                                                                    |
| --------- | ----------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| —         | `pending`   | registered by `start()` or by a completing step                | `ON CONFLICT (runId, key) DO NOTHING`; run not terminal                                                                      | outbox `workflow.step.ready` row                                                                                                                                                   |
| `pending` | `leased`    | claim                                                          | `state = 'pending' AND availableAt <= now AND run.state = 'running' AND handler = ANY(registered)`, `FOR UPDATE SKIP LOCKED` | `leaseVersion + 1`, `attempts + 1`, owner, expiry; `StepAttempt` row `running`                                                                                                     |
| `leased`  | `leased`    | heartbeat                                                      | `leaseVersion = v`                                                                                                           | `leaseExpiresAt = now + lease`                                                                                                                                                     |
| `leased`  | `completed` | handler committed                                              | `state = 'leased' AND leaseVersion = v`                                                                                      | handler's business writes; `output`; next steps + outbox rows (unless the run was cancelled; a paused or failed run keeps them pending); attempt `succeeded`; run completion check |
| `leased`  | `pending`   | retryable error, timeout                                       | `leaseVersion = v`, `failures + 1 < maxAttempts`                                                                             | `failures + 1`, `availableAt = now + backoff`; attempt `retryable_error` / `timed_out`; outbox row                                                                                 |
| `leased`  | `pending`   | rate limited                                                   | `leaseVersion = v`                                                                                                           | `availableAt = now + retryAfter`, budget unchanged; attempt `rate_limited`; outbox row                                                                                             |
| `leased`  | `pending`   | lease expired (reaper)                                         | `leaseExpiresAt < now`, `failures + 1 < maxAttempts`, run `running`/`paused`                                                 | `failures + 1`, backoff; attempt `lease_expired`                                                                                                                                   |
| `leased`  | `pending`   | released on graceful shutdown                                  | `leaseVersion = v`                                                                                                           | budget unchanged; attempt `released`                                                                                                                                               |
| `leased`  | `failed`    | permanent error, or the failure above would exhaust the budget | `leaseVersion = v` (or expired, for the reaper)                                                                              | handler `onFailed` hook (e.g. `message_failed` event); attempt outcome; run → `failed` if `onFailure: 'fail_run'`, else run completion check                                       |
| `leased`  | `cancelled` | reaper finds an expired lease in a cancelled run               | `leaseExpiresAt < now`, run cancelled                                                                                        | attempt `lease_expired`                                                                                                                                                            |
| `pending` | `cancelled` | run cancelled / failed / completed                             | run lock held                                                                                                                | —                                                                                                                                                                                  |
| `failed`  | `pending`   | operator retry of the run                                      | run `failed` → `running` in the same transaction                                                                             | `failures = 0`, `availableAt = now`; outbox row                                                                                                                                    |

**A leased step is never cancelled while its lease is valid.** Its worker may already have
called a provider; cancelling it would make the worker's commit fail and lose the record of what
was sent. It completes normally, and because the run is cancelled its `next` steps are discarded
(logged). A step that finishes while its run is paused or failed keeps its `next` steps; they
stay pending until the run is resumed or retried. Business handlers re-check eligibility at run time anyway (e.g. `sendMessage` checks
the lead's status and consent).

`completed`, `cancelled` and `failed` steps are immutable except for the operator retry
`failed → pending`.

## 3. Step attempt

Every claim creates one `StepAttempt` row (`number = attempts` after the claim). It is the
execution history; it is never updated after it finishes.

| Outcome           | Set when                                                        | Counts against the budget |
| ----------------- | --------------------------------------------------------------- | ------------------------- |
| `running`         | the claim commits                                               | —                         |
| `succeeded`       | the step commits                                                | —                         |
| `retryable_error` | the handler threw a retryable error                             | yes                       |
| `permanent_error` | the handler threw a permanent error                             | (fails the step)          |
| `timed_out`       | the handler exceeded `timeoutMs`                                | yes                       |
| `rate_limited`    | the handler signalled a rate limit with a retry-after           | no                        |
| `lease_expired`   | the reaper found the lease expired (crash, hang, lost database) | yes                       |
| `released`        | the worker gave the step back on graceful shutdown              | no                        |

`running → <outcome>` is the only transition. At most one attempt per step is `running`
(partial unique index). A trigger rejects any change to a finished attempt.

Besides its outcome, an attempt records its worker, lease version, start and finish times, the
error, `outcomeUnknown`, `retryAt` (when the next attempt became due, if this one was
rescheduled or its lease reassigned), and `metadata`: what the handler noted with
`ctx.annotate()`, ids and names only ([ADR 0011](adr/0011-observability.md)). The metadata is
written in the transaction that ends the attempt, before the outcome, because finished attempts
are immutable.

A step can stay `leased` past its lease without a new attempt: the reaper defers a **poison
step** (its recovery throws) by moving `leaseExpiresAt` forward (`leased → leased`), and its
running attempt stays open until recovery succeeds.

For a step whose handler calls an external system, a `lease_expired` attempt means **the outcome
of that call is unknown**: the worker may have died before, during or after it. See
[reliability.md §5](reliability.md#5-crash-recovery).

## 4. Enforcement

Three layers, so that an invalid transition can't commit even from buggy code:

1. **Domain module** (`src/workflow/transitions.ts`, Phase 2): a pure transition table with the
   rows above; every engine operation asks it before writing. Unit-tested exhaustively (every
   `from × to` pair).
2. **Conditional writes**: every engine `UPDATE` names the expected from-state (and, for a
   worker, its `leaseVersion`) in its `WHERE`, and checks the row count. A concurrent change
   makes the write affect 0 rows instead of overwriting.
3. **Database triggers** (`docs/architecture/proposal/extras.sql`): `BEFORE UPDATE` triggers on
   `WorkflowRun` and `WorkflowStep` raise `check_violation` for any transition not in these
   tables; `StepAttempt` rows are immutable once finished. `CHECK` constraints tie `leased` to
   an owner and expiry, and terminal states to `finishedAt`.

Verified on PostgreSQL 17 by `docs/architecture/proposal/check-proposal.mjs` (Phase 1: 22/22
checks passed, including the trigger rejections `completed → pending`, `completed → completed`,
`pending → completed`, run `completed → running`, and the immutability of finished attempts).

## 5. Relation to LeadFlow's business states

The engine's states describe **execution**; `Lead.status`, `Enrollment.status` and `LeadEvent`
remain the **business** state and audit trail. A step's commit phase updates both in one
transaction, so they never disagree. Mapping for Phase 6:

| Business state today                           | Engine equivalent                                                    |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| `Enrollment.status = active` / `paused`        | follow-up run `running` / `paused`                                   |
| `Enrollment.status = stopped` (reply, opt-out) | follow-up run `cancelled`                                            |
| `Enrollment.status = completed`                | follow-up run `completed`                                            |
| `Lead.crmSyncFailedAt` set (dead letter)       | `crm-sync` run `failed`                                              |
| `message_failed` event                         | `send:*` step `failed` (the event is written by its `onFailed` hook) |
