# LeadFlow — Durable Workflow Engine

## Project Objective

Evolve LeadFlow into a reliable workflow orchestration platform powered by an independently implemented Durable Workflow Engine.

The engine must manage persistent workflow execution, scheduling, state transitions, worker coordination, retries, idempotency, and crash recovery.

The primary engineering challenge is ensuring reliable execution despite duplicate events, concurrent workers, process crashes, and temporary infrastructure failures.

## Development Rules

- [ ] Preserve existing LeadFlow functionality.
- [ ] Inspect the existing architecture before changing code.
- [ ] Reuse existing infrastructure whenever appropriate.
- [ ] Do not replace the existing stack without a documented technical reason.
- [ ] The workflow engine must own its execution state and orchestration logic.
- [ ] BullMQ may be used for job transport, but not as a replacement for the custom workflow engine.
- [ ] PostgreSQL must be the source of truth for workflow execution state.
- [ ] Redis must not be the only source of persistent workflow state.
- [ ] Every implementation phase must include automated tests.
- [ ] Never mark a task complete without implementation and verification.
- [ ] Update this file after every completed task.
- [ ] Do not implement multiple phases simultaneously.
- [ ] Never claim exactly-once external delivery without a verifiable guarantee.
- [ ] Do not introduce an LLM or AI model as part of the product.

---

# PHASE 0 — Repository Assessment

### Objective
Understand the existing LeadFlow implementation and identify the safest integration strategy.

### Tasks

- [x] Inspect the complete repository structure.
- [x] Identify backend architecture and application modules.
- [x] Inspect database schema and Prisma models.
- [x] Inspect existing BullMQ queues and workers.
- [x] Identify existing retry and idempotency mechanisms.
- [x] Inspect lead capture and scoring workflows.
- [x] Inspect email, WhatsApp, and HubSpot integrations.
- [x] Identify existing tests and test infrastructure.
- [x] Run the existing test suite.
- [x] Record existing failures and technical debt.
- [x] Identify components that can be reused.
- [x] Document architectural gaps.

### Deliverables
- Repository assessment.
- Existing architecture diagram.
- Technical gap analysis.
- Proposed implementation strategy.

### Status: ✅ Complete (2026-12-17, commit `aa9af17`)

Assessment: `docs/architecture/assessment.md` (structure, architecture diagram, modules, queues,
integrations, gap analysis G1–G9, reusable components, strategy, risks).

Baseline verification (Node 24.20.0, Compose Postgres + Redis):

- `npx prisma validate`, `npm run lint`, `format:check`, `typecheck`, `build`, `doctor`: pass
- `npm test`: 27 files, 315 tests passed
- `vitest run --project integration`: 11 files, 100 tests passed
- `vitest run --project e2e`: 6 files, 16 tests passed

No existing failures. Key gap found: a `lead.captured`/`lead.qualified` job that exhausts its
5 attempts (≈15 s) stays failed in Redis for 7 days and blocks the stranded-lead reconcile.

### Completion criteria
Existing functionality and architectural constraints are documented. Baseline tests have been executed and their results recorded.

---

# PHASE 1 — Workflow Engine Architecture

### Objective
Design an independent workflow orchestration engine.

### Tasks

- [x] Define workflow lifecycle and states.
- [x] Define valid state transitions.
- [x] Define workflow execution model.
- [x] Design workflow persistence schema.
- [x] Design workflow step persistence schema.
- [x] Design execution attempt tracking.
- [x] Design worker lease mechanism.
- [x] Design scheduler responsibilities.
- [x] Design retry and backoff policies.
- [x] Design idempotency strategy.
- [x] Design transactional outbox.
- [x] Define concurrency guarantees.
- [x] Define crash recovery behavior.
- [x] Document architectural trade-offs.
- [x] Create architecture decision records.

### Deliverables
- Workflow engine architecture document.
- State machine diagram.
- Database schema proposal.
- Reliability design.
- Architecture decision records.

### Status: ✅ Complete (2026-12-18)

Design only; no engine code yet. Documents in `docs/architecture/`:

| Task | Where |
|---|---|
| Lifecycle, states, transitions | `state-machine.md` §1–§4 (run, step, attempt; diagrams; enforcement) |
| Execution model | `workflow-engine.md` §3 (continuation steps, `perform`/`commit` handler contract) |
| Run, step, attempt schema | `workflow-engine.md` §4; `proposal/engine.prisma`, `generated.sql`, `extras.sql` |
| Worker leases | `workflow-engine.md` §5 (claim SQL, heartbeat, fencing, expiry, release) |
| Scheduler | `workflow-engine.md` §7 (poller, BullMQ consumer, reaper, dispatcher, registry) |
| Retry and backoff | `reliability.md` §1 |
| Idempotency | `reliability.md` §2 (six layers) |
| Transactional outbox | `reliability.md` §3 |
| Concurrency guarantees | `workflow-engine.md` §6 (incl. lock order); `reliability.md` §4 (R1–R7) |
| Crash recovery | `reliability.md` §5 (C1–C12) |
| Trade-offs | `workflow-engine.md` §10 |
| ADRs | `adr/0001`–`0008` |

Verification: `node --env-file=.env docs/architecture/proposal/check-proposal.mjs` applies the
proposed schema in a throwaway schema of `leadflow_test` and exercises it: **22/22 PASS**, schema
dropped (2026-12-18, PostgreSQL 17). Covers idempotent run/step creation, disjoint concurrent
claims, fencing, lease expiry + reclaim, attempt history, transition triggers, CHECKs, singleton
runs, outbox batches, cascade. `npm run lint` and `format:check` pass; links between the docs
resolve. Not verified yet (later phases): throughput, database restarts, the handler contract
end to end.

### Completion criteria
All workflow states, transitions, persistence requirements, concurrency rules, and recovery scenarios are documented before implementation.

---

# PHASE 2 — Workflow Core

### Objective
Implement the custom workflow engine core.

### Tasks

- [x] Create workflow domain entities.
- [x] Implement workflow repository.
- [x] Implement workflow creation.
- [x] Implement workflow retrieval.
- [x] Implement workflow state transitions.
- [x] Implement workflow step registration.
- [x] Implement step execution tracking.
- [x] Implement execution attempt history.
- [x] Implement transactional state updates.
- [x] Prevent invalid state transitions.
- [x] Implement workflow cancellation.
- [x] Implement workflow completion.
- [x] Implement workflow failure handling.
- [x] Add unit tests for domain logic.
- [x] Add integration tests for persistence.

### Deliverables
- Custom workflow core.
- Database migrations.
- Repository implementation.
- Automated test coverage.

### Status: ✅ Complete (2026-12-18)

| Task | Implementation | Verified by |
|---|---|---|
| Domain entities | `src/workflow/transitions.ts` (states, transition tables, `settledRunState`), `src/workflow/types.ts` (definitions, handler contract, lease) | `test/workflow-transitions.test.ts` |
| Repository | `src/workflow/repository.ts` (conditional, fenced writes; claim-by-id in one SQL statement) | `test/db/workflow-core.test.ts` |
| Creation / retrieval | `engine.start` (idempotent per type + key, singleton key, inside the caller's transaction), `getRun`, `findRun` | concurrent starts → 1 run; rollback → no run |
| State transitions / invalid ones prevented | `cancel`, `pause`, `resume`, `retry`; code table + migration triggers + CHECKs | 25 run + 25 step pairs against the real triggers; mutation check (removing one code entry fails exactly that pair) |
| Step registration | first steps at start, continuations at commit, `(runId, key)` dedupe | fan-in registers `join` once |
| Execution tracking / attempt history | `executeStep`: lease (version, owner, expiry) → `perform` → fenced `commit`; `StepAttempt` per claim, immutable once finished | race of two executors → 1 perform, 1 attempt; retry history `[1 permanent_error, 2 succeeded]` |
| Transactional state updates | business writes + step completion + continuations + run settlement in one transaction; lease loss rolls back all of it | fencing test: business write rolled back, step stays leased |
| Cancellation / completion / failure | pending steps cancelled; in-flight step completes, continuations dropped; run completes when no step is left; `fail_run` / `continue`, `onFailed` hook in the failing transaction | dedicated tests |

Migration `prisma/migrations/20261218120000_workflow_core` (3 tables, 3 enums, partial indexes via the
`partialIndexes` preview feature, CHECKs, transition triggers). Corrections to the Phase 1 design
found while implementing, reflected in `docs/architecture/`: `paused → failed` is allowed (a
step in flight can fail a paused run); a failed run keeps its pending steps (dormant) so a retry
resumes them; continuations are dropped only for a cancelled run.

**Not in this phase:** a handler error fails the step terminally (retry policies: Phase 4);
steps are executed by id (due-step discovery, heartbeats, reaper, poller: Phase 3); no outbox
(Phase 4); not wired into the lead pipeline (Phase 6).

Verification (2026-12-18, Node 24, Compose PostgreSQL 17.11 + Redis 7.4.11):

- `npx prisma validate`, `lint`, `format:check`, `typecheck`, `build`, `doctor`: pass
- Drift check `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` on `leadflow_test` and the dev DB: exit 0; `prisma migrate status`: up to date
- Committed client regenerates byte-identically; stamp matches the schema
- `npm test`: 28 files, **376 passed** (315 existing + 61 new)
- integration: 13 files, **172 passed** (100 existing + 72 new); the workflow files 5 more times: 71/71 each (before the reschedule test was added)
- e2e: 6 files, **16 passed** (unchanged)
- `docs/architecture/proposal/check-proposal.mjs`: 22/22

### Completion criteria
Workflows can be created, persisted, executed through valid state transitions, and queried after application restarts.

---

# PHASE 3 — Scheduler and Worker Coordination

### Objective
Implement reliable task scheduling and distributed worker coordination.

### Tasks

- [x] Implement custom scheduling logic.
- [x] Implement due-task discovery.
- [x] Implement worker registration or identification.
- [x] Implement atomic task claiming.
- [x] Implement worker leases.
- [x] Implement lease expiration.
- [x] Implement heartbeat or lease renewal.
- [x] Prevent concurrent ownership of valid leases.
- [x] Implement execution timeouts.
- [x] Implement stale execution detection.
- [x] Implement safe task reassignment.
- [x] Integrate BullMQ as a transport mechanism where appropriate.
- [x] Implement worker lifecycle management.
- [x] Add concurrency tests.
- [x] Add scheduler integration tests.

### Deliverables
- Scheduler.
- Worker coordination mechanism.
- Lease management.
- Automated concurrency tests.

### Status: ✅ Complete (2026-12-18)

| Task | Implementation | Verified by (`test/db/workflow-scheduler.test.ts` unless noted) |
|---|---|---|
| Scheduling logic, due-task discovery | `availableAt` in PostgreSQL; `claimDueSteps` (oldest first, limit, running runs, own handlers only) | due/future/paused/other-workflow steps claimed correctly |
| Worker identification / registration | `workerId` on leases and attempts; `WorkflowWorker` table (migration `20261219090000_workflow_workers`) | row with host, pid, workflows; heartbeats; `stoppedAt` on stop |
| Atomic claiming, concurrent ownership prevented | one `FOR UPDATE SKIP LOCKED` statement; fencing by `leaseVersion` | 4 claimers with separate pools: 60 steps, 60 distinct claims, 1 attempt each; 3 workers × 40 two-step runs: 80 executions, none overlapping, each once |
| Leases, heartbeat / renewal | lease check before `perform`; renewal every `heartbeatMs`; lost lease aborts the attempt | 1.5 s step under a 600 ms lease survives a reaper polling every 100 ms (fails if heartbeats stop: mutation check); lease taken over mid-perform → `lease_lost` in < 2 s |
| Lease expiration, stale execution detection, safe reassignment | `reapExpiredLeases` (own handlers; fenced on version + expiry); `findStaleWorkers` | stalled worker: reaped, reassigned, completed by another worker; the stalled one gets `lease_lost` and never performs; budget exhausted → failed + `onFailed`; cancelled run → step cancelled; 3 concurrent reapers × 10 steps → each once; a lease renewed after the reaper read it is kept (fails without the expiry re-check: mutation check) |
| Execution timeouts | `timeoutMs` per handler bounds `perform` | timed out → rescheduled → succeeded; last attempt timed out → step and run failed |
| BullMQ as transport | `bullmqTransport.ts` (step ids only; consumer calls `executeStep`) | run completed through wake-ups alone (poller asleep); duplicate wake-up harmless; broken transport → poller completes the run |
| Worker lifecycle | `createWorkflowWorker`: start, poller, reaper, registry heartbeat, graceful stop (drain, then release without charging the budget) | drained stop completes the step; timed-out stop releases it and another worker completes it |

Interim rule until Phase 4 (documented in `docs/architecture/workflow-engine.md` §11): lease
expiries and timeouts are retried immediately within `maxAttempts` (default 3); handler errors
still fail the step; wake-ups are published best effort after the commit (transactional with
the outbox in Phase 4). The reaper only handles steps whose handler the engine has, so
`onFailed` hooks always run.

Verification (2026-12-18, Node 24, Compose PostgreSQL 17.11 + Redis 7.4.11):

- `prisma validate`, `lint`, `format:check`, `typecheck`, `build`, `doctor`: pass; drift check exit 0; committed client current
- `npm test`: **376 passed**
- integration: 14 files, **189 passed** (172 + 17 new); the three workflow files 5 times in a row: 89/89 each
- e2e: 6 files, **16 passed**

### Completion criteria
Multiple workers can operate concurrently without simultaneously owning the same valid task. Expired leases can be recovered safely.

---

# PHASE 4 — Reliability and Recovery

### Objective
Ensure workflows survive failures, retries, duplicate events, and application restarts.

### Tasks

## Idempotency
- [x] Define idempotency key strategy.
- [x] Implement idempotency persistence.
- [x] Prevent duplicate logical workflow creation.
- [x] Handle repeated incoming events.
- [x] Implement idempotent internal operations.

## Retry Management
- [x] Implement configurable retry policies.
- [x] Implement exponential backoff.
- [x] Implement maximum retry limits.
- [x] Implement retry scheduling.
- [x] Distinguish retryable and permanent failures.
- [x] Implement terminal failure handling.

## Transactional Outbox
- [x] Implement outbox database model.
- [x] Persist outgoing events transactionally.
- [x] Implement outbox dispatcher.
- [x] Track delivery attempts.
- [x] Recover pending outbox records.
- [x] Implement consumer-side deduplication where applicable.

## Crash Recovery
- [x] Detect interrupted executions.
- [x] Recover expired worker leases.
- [x] Identify incomplete workflow steps.
- [x] Resume workflows from persisted state.
- [x] Prevent re-execution of already committed internal steps.
- [x] Handle crashes during state transitions.
- [x] Handle crashes after external requests.
- [x] Document external delivery limitations.

### Deliverables
- Idempotency mechanism.
- Retry manager.
- Transactional outbox.
- Crash recovery mechanism.

### Status: ✅ Complete (2026-12-18)

Decisions made during implementation: [ADR 0009](../docs/architecture/adr/0009-phase4-reliability-refinements.md).
Implementation map: `docs/architecture/reliability.md` §7. Tests named below are in
`test/db/workflow-reliability.test.ts` unless noted.

| Area | Implementation | Verified by |
|---|---|---|
| Idempotency strategy, persistence | six layers (reliability.md §2): unique `(type, idempotencyKey)`, `(runId, key)`, fenced commits, `ctx.idempotencyKey`, outbox `messageKey`, BullMQ `jobId` | 12 concurrent starts on 4 pools → 1 run, 2 steps, 2 outbox rows |
| Repeated incoming events | event dedupe key + `start(…, tx)` in the same transaction | 6 concurrent deliveries → 1 event, 1 run; a rolled-back business transaction leaves no run and no outbox row |
| Idempotent internal operations | fenced commit; `completed` is final | 5 repeated executions of a completed step are no-ops; 1 perform, 1 business write |
| Retry policies, backoff, limits, scheduling | `retry.ts`; `availableAt = clock_timestamp() + delay` | unit: `test/workflow-retry.test.ts` (15); 200 ms → 400 ms → failed `(attempt 3 of 3)`, not claimable during backoff; reaped leases back off too |
| Retryable vs permanent, terminal failure | `PermanentError`, `RateLimitedError`, `classify`; `onFailed` + `fail_run`/`continue` | permanent fails at once; rate limit doesn't charge the budget; custom `classify`; `onFailed` called once |
| Outbox model, transactional persistence | `OutboxMessage` (migration `20261219100000_workflow_outbox`) written by start, continuations, retries, release, reaping, resume, operator retry | each transition's message key checked |
| Dispatcher, delivery attempts, recovery of pending records | `outbox.ts` | failure → `attempts`, `lastError`, backoff; due-only dispatch; 3 concurrent dispatchers × 40 messages → each once; a dispatcher that dies after publishing → redelivered under the same id |
| Consumer-side dedupe | `jobId = outbox-<id>`; claim by id is a no-op unless claimable | redelivered and duplicate wake-ups don't re-run a step (here and in `workflow-scheduler.test.ts`) |
| Interrupted executions, expired leases, incomplete steps | reaper (Phase 3) + `recoveryStatus()` | the status reports expired → reassigned/overdue + outcome unknown → clear |
| Resume from persisted state, no re-execution of committed steps, crashes in transitions, crashes after external requests | fault hooks at `afterClaim`, `afterPerform`, `beforeCommit`, `afterCommit`; restart = new engine and pool | each point: the right recovery, every business write exactly once; after `afterPerform` the call repeats with the same key (or the step fails with `onUnknownOutcome: 'fail'`); a crashed cancel leaves `running`, and the repeat is safe; a worker dies across 12 runs → a restarted worker completes 24/24 steps, each committed once |
| External delivery limitations | reliability.md §4 (R7) and §7 | `outcomeUnknown` recorded and counted |

Mutation checks (each code change made a test fail; the code was then restored): the reaper
ignoring backoff; a rate limit charging the budget; a failed commit not flagged as unknown;
permanent errors retried; the dispatcher marking a message dispatched before publishing. The
tests also found two bugs, both fixed: outbox rows ignored the step's `availableAt`, and a
resume didn't re-announce overdue steps.

Changed on purpose: four Phase 2 tests that check terminal failures now throw `PermanentError`,
since a plain `Error` is retryable. `rescheduleStep`/`expireLease` return the new `availableAt`
or `null` instead of a boolean.

Verification (2026-12-18, Node 24, Compose PostgreSQL 17.11 + Redis 7.4.11):

- `prisma validate`, `lint`, `format:check`, `typecheck`, `build`, `doctor`: pass; drift check exit 0 on the dev and test databases; client regenerated and deterministic
- `npm test`: **391 passed** (376 + 15)
- integration: 15 files, **213 passed** (189 + 24); the four workflow files 5 times in a row: 113/113 each
- e2e: 6 files, **16 passed**

### Completion criteria
Persisted workflows can recover after worker termination or application restart without losing committed state or creating duplicate logical executions.

---

# PHASE 5 — Failure Injection and Reliability Testing

### Objective
Prove that the workflow engine behaves correctly under realistic failure conditions.

### Tasks

- [x] Test duplicate event delivery.
- [x] Test repeated workflow creation.
- [x] Test concurrent worker execution.
- [x] Test worker termination during execution.
- [x] Test expired worker leases.
- [x] Test database unavailability.
- [x] Test database restart.
- [x] Test application restart.
- [x] Test failure during workflow state transition.
- [x] Test failure after outbox persistence.
- [x] Test failure after external request.
- [x] Test retry exhaustion.
- [x] Test workflow recovery after restart.
- [x] Test scheduler recovery.
- [x] Verify database consistency after failures.
- [x] Verify no duplicate logical executions.
- [x] Document test results and discovered limitations.

### Status: ✅ Complete (2026-12-18)

Results, techniques, issues found and limitations: [`docs/architecture/failure-testing.md`](../docs/architecture/failure-testing.md)
(it maps every task above to its scenario and result).

New in this phase:

- `test/db/workflow-failures.test.ts` (9 tests):
  - the consistency checker detects corrupted rows;
  - database outage during `perform`, at commit, and under a running worker;
  - network stall past the lease;
  - connections killed inside the commit, and 10 times under a running worker;
  - `SIGKILL` of a child-process worker;
  - seeded chaos run (2 proxied workers, 20 random resets, outages and stalls, random crashes, 30 runs).
- `test/db/pgProxy.ts` (fault proxy) and `test/db/fixtures/` (child worker, shared workflow).
- `src/workflow/consistency.ts`: `checkConsistency()`, nine invariants, run after every scenario.
- Fix: the engine's bookkeeping transactions are retried through dead pooled connections after
  a database restart. Before, the step stayed leased until its lease expired. The restart test
  failed in 5 of 6 runs before the fix and passed in 5 of 5 after; removing the fix makes it
  fail in 3 of 5 runs (timing-dependent).

Earlier phases already covered duplicate events, repeated creation, concurrency, expired leases,
transition failures, outbox failures and retry exhaustion. Their tests are listed in the
results document.

Correction: the Phase 1–4 records said "PostgreSQL 18". The Compose services are
`postgres:17-alpine` (17.11) and `redis:7-alpine` (7.4.11); the records are now corrected.

Verification (2026-12-18, Node 24, Compose PostgreSQL 17.11 + Redis 7.4.11):

- `prisma validate`, `lint`, `format:check`, `typecheck`, `build`, `doctor`: pass; drift check exit 0 (dev and test databases); committed client current
- `npm test`: **391 passed**
- integration: 16 files, **222 passed** (213 + 9)
- e2e: 6 files, **16 passed**
- the five workflow files 5 times in a row: **122/122** each (a different chaos seed each run)

### Deliverables
- Failure injection test suite.
- Concurrency test suite.
- Recovery test suite.
- Reliability test report.

### Completion criteria
All critical failure scenarios have automated tests with reproducible results. No critical reliability guarantee is based solely on assumptions or manual verification.

---

# PHASE 6 — LeadFlow Integration

### Objective
Integrate the custom engine into the existing lead management platform.

### Tasks

- [x] Integrate lead capture with workflow creation.
- [x] Integrate lead scoring with workflow steps.
- [x] Integrate follow-up scheduling.
- [x] Integrate email delivery.
- [x] Integrate WhatsApp delivery.
- [x] Integrate HubSpot synchronization.
- [x] Implement integration failure handling.
- [x] Implement workflow execution history.
- [x] Preserve existing lead functionality.
- [x] Add end-to-end tests.
- [x] Verify backward compatibility.

### Deliverables
- Fully integrated LeadFlow workflow execution.
- End-to-end test suite.
- Integration documentation.

### Completion criteria
Real LeadFlow business processes execute through the custom workflow engine and recover correctly from supported failures.

### Status — complete (2026-12-18)

Decision record: [ADR 0010](../docs/architecture/adr/0010-leadflow-workflow-mapping.md) (one run
per legacy job type, keyed like the job). Integration documentation:
`docs/architecture/leadflow-integration.md`.

- Workflows (`src/flows/`): `lead-intake` (qualify → plan-contact), `send-message` (email,
  WhatsApp, rep alert; singleton = dedupe key), `follow-up-step`, `crm-sync` (HubSpot via the
  CRM adapter). Step bodies are the legacy handlers' bodies, refactored into shared functions.
- `WORKFLOW_ENGINE=legacy|engine` (default `legacy`): capture starts the intake run in its
  transaction; the CRM sweep, `crm:requeue` and admin requeue start `crm-sync` runs. Every worker
  runs the workflow worker, outbox dispatcher and wake-ups next to the BullMQ workers.
- Failure handling: permanent/retried sends → `message_failed`; CRM rate limit per lead; CRM
  dead letter = parked lead; crash after provider call → `outcomeUnknown`, same idempotency key.
- Boundaries: reconcile sweeps skip engine work; CRM sweep skips leads with a pending legacy job;
  replays go to the original orchestrator; resume follows the enrollment; erasure deletes runs.
- History: `GET /admin/api/leads/:id/workflows`.
- The inbound-reply rep alert stays on BullMQ (carries the reply text; ADR 0010).
- Left for Phase 7: pruning completed runs; poison steps whose `onFailed` throws (the reaper
  retries them on every pass; found in testing with runs from an earlier broken build).
- Test isolation: workflow workers aren't partitioned by BullMQ prefix, so `vitest.config.ts`
  runs the integration and E2E projects in order (`sequence.groupOrder`), and the engine-mode E2E
  file closes its systems after each test.

Verification (2026-12-18, Node 24, Compose PostgreSQL 17.11 + Redis 7.4.11):

- `prisma validate`, `lint`, `format:check`, `typecheck`, `build`, `doctor`: pass
- No schema change this phase; drift check exit 0 on dev and test DBs; client regenerates
  byte-identically
- `npm test`: 29 files, **392 passed** (391 existing + 1 new)
- integration alone: 17 files, **236 passed** (222 existing + 14 new in `flows.test.ts`)
- e2e alone: 7 files, **20 passed** (16 existing, legacy mode, unchanged + 4 new engine-mode)
- `npm run test:db` (both projects in one run): 24 files, **256 passed**
- `flows.test.ts` 3 more times: 14/14 each (~5 s); `engine-mode.test.ts` 3 times: 4/4 each

---

# PHASE 7 — Observability and Documentation

### Objective
Make workflow execution understandable, traceable, and maintainable.

### Tasks

- [x] Implement structured workflow logs.
- [x] Add workflow correlation IDs.
- [x] Add execution attempt metadata.
- [x] Implement workflow execution history.
- [x] Add scheduler metrics.
- [x] Add worker metrics.
- [x] Add retry metrics.
- [x] Add failure metrics.
- [x] Implement workflow inspection endpoints.
- [x] Document system architecture.
- [x] Document state transitions.
- [x] Document recovery mechanisms.
- [x] Document known limitations.
- [x] Update README.
- [x] Add diagrams and execution examples.

### Deliverables
- Observability implementation.
- Technical documentation.
- Updated README.
- Operational guide.

### Completion criteria
Developers can inspect workflow states, execution attempts, failures, retries, and recovery history.

### Status: ✅ Complete (2026-12-18)

Decisions: [ADR 0011](../docs/architecture/adr/0011-observability.md) (correlation ids, attempt
metadata, `event` log fields, SQL metrics, poison-step deferral, run retention; OpenTelemetry,
Prometheus and metrics tables rejected as new dependencies or state).

- **Logs / correlation / metadata:** every engine log line has a stable `event` and the step
  context (workflow, run, step, handler, attempt, lease version, worker, correlation id).
  `WorkflowRun.correlationId` defaults to the run id; captures use the HTTP request id
  (`genReqId` = random UUID; incoming `X-Request-Id` is not trusted), and LeadFlow steps pass it to
  the runs they start. `StepAttempt.retryAt` and `metadata` (`ctx.annotate`, ≤ 4 KB) added by
  migration `20261220090000_workflow_observability` (plus two run indexes).
- **History / inspection:** `inspect.ts` (`listRuns` with filters and keyset pages,
  `getRunDetail` with attempts, pending wake-ups and correlated runs); admin routes
  `/admin/api/workflows`, `/:id`, `/metrics`, `/recovery`, `POST /:id/{cancel,pause,resume,retry}`.
- **Metrics:** `metrics.ts` `workflowMetrics()`: scheduler (due, lag, leased, expired, poison,
  outbox), workers (active/stale, leases each), attempts (outcomes, p50/p95/max), retries
  (retried, rate limited, reassigned, outcome unknown, succeeded after retry), failures (by
  workflow, top errors), runs per type, in one snapshot transaction.
- **Phase 6 open items closed:** poison steps are deferred 5 min by the reaper and counted
  (`recoveryStatus().poisonSteps`); finished runs pruned after `WORKFLOW_RETENTION_DAYS` (30).
- **Fix found on the way:** `claimDueSteps` returned claims in no defined order
  (`INSERT … RETURNING`), which made a scheduler test flaky; it now orders by `availableAt`, id.
- **Docs:** `operations.md` (operator guide: endpoints, metrics, log events, runbooks, retention,
  config), `execution-examples.md` (mermaid diagrams + real inspection output from an engine-mode
  E2E run; the one log line shown is labeled illustrative), `limitations.md` (17 items);
  `reliability.md` (C13, recovery mechanisms table, duplicate §7 heading fixed),
  `state-machine.md` §3, `workflow-engine.md` Phase 7 status, `leadflow-integration.md`, ADR 0010
  follow-up, ENVIRONMENT.md, `.claude/CLAUDE.md`, README (engine section, docs table, broken
  TESTING.md row fixed). Unmeasured throughput claims in earlier docs were corrected: no load test
  exists yet (Phase 8).

Verification (2026-12-18, Node 24, Compose PostgreSQL 17.11 + Redis 7.4.11):

- `prisma validate`, `lint`, `format:check`, `typecheck`, `build`, `doctor`: pass
- Drift check exit 0 on dev and test DBs; client regenerates byte-identically
- `npm test`: 29 files, **395 passed** (392 existing + 3 new admin route tests)
- integration alone: 18 files, **246 passed** (236 existing + 9 in `workflow-observability.test.ts`
  + 1 in `flows.test.ts`)
- e2e alone: 7 files, **20 passed** (unchanged)
- `npm run test:db`: 25 files, **266 passed**
- `workflow-observability` + `workflow-scheduler` + `flows` 5 more times: 41/41 each
- All relative links in `docs/architecture` and README resolve, except README's pre-existing
  link to `docs/next-steps.md` (deleted in the working tree before this work; left untouched)

---

# PHASE 8 — Final Validation

### Objective
Validate the entire implementation and prepare technical evidence.

### Tasks

- [x] Run all unit tests.
- [x] Run all integration tests.
- [x] Run all end-to-end tests.
- [x] Run all failure injection tests.
- [x] Run concurrency tests.
- [x] Run database migration validation.
- [x] Verify clean application startup.
- [x] Verify application recovery after restart.
- [x] Verify existing functionality.
- [x] Review architecture against implementation.
- [x] Review documentation against actual behavior.
- [x] Record test execution results.
- [x] Record unresolved limitations.
- [x] Prepare final architecture summary.
- [x] Prepare evidence of the custom engine implementation.

### Deliverables
- Final test report.
- Architecture documentation.
- Reliability evidence.
- Updated project README.
- Final implementation summary.

### Completion criteria
The project demonstrates a working custom workflow engine with reproducible evidence of persistence, coordination, idempotency, failure handling, and recovery.

### Status: ✅ Complete (2026-12-18)

Report: [final-report.md](../docs/architecture/final-report.md) (test results, failure
injection, concurrency, migrations, startup/restart, crash recovery, throughput, architecture
and docs review, engine evidence, unresolved limitations). No product code changed in this phase.

- **New evidence:** `test/e2e/engine-crash-recovery.test.ts` (2 tests: SIGTERM and SIGKILL of a
  real engine-mode worker process; recovered 36 s after the kill, sends recorded once, attempts
  `[lease_expired (outcomeUnknown), succeeded]`). `test/bench/workflow-throughput.ts`
  (benchmark, in-process or `--processes`) and `test/bench/live-check.ts` (built `dist/` API and
  worker: startup, capture, worker restart, `--restart-postgres`, shutdown). Neither script is a
  Vitest project; both use the guarded test database only and clean up.
- **Measured:** 186 steps/s with one worker process, 263–315 with 2–8. The limit is WAL flushes
  (41% of active database time), not engine code or database CPU. Idle start-to-finish latency
  without wake-ups is ≤ 5.1 s (the poll interval). Live check: worker ready in 0.5 s, API in
  0.6 s; capture processed in 1.4 s; nothing lost across a worker restart or a PostgreSQL
  restart; recovery status all zero; exit codes 0.
- **Docs corrected:** the design data-model table (missing attempt columns and Phase 7 indexes;
  worker column `workflows`, not `queues`), retry-table step names (`send`, `advance`), and
  "not measured" throughput notes now point at the measurement. TESTING.md documents the new
  test and the bench scripts.
- **Incident during the phase (resolved):** a `vitest list --json <file>` command overwrote the
  untracked `test/workflow-retry.test.ts` with JSON (Vitest reads the next argument as the
  output path). It was restored byte for byte from the session transcript of its only write
  (no later edits). Verified: prettier, eslint and tsc clean, 15/15 tests, unit total back to
  395. The full gate below ran before the overwrite. It applies unchanged, because the
  restored file is identical to the one that gate ran.

Verification (2026-12-18, Node 24.20.0, Compose PostgreSQL 17.11 + Redis 7.4.11, WSL2, 8 CPUs):

- `prisma validate`, `lint`, `format:check`, `typecheck`, `build`, `doctor`: pass
- Drift check exit 0 on dev and test DBs; client regenerates byte-identically
- `npm test`: 29 files, **395 passed** (re-run after the restore: 395)
- `npm run test:integration`: 18 files, **246 passed**
- `npm run test:e2e`: 8 files, **22 passed** (16 legacy-mode tests unchanged, 4 engine-mode,
  2 new engine crash tests)
- `npm run test:db`: 26 files, **268 passed** (193 s)
- Failure injection: `workflow-failures.test.ts` 9/9; chaos with seeds 1, 4242, 31337 and a
  random seed: each passed
- Concurrency subset (10 tests across `workflow-core`, `-scheduler`, `-reliability`): 10/10
- `engine-crash-recovery.test.ts`: passed in all 8 runs (6 alone, plus `test:e2e` and `test:db`)
- Migrations on two fresh databases: 11 applied by each runner, second run 0, drift 0, `migrate
  status` up to date, `migrate deploy` after the engine-free runner a no-op; scratch DBs dropped
- Benchmarks: every configuration 100% succeeded attempts, one attempt per step, 0 consistency
  violations; no `bench-*` rows left behind

---

# Progress Tracking

| Phase | Status |
|---|---|
| Phase 0 — Assessment | ✅ Complete (12/12 tasks) |
| Phase 1 — Architecture | ✅ Complete (15/15 tasks) |
| Phase 2 — Workflow Core | ✅ Complete (15/15 tasks) |
| Phase 3 — Scheduler | ✅ Complete (15/15 tasks) |
| Phase 4 — Reliability | ✅ Complete (25/25 tasks) |
| Phase 5 — Failure Testing | ✅ Complete (17/17 tasks) |
| Phase 6 — Integration | ✅ Complete (11/11 tasks) |
| Phase 7 — Observability | ✅ Complete (15/15 tasks) |
| Phase 8 — Final Validation | ✅ Complete (15/15 tasks) |

## Final Project Definition

LeadFlow is a lead management platform powered by a custom Durable Workflow Engine.

The engine independently manages persistent workflow state, scheduling, worker coordination, idempotency, retry policies, transactional event delivery, and crash recovery.

Its central engineering challenge is maintaining reliable workflow execution under duplicate events, concurrent workers, interrupted processes, and infrastructure failures.

The implementation is validated through automated failure-injection, concurrency, integration, and recovery tests.

**Important:** A task can only be marked complete when its implementation exists and its verification has passed. Documentation alone does not satisfy an implementation requirement.