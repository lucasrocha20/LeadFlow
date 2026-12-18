# Durable Workflow Engine — Architecture

Phase 1 design for the engine in `.claude/PLAN.md`. Nothing here is implemented yet; Phase 2
starts from this document. Decisions are recorded in [ADRs](adr/), the states in
[state-machine.md](state-machine.md), and retries, idempotency, the outbox and recovery in
[reliability.md](reliability.md). The current system is described in
[assessment.md](assessment.md).

## 1. Goals and non-goals

**Goals**

- PostgreSQL holds all workflow execution state: runs, steps, attempts, leases, retry
  schedule, outbox. Losing Redis loses no state and no work.
- Explicit, enforced state transitions.
- Safe coordination of any number of worker processes, with leases that expire and are
  recovered.
- Engine-owned retries with exponential backoff, budgets and terminal failure handling.
- Internal effects of a step committed at most once; external calls at least once, with
  idempotency keys passed through (no exactly-once claim; [ADR 0006](adr/0006-delivery-semantics.md)).
- Generic: the engine knows nothing about leads. LeadFlow registers workflows and handlers.

**Non-goals**

- Deterministic replay of workflow code (Temporal-style). Steps are durable; code between
  them isn't replayed ([ADR 0002](adr/0002-execution-model.md)).
- Ordering guarantees between steps of different runs, or fairness between workflow types.
- Sub-second scheduling precision. Delays are honored to within the poll interval.
- Distributed transactions with external systems.

## 2. Concepts

| Concept             | What it is                                                                         | Where it lives                             |
| ------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------ |
| Workflow definition | A `type` and `version`, its step handlers, and how a run starts                    | code (`src/workflow/registry.ts`)          |
| Run                 | One execution of a definition for one `idempotencyKey`                             | `WorkflowRun`                              |
| Step                | A durable unit of work in a run, with a deterministic `key`                        | `WorkflowStep`                             |
| Attempt             | One claim of a step by one worker                                                  | `StepAttempt`                              |
| Handler             | Code that executes a step: an optional `perform` phase and a `commit` phase        | code                                       |
| Worker              | A process that claims and executes steps                                           | `WorkflowWorker` (registry, observability) |
| Lease               | Time-limited ownership of a step, identified by `leaseVersion` (the fencing token) | `WorkflowStep` columns                     |
| Outbox              | Messages committed with state changes, delivered afterwards                        | `OutboxMessage`                            |
| Scheduler           | Due-step discovery, lease reaper, outbox dispatcher                                | in every worker process                    |

```mermaid
flowchart LR
  subgraph APP["Business code (API or step handler)"]
    S["engine.start(tx, …)"]
  end
  subgraph PG["PostgreSQL"]
    RUN[(WorkflowRun)]
    STEP[(WorkflowStep)]
    ATT[(StepAttempt)]
    OB[(OutboxMessage)]
    BIZ[(Lead, LeadEvent, Enrollment…)]
  end
  subgraph WP["Worker process"]
    POLL[poller: claim due steps]
    REAP[reaper: expired leases]
    DISP[outbox dispatcher]
    EXEC["executor: perform → commit"]
    CONS[BullMQ consumer: claim by id]
  end
  R[[Redis / BullMQ<br/>workflow.steps]]
  S -- "one transaction" --> RUN & STEP & OB & BIZ
  DISP -- "FOR UPDATE SKIP LOCKED" --> OB
  DISP -- "wake-up job (step id)" --> R --> CONS
  POLL -- "FOR UPDATE SKIP LOCKED" --> STEP
  CONS --> EXEC
  POLL --> EXEC
  EXEC -- "fenced commit: business writes + step + next steps + outbox" --> PG
  EXEC -. "external call (perform)" .-> EXT((providers))
  REAP --> STEP & ATT
```

## 3. Execution model

**Durable steps with continuations** ([ADR 0002](adr/0002-execution-model.md)). A run starts with
one or more steps. When a step commits, it may register further steps (now or at a future
`availableAt`). The run completes when no non-terminal step remains. This covers LeadFlow's
shapes: a chain (qualify → plan), a fan-out (one send per channel), delayed chains (follow-up
steps days apart) and external cancellation (a reply stops the follow-up run).

### 3.1 Handler contract

```ts
interface StepHandler<Input, Performed = void> {
  name: string; // matches WorkflowStep.handler
  retry: RetryPolicy; // reliability.md §1
  timeoutMs: number; // per attempt; the attempt is aborted after it
  onFailure: 'fail_run' | 'continue';
  /**
   * Optional. Side effects outside the database (provider calls). Runs with no transaction
   * open. Must tolerate being repeated: it receives a stable `idempotencyKey`.
   */
  perform?(ctx: StepContext<Input>): Promise<Performed>;
  /**
   * Required. Runs inside the completion transaction: business writes, then returns what
   * happens next. If the lease was lost, the whole transaction rolls back.
   */
  commit(tx: Tx, ctx: StepContext<Input>, performed: Performed): Promise<StepDecision>;
  /** Terminal failure, inside the transaction that marks the step failed. */
  onFailed?(tx: Tx, ctx: StepContext<Input>, error: StepError): Promise<void>;
  /** Maps thrown errors; default: PermanentError → permanent, RateLimitError → rate limited. */
  classify?(err: unknown): 'retryable' | 'permanent' | { retryAfterMs: number };
}

interface StepContext<Input> {
  runId: string;
  stepId: string;
  stepKey: string;
  input: Input; // ids only, no personal data (ADR 0008)
  attempt: number; // 1-based
  idempotencyKey: string; // stable across attempts: the step's business key
  signal: AbortSignal; // aborted on timeout, lost lease or shutdown
  log: Logger; // carries runId, stepId, stepKey, attempt, correlationId
}

interface StepDecision {
  output?: JsonValue;
  next?: { key: string; handler: string; input: JsonValue; availableAt?: Date }[];
}
```

Splitting `perform` from `commit` is what makes the guarantees precise: everything in `commit`
is fenced and atomic; everything in `perform` is at-least-once. Steps with no external effect
(qualify, plan, follow-up scheduling) have only `commit`.

### 3.2 Executing one attempt

1. **Claim** (own transaction, committed): `pending → leased`, `leaseVersion + 1`,
   `attempts + 1`, a `StepAttempt` row `running`. One SQL statement (§5).
2. **Heartbeat** every `leaseMs / 3` while the attempt runs: extends `leaseExpiresAt` if
   `leaseVersion` still matches. A mismatch (or a heartbeat that can't reach the database before
   the lease would expire) aborts `ctx.signal`.
3. **Perform** (optional, no transaction).
4. **Commit transaction**, in this lock order (§6): handler `commit(tx)` (business rows) →
   `SELECT … FROM "WorkflowRun" … FOR UPDATE` → fenced
   `UPDATE "WorkflowStep" … WHERE state = 'leased' AND "leaseVersion" = v` → if 0 rows, throw
   `LeaseLostError` (rollback) → insert next steps and outbox rows (unless the run was
   cancelled meanwhile) → attempt `succeeded` → run completion check.
5. **On error**: a transaction that classifies the error and applies the retry policy
   (state-machine.md §2), fenced the same way.

## 4. Persistence schema

Proposal: [`proposal/engine.prisma`](proposal/engine.prisma) (Prisma models),
[`proposal/generated.sql`](proposal/generated.sql) (`prisma migrate diff` output) and
[`proposal/extras.sql`](proposal/extras.sql) (partial indexes, `CHECK`s, transition triggers).
Phase 2 turns them into one migration.

| Table            | Key columns                                                                                                                                                                        | Constraints and indexes                                                                                                                                                                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WorkflowRun`    | `type`, `version`, `idempotencyKey`, `singletonKey`, `state`, `subjectType`/`subjectId`, `correlationId`, `input`, `result`, `error`, `finishedAt`                                 | unique `(type, idempotencyKey)`; partial unique `(type, singletonKey)` while `running`/`paused`; `(subjectType, subjectId)`; `(state, updatedAt)`; `(type, state, createdAt)`, `(correlationId)` (Phase 7); transition trigger; terminal ⇔ `finishedAt` |
| `WorkflowStep`   | `runId` (cascade), `key`, `handler`, `state`, `input`, `output`, `availableAt`, `attempts`, `failures`, `maxAttempts`, `leaseVersion`, `leaseOwner`, `leaseExpiresAt`, `lastError` | unique `(runId, key)`; partial `(availableAt) WHERE pending`; partial `(leaseExpiresAt) WHERE leased`; `(runId, state)`; transition trigger; leased ⇔ owner + expiry; `failures ≤ attempts`                                                             |
| `StepAttempt`    | `stepId` (cascade), `runId`, `number`, `workerId`, `leaseVersion`, `outcome`, `error`, `outcomeUnknown` (Phase 4), `startedAt`, `finishedAt`, `retryAt`, `metadata` (Phase 7)      | unique `(stepId, number)`; partial unique `(stepId) WHERE running`; `(runId)`; `(outcome, startedAt)`; immutable once finished (trigger)                                                                                                                |
| `OutboxMessage`  | `id` (bigserial: commit-independent order), `runId` (cascade), `topic`, `messageKey`, `payload`, `availableAt`, `attempts`, `lastError`, `dispatchedAt`                            | unique `messageKey`; partial `(availableAt, id) WHERE dispatchedAt IS NULL`                                                                                                                                                                             |
| `WorkflowWorker` | `id`, `host`, `pid`, `workflows` (types it has handlers for), `startedAt`, `heartbeatAt`, `stoppedAt`                                                                              | `(heartbeatAt)`                                                                                                                                                                                                                                         |

Design notes:

- **No foreign key to `Lead`.** The engine is generic; runs name their subject
  (`subjectType = 'lead'`, `subjectId`). Erasure deletes a lead's runs in its own transaction,
  and the cascade removes steps, attempts and outbox rows ([ADR 0008](adr/0008-leadflow-integration.md)).
- **`timestamptz` and the database clock.** Engine timestamps are `TIMESTAMPTZ(3)`, and lease
  and schedule comparisons use `clock_timestamp()` in SQL, never a worker's clock. (The existing
  tables use `TIMESTAMP(3)` and keep it.)
- **`attempts` vs `failures`.** `attempts` counts claims (history numbering); `failures` counts
  what the retry budget charges. Rate limits and graceful releases don't charge it.
- **`leaseVersion` is the fencing token.** Only a claim increments it, so a worker that lost its
  lease can't commit, even if no other worker has claimed the step yet and its expiry passed:
  expiry alone doesn't invalidate a lease; reassignment does.
- **The outbox orders by `id`, not `createdAt`.** `now()` is the transaction start time, so
  `createdAt` order doesn't match commit order (a LeadFlow gotcha already).
- **Prisma for the models, SQL for the hot paths.** Claims, the reaper and the dispatcher are raw
  SQL (`FOR UPDATE SKIP LOCKED`, data-modifying CTEs) that Prisma can't express.

## 5. Worker leases

([ADR 0003](adr/0003-leases-and-claiming.md).) Claim, as verified in the proposal check:

```sql
WITH due AS (
  SELECT s.id FROM "WorkflowStep" s JOIN "WorkflowRun" r ON r.id = s."runId"
  WHERE s.state = 'pending' AND s."availableAt" <= clock_timestamp()
    AND r.state = 'running' AND s.handler = ANY($handlers)
  ORDER BY s."availableAt", s.id LIMIT $batch
  FOR UPDATE OF s SKIP LOCKED),
claimed AS (
  UPDATE "WorkflowStep" s SET state = 'leased', "leaseOwner" = $worker,
    "leaseVersion" = s."leaseVersion" + 1, attempts = s.attempts + 1,
    "leaseExpiresAt" = clock_timestamp() + make_interval(secs => $leaseSeconds),
    "updatedAt" = clock_timestamp()
  FROM due WHERE s.id = due.id
  RETURNING s.id, s."runId", s."leaseVersion", s.attempts)
INSERT INTO "StepAttempt" (id, "stepId", "runId", number, "workerId", "leaseVersion")
SELECT gen_random_uuid(), id, "runId", attempts, $worker, "leaseVersion" FROM claimed
RETURNING "stepId", "leaseVersion";
```

- **Claim by id** (BullMQ wake-up): the same statement with `s.id = $stepId` in `due`. If the
  step isn't claimable (already claimed, not due, run paused), it returns nothing and the
  wake-up is dropped.
- **Handlers filter**: a worker only claims handlers it has registered, so a rolling deploy that
  adds a handler never hands its steps to an old worker.
- **Defaults** (configurable): lease 30 s, heartbeat every 10 s, `timeoutMs` ≤ lease × 10 (the
  heartbeat keeps a long step leased; the timeout bounds it).
- **Expiry**: the reaper (§7) finds `leased` steps with `leaseExpiresAt < clock_timestamp()`,
  records the attempt as `lease_expired` and applies the retry policy, fenced on the
  `leaseVersion` it read.
- **Graceful shutdown**: stop claiming; wait for in-flight attempts up to
  `SHUTDOWN_TIMEOUT_MS`; abort the rest and release them (`released`, budget unchanged).

## 6. Concurrency guarantees

| Guarantee                                                                                          | Mechanism                                                                                                                         |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| At most one worker holds a **valid** lease on a step                                               | Claims take row locks with `SKIP LOCKED` and require `state = 'pending'`; `leaseVersion` increments on every claim.               |
| A worker that lost its lease can't commit                                                          | Every worker write is conditional on `leaseVersion`; 0 rows ⇒ rollback of the whole commit transaction, business writes included. |
| A step's commit-phase writes are committed at most once; once completed, the step never runs again | Fenced commit + `completed` is immutable (trigger).                                                                               |
| A logical run is created once                                                                      | Unique `(type, idempotencyKey)`; `ON CONFLICT DO NOTHING`.                                                                        |
| A logical step is registered once per run                                                          | Unique `(runId, key)`.                                                                                                            |
| At most one active run per singleton key                                                           | Partial unique index.                                                                                                             |
| No lost updates on run state                                                                       | Run transitions lock the run row (`FOR UPDATE`) and name the from-state.                                                          |

**Lock order**, everywhere: business rows (in the order the existing code already takes them:
contact advisory locks, then `Lead`, then `Enrollment`) → `WorkflowRun` → `WorkflowStep` →
`StepAttempt` / `OutboxMessage`. Claims and the dispatcher only lock rows of one table, with
`SKIP LOCKED`, so they never wait. The reaper reads candidates without locking, then handles
each one in a transaction that follows the order. PostgreSQL still detects any deadlock (40P01);
the aborted transaction is treated as a retryable error.

**Not guaranteed**: steps of the same run may execute in parallel (e.g. the email and WhatsApp
sends). Where business logic needs serialization (one lead's scoring), the handler takes the
business row lock, as today. A run paused while one of its steps is being claimed may still run
that step once.

## 7. Scheduler responsibilities

Every worker process runs the scheduler loops; there is no leader. All of them are safe to run
concurrently (`SKIP LOCKED`, fenced writes).

| Loop              | Interval (default)                                                            | Does                                                                                           |
| ----------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Poller            | adaptive: immediately again after a full batch, else 1 s, up to 5 s when idle | Claims due steps up to free capacity. The authoritative path: it alone guarantees progress.    |
| BullMQ consumer   | event-driven                                                                  | Receives `workflow.step.ready` wake-ups and claims that step by id. Latency optimization only. |
| Reaper            | 5 s                                                                           | Expired leases → retry, fail, or cancel (cancelled run).                                       |
| Outbox dispatcher | 1 s, immediately again after a full batch                                     | Publishes due outbox rows, marks them dispatched; backoff on failure.                          |
| Worker heartbeat  | 10 s                                                                          | Upserts `WorkflowWorker.heartbeatAt` (observability; leases don't depend on it).               |
| Housekeeping      | 1 h                                                                           | Deletes dispatched outbox rows after 7 days; optional retention of finished runs.              |

Delays (quiet hours, follow-up offsets, retry backoff) are `availableAt` values in PostgreSQL.
BullMQ delayed jobs only carry the wake-up; if Redis loses them, the poller still claims the
step once it's due.

## 8. Role of BullMQ

([ADR 0004](adr/0004-outbox-and-transport.md).) BullMQ is a **transport for wake-ups**: a job
carries `{stepId}` and nothing else, with `jobId = outbox-<id>` for broker-side dedupe. It owns no
state, no retry count and no schedule. Turning Redis off adds at most one poll interval of
latency. Bull Board stays useful to watch wake-up traffic; engine state is inspected through new
admin endpoints (Phase 7).

## 9. LeadFlow mapping

Implemented in Phase 6: see [leadflow-integration.md](leadflow-integration.md). The Phase 1
preview (one `lead-intake` run per lead with the sends inside it, one `follow-up` run per
enrollment) was replaced by one run per legacy job type, keyed like the job was
([ADR 0010](adr/0010-leadflow-workflow-mapping.md)): the legacy send deduplication and the
follow-up pause/resume semantics both depend on job ids, which the preview couldn't reproduce.
The legacy reconcile sweeps and BullMQ attempts are not removed yet: both orchestrators run
side by side, and `WORKFLOW_ENGINE` chooses which one starts new work.

## 10. Trade-offs

| Choice                              | Benefit                                                                                               | Cost                                                                                                                                                                                               |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL as queue and state store | One source of truth; state and business writes commit atomically; no Redis dependency for correctness | Polling load and row churn on the database; throughput bounded by PostgreSQL (about 300 steps/s measured on a developer machine, far above LeadFlow's volumes; [final-report.md](final-report.md)) |
| Continuation steps, no replay       | Simple mental model; handlers are ordinary async functions; no determinism rules                      | No arbitrary code between steps; long logic must be split into steps                                                                                                                               |
| Fencing tokens                      | A paused/partitioned worker can't corrupt state                                                       | External calls made by a fenced-out worker still happened (at-least-once)                                                                                                                          |
| Triggers for transitions            | Invalid transitions rejected even from buggy code or manual SQL                                       | Logic in two places (code table + trigger), kept in sync by tests                                                                                                                                  |
| Poller + BullMQ wake-ups            | Low latency when Redis is up; still correct without it                                                | Two claim paths to test; a little more moving machinery than polling alone                                                                                                                         |
| No `Lead` foreign key               | Engine stays generic                                                                                  | Erasure must delete runs explicitly (tested)                                                                                                                                                       |
| Leased steps finish after a cancel  | Never loses the record of a provider call                                                             | A message may still go out just after a cancel (sends re-check eligibility first, so only a race of milliseconds)                                                                                  |

## 11. Implementation status

What exists in `src/workflow/` and where it differs from the sections above.

**Phase 2 (core):** `transitions.ts`, `types.ts`, `repository.ts`, `engine.ts`; migration
`20261218120000_workflow_core`. Partial indexes are declared in `schema.prisma` (preview feature
`partialIndexes`) so the CI drift check sees them.

**Phase 3 (scheduling and coordination):**

| Piece                   | Implementation                                                                                                                                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch claim             | `claimDueSteps` / `engine.claimDue(n)`: one statement (§5), limited to the `workflow/handler` pairs the engine has                                                                                                      |
| Claim by id             | `leaseStep` / `engine.claim(id)`, same filter (used by wake-ups and `executeStep`)                                                                                                                                      |
| Lease check before work | `runLease` renews the lease once before `perform`; a worker that stalled after claiming never starts                                                                                                                    |
| Heartbeat               | every `heartbeatMs` (default `leaseMs / 3`); a renewal that finds the lease gone, or failures until the lease would have expired, abort `ctx.signal` and the attempt returns `lease_lost` without waiting for `perform` |
| Reaper                  | `engine.reapExpiredLeases()`: only steps whose handler the engine has (so `onFailed` hooks always run); each step in its own transaction whose update re-checks version **and** expiry                                  |
| Timeouts                | `timeoutMs` per handler (default 5 min) bounds `perform`; the commit is bounded by Prisma's interactive-transaction timeout                                                                                             |
| Worker registry         | `WorkflowWorker` (migration `20261219090000_workflow_workers`; `workflows` lists the types it runs); heartbeat every 10 s; `stoppedAt` on stop; `findStaleWorkers()`; rows older than 7 days pruned at start            |
| Worker process          | `createWorkflowWorker` (`worker.ts`): poller (adaptive 1 s → 5 s, immediately again after a full batch), reaper loop (5 s), registry heartbeat, optional wake-up consumer, graceful stop (drain, then release)          |
| BullMQ                  | `bullmqTransport.ts`: queue `workflow.steps`, job `{stepId}`, `jobId = outbox-<id>` (Phase 4), 1 attempt; the consumer only calls `executeStep(id)`                                                                     |

**Phase 4 (reliability and recovery):** see [reliability.md §7](reliability.md#7-implementation-status).
Both Phase 3 interim rules are gone. Handler errors are classified and retried with backoff,
and wake-ups go through the transactional outbox.

**Phase 6 (LeadFlow integration):** `src/flows/` defines `lead-intake`, `send-message`,
`follow-up-step` and `crm-sync` ([leadflow-integration.md](leadflow-integration.md)). The API
builds an engine without handlers, only to start runs. `startPipeline` runs the workflow worker
(poller, reaper, registry), the outbox dispatcher (`runTypes` = the LeadFlow types) and the
BullMQ wake-up consumer, next to the legacy BullMQ workers. No engine code changed for this
phase.

**Phase 7 (observability):** [ADR 0011](adr/0011-observability.md).

| Piece            | Implementation                                                                                                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Correlation ids  | every run has one (given, else its own id); `ctx.correlationId` passes it on; LeadFlow captures use the HTTP request id (a random UUID per request)                               |
| Attempt metadata | `StepAttempt.retryAt`, `StepAttempt.metadata` (`ctx.annotate`, ≤ 4 KB); migration `20261220090000_workflow_observability`                                                         |
| Structured logs  | a stable `event` on every engine line, with workflow, run, step, handler, attempt, lease version, worker, correlation id and durations ([operations.md §4](operations.md#4-logs)) |
| Metrics          | `metrics.ts` `workflowMetrics()`: SQL over the tables in one snapshot; scheduler, workers, attempts, retries, failures, runs                                                      |
| Inspection       | `inspect.ts`: `listRuns` (filters, keyset pages), `getRunDetail` (steps, attempts, pending wake-ups, correlated runs), `pruneFinishedRuns`                                        |
| Admin API        | `/admin/api/workflows`, `/:id`, `/metrics`, `/recovery`, `POST /:id/{cancel,pause,resume,retry}`                                                                                  |
| Poison steps     | the reaper defers a step whose recovery throws (`deferExpiredLease`, `poisonDeferMs` = 5 min); `recoveryStatus().poisonSteps`                                                     |
| Retention        | `WORKFLOW_RETENTION_DAYS` (30): finished runs pruned hourly by the pipeline                                                                                                       |
| Claim order      | `claimDue` now returns its claims oldest first, as documented (an `INSERT … RETURNING` has no order; this made a scheduler test flaky)                                            |

**Phase 8 (final validation):** [final-report.md](final-report.md): every suite, failure
injection with fixed chaos seeds, fresh-database migrations, a live startup/restart check of the
built app (`test/bench/live-check.ts`), a worker SIGKILL in engine mode
(`test/e2e/engine-crash-recovery.test.ts`) and a throughput benchmark
(`test/bench/workflow-throughput.ts`).

Diagrams and real execution output: [execution-examples.md](execution-examples.md). Operations:
[operations.md](operations.md). Limitations: [limitations.md](limitations.md).

## 12. Verification of this design

`docs/architecture/proposal/check-proposal.mjs` applies the proposed SQL in a throwaway schema of
`leadflow_test` and exercises it. Run on 2026-12-18, PostgreSQL 17 (Compose):

```
node --env-file=.env docs/architecture/proposal/check-proposal.mjs   → 22 PASS, schema dropped, exit 0
```

Checked: the DDL applies; duplicate run start and duplicate step registration are no-ops; two
concurrent claim transactions get disjoint steps (2 + 1 of 3); leased steps aren't claimable; a
stale `leaseVersion` can't complete and the current one can; an expired lease is reaped,
reclaimed by another worker with `leaseVersion + 1`, and the old holder is fenced out; the
attempt history keeps both attempts (`lease_expired`, `running`); the triggers reject
`completed → pending`, updates to completed steps, `pending → completed` and run
`completed → running`; the lease `CHECK` holds; finished attempts are immutable; a second active
singleton run is rejected and allowed after the first finishes; concurrent outbox dispatchers
take disjoint batches; message keys are unique; deleting a run cascades to steps, attempts and
outbox rows.

Verified in later phases: database restarts (Phase 5, [failure-testing.md](failure-testing.md)),
the handler contract end to end (Phase 6, LeadFlow's flows), and throughput and polling latency
(Phase 8, [final-report.md](final-report.md)).
