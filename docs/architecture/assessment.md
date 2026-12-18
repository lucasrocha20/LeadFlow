# Phase 0 — Repository Assessment

Baseline for the Durable Workflow Engine plan (`.claude/PLAN.md`). Assessed at commit `aa9af17`
on 2026-12-17. Nothing in the application was changed for this phase.

## 1. Repository structure

| Area                                                  | Contents                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/` (≈6,750 lines, excluding the generated client) | API (`server.ts`, `api.ts`, `app.ts`, `routes/`), worker (`worker.ts`, `pipeline.ts`), one folder per stage: `capture/`, `qualification/`, `contact/`, `followup/`, `inbound/`, `crm/`, plus `admin/`, `privacy/`, `dryRun/`, and `queue.ts`, `reconcileLeads.ts`, `migrations.ts`, `startup.ts`, `config.ts` |
| `src/generated/prisma/`                               | Committed Prisma 7 client (see `docs/meridian/OFFLINE_INSTALL.md`)                                                                                                                                                                                                                                            |
| `prisma/`                                             | `schema.prisma`, 7 migrations, `seed.ts`                                                                                                                                                                                                                                                                      |
| `config/`                                             | `scoring.json` (rules), `contact.json` (per-tier plans, quiet hours), `crm.json` (stages, owners)                                                                                                                                                                                                             |
| `test/`                                               | 27 unit files, 11 integration files (`test/db`), 6 E2E files (`test/e2e`)                                                                                                                                                                                                                                     |
| `scripts/`                                            | `doctor.ts`, `migrate.ts`, `crm-requeue.ts`, `prisma-generate.mjs`, `verify-offline-install.sh`                                                                                                                                                                                                               |
| CI / packaging                                        | `.github/workflows/ci.yml` (check, db, docker jobs), multi-stage `Dockerfile`, `docker-compose.yml` (Postgres + Redis only)                                                                                                                                                                                   |

There is **no frontend**. The only UI is Bull Board, mounted under the authenticated admin API.

## 2. Existing architecture

```mermaid
flowchart LR
  subgraph API["API process (Fastify)"]
    WH["POST /webhooks/forms/:provider"] --> CAP[captureLead]
    RP["POST /webhooks/replies/*"] --> INB[handleInbound]
    UN["GET/POST /unsubscribe"] --> OPT[optOut]
    ADM["/admin/api/*, Bull Board"]
  end

  subgraph PG["PostgreSQL (source of business state)"]
    LEAD[(Lead)]
    EV[(LeadEvent<br/>append-only, unique dedupeKey)]
    ENR[(Enrollment<br/>nextRunAt)]
    CFG[(Sequence / Step / Template)]
    PRIV[(ConsentRecord / Suppression / Erasure)]
  end

  subgraph R["Redis (BullMQ)"]
    Q1[[lead.captured]]
    Q2[[lead.qualified]]
    Q3[[message.send]]
    Q4[[followup.step]]
    Q5[[crm.sync]]
    DLQ[[crm.sync.dead]]
  end

  subgraph W["Worker process (startPipeline)"]
    QL[qualifyLead]
    PL[planFirstContact]
    SM[sendMessage]
    FS[runFollowUpStep]
    CS[syncLead]
    T["timers: reconcile enrollments + stranded leads (10 min),<br/>CRM sweep (30 s), alerts (1 min), retention (1 h)"]
  end

  CAP -- "tx: lead + captured event" --> PG
  CAP -- "enqueue after commit" --> Q1
  Q1 --> QL -- "tx: score + scored event" --> PG
  QL --> Q2 --> PL --> Q3
  Q3 --> SM -- "provider call, then tx: message_sent (+ enroll)" --> PG
  SM -- "first step" --> Q4 --> FS -- "tx: advance Enrollment" --> PG
  FS --> Q3
  T -- "find work in PG" --> PG
  T -- "re-enqueue with original job ids" --> R
  T --> Q5 --> CS -- "contact, stage, notes; cursor per event" --> PG
  CS -- "permanent / last attempt" --> DLQ
  SM -. "email / WhatsApp" .-> EXT1((Resend,<br/>WhatsApp Cloud))
  CS -. HTTPS .-> EXT2((HubSpot))
```

Each stage follows one pattern: a handler writes a `LeadEvent` whose unique `dedupeKey` is derived
from its input, catches the unique violation for concurrent duplicates, then enqueues the next job
**after** the commit, using the event id as the BullMQ job id.

### 2.1 Modules (verified by reading the code)

| Stage            | Entry                                             | Writes                                                                                     | Concurrency control                                    | Idempotency key                                      |
| ---------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------ | ---------------------------------------------------- |
| Capture          | `capture/captureLead.ts`                          | Lead (create or merge), `captured`, consent records                                        | `pg_advisory_xact_lock(hashtext(email/phone))`, sorted | `<source>:<externalId>`                              |
| Qualification    | `qualification/qualifyLead.ts` (pure `engine.ts`) | score, tier, status, `scored`                                                              | `SELECT … FOR UPDATE` on Lead                          | `scored:<captured event id>`                         |
| Contact planning | `contact/planFirstContact.ts`                     | nothing (enqueues only)                                                                    | none; relies on send-time checks                       | `first-contact:<lead>:<channel>`, `rep-alert:<lead>` |
| Send             | `contact/sendMessage.ts`                          | `message_sent` / `rep_notified` / `message_failed`, `contacted`, enrollment                | conditional `updateMany(status: qualified)`            | the job's `dedupeKey`                                |
| Follow-up        | `followup/runStep.ts`, `enrollment.ts`            | Enrollment (`currentStep`, `nextRunAt`, status), `unresponsive`                            | `FOR UPDATE` on Enrollment                             | `follow-up:<enrollment>:<step>`                      |
| Inbound          | `inbound/handleInbound.ts`, `optOut.ts`           | `reply_received`, `opted_out`, `engaged` / `do_not_contact`, stops sequences               | `FOR UPDATE` on Lead                                   | `reply:<channel>:<provider message id>`              |
| CRM              | `crm/syncLead.ts`, `webhook.ts`                   | `crmId`, cursor (`crmSyncedThrough`, `crmSyncedEventId`), `crm_synced` / `crm_sync_failed` | one CRM worker (concurrency 1)                         | per-event cursor                                     |
| Stranded leads   | `reconcileLeads.ts`                               | nothing (re-enqueues)                                                                      | original job ids                                       | —                                                    |

### 2.2 Queues and workers (`queue.ts`, `pipeline.ts`)

| Queue                                              | Concurrency  | Attempts / backoff                                   | Retention                     |
| -------------------------------------------------- | ------------ | ---------------------------------------------------- | ----------------------------- |
| `lead.captured`, `lead.qualified`, `followup.step` | 5            | 5, exponential from 1 s (≈15 s in total)             | completed 24 h, failed 7 days |
| `message.send`                                     | 10           | 6, exponential from 5 s (≈2.5 min)                   | same                          |
| `crm.sync`                                         | 1            | 8, exponential from 30 s (≈64 min), then dead letter | removed immediately           |
| `crm.sync.dead`                                    | not consumed | —                                                    | until requeued                |

BullMQ defaults apply to every worker: `lockDuration` 30 s, `stalledInterval` 30 s,
`maxStalledCount` 1. A job whose worker dies is picked up by another worker after the lock
expires (tested by `test/e2e/crash-recovery.test.ts`, SIGKILL case).

### 2.3 Integrations

| Integration        | Adapter                        | Idempotency at the provider                                              | Failure classification                                                                |
| ------------------ | ------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Email (Resend)     | `contact/adapters/resend.ts`   | `idempotency-key` header = dedupe key (24 h, Resend-side)                | 429/5xx retryable, other 4xx `PermanentSendError`                                     |
| WhatsApp Cloud API | `contact/adapters/whatsapp.ts` | **none** (the API has no idempotency key)                                | same                                                                                  |
| HubSpot            | `crm/adapters/hubspot.ts`      | contact matched by stored id, then email; notes are not idempotent       | `CrmRateLimitError`, `CrmPermanentError`, `CrmNotFoundError`; in-process rate limiter |
| Dry-run            | `dryRun/`                      | deterministic ids from the dedupe key; failure injection per integration | real error classes                                                                    |

SMS is a channel in the schema but has no provider. Every outbound call goes through `fetch`, so `OFFLINE_MODE`'s guard covers it.

## 3. Test infrastructure and baseline results

Three Vitest projects (`vitest.config.ts`). Integration and E2E tests refuse to run against
anything but a `*_test` database and a Redis database other than the app's
(`test/setup/guard.ts`). Each DB test uses its own BullMQ prefix. E2E tests run the real API and
pipeline (`test/e2e/support.ts`) and include child-process crash tests.

Baseline run on 2026-12-17, commit `aa9af17`, Node 24.20.0, Docker Compose Postgres and Redis:

| Command                            | Result                         |
| ---------------------------------- | ------------------------------ |
| `npx prisma validate`              | pass                           |
| `npm run lint`                     | pass                           |
| `npm run format:check`             | pass                           |
| `npm run typecheck`                | pass                           |
| `npm run build`                    | pass                           |
| `npm run doctor`                   | pass (exit 0)                  |
| `npm test` (unit)                  | **27 files, 315 tests passed** |
| `vitest run --project integration` | **11 files, 100 tests passed** |
| `vitest run --project e2e`         | **6 files, 16 tests passed**   |

No failures. One previously flaky test (`test/db/crm.test.ts`, millisecond timestamp ties) was
fixed in `89ed6e5` and passed 15 consecutive runs then.

Existing reliability coverage the engine work must keep green: duplicate webhook bursts,
redelivered jobs, two workers on the same queues, DB failure mid-capture, queue failure after
commit, DB failure after the provider accepted a message (characterizes the at-least-once
window), SIGTERM drain, SIGKILL recovery, stranded-lead reconciliation, CRM dead letter and
requeue.

## 4. Technical debt and gaps

### 4.1 Against the plan's engineering requirements

| #   | Requirement                     | Current state                                                                                                                                                                                                                                                              | Gap                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | PostgreSQL owns workflow state  | Business state is in Postgres, but _execution_ state (which step is pending, attempt count, next retry time, lock owner) lives only in BullMQ/Redis. Progress is implicit: inferred from `LeadEvent` rows, `Lead.status` and `Enrollment`.                                 | No workflow run, step or attempt records.                                                                                                                                                                                                                                                                                                                                                                         |
| G2  | Explicit state transitions      | `Lead.status` is written in 6 places (`qualifyLead`, `sendMessage`, `runStep`, `optOut`, `handleInbound`, `crm/webhook`), some with conditional `updateMany` guards, none through a transition table.                                                                      | No central state machine; invalid transitions aren't rejected.                                                                                                                                                                                                                                                                                                                                                    |
| G3  | Worker leases and recovery      | BullMQ's Redis lock (30 s). Recovery depends on Redis keeping the job.                                                                                                                                                                                                     | No database lease, no fencing: a worker paused longer than its lock can still commit after another worker took over (handlers are idempotent, which limits the damage).                                                                                                                                                                                                                                           |
| G4  | Retry policy and backoff        | BullMQ `attempts`/`backoff`, per queue. Attempt counts live in Redis.                                                                                                                                                                                                      | Not engine-owned; not visible in Postgres; lost with Redis.                                                                                                                                                                                                                                                                                                                                                       |
| G5  | Retry exhaustion                | `crm.sync` has a dead letter. Other queues: the job stays _failed_ in Redis for 7 days; `message.send` records `message_failed`.                                                                                                                                           | **A `lead.captured` or `lead.qualified` job that fails 5 times (a database outage of ≈15 s is enough) leaves the lead stranded: the stranded-lead reconcile re-adds the same job id, which BullMQ ignores while the failed job is kept.** Only `retry-failed` in the admin API recovers it. Verified against Redis on 2026-12-17: after a job fails, `add()` with the same job id leaves `failed: 1, waiting: 0`. |
| G6  | Transactional outbox            | Enqueue happens after the commit (dual write). Lost enqueues are repaired by sweeps: stranded leads and enrollments every 10 min, CRM every 30 s.                                                                                                                          | No outbox; recovery latency up to 10 min plus `STUCK_AFTER_MS`; one sweep per stage.                                                                                                                                                                                                                                                                                                                              |
| G7  | Crash after an external request | `sendMessage` calls the provider, then commits `message_sent`. A crash between the two resends on retry (test: `resilience.test.ts:407`). Resend dedupes for 24 h; WhatsApp doesn't. `syncLead` logs a note, then moves its cursor: a crash between them repeats one note. | At-least-once to providers. No record of the send attempt before the call, so an "outcome unknown" state can't be detected or reported.                                                                                                                                                                                                                                                                           |
| G8  | Execution history               | `LeadEvent` is the business audit trail; attempts and errors are only in logs and BullMQ.                                                                                                                                                                                  | No attempt history in Postgres.                                                                                                                                                                                                                                                                                                                                                                                   |
| G9  | Observability                   | Admin metrics are SQL over `LeadEvent`; queue stats from BullMQ; alerts.                                                                                                                                                                                                   | No scheduler, worker, retry or failure metrics for a workflow engine.                                                                                                                                                                                                                                                                                                                                             |

### 4.2 Other debt found

- **Stale links.** `docs/next-steps.md` was deleted in the working tree (uncommitted). It is still
  linked from `README.md` (3 places), `docs/meridian/ARCHITECTURE.md`,
  `END_TO_END_VALIDATION.md`, `BASELINE_AUDIT.md`, `MILESTONES.md` and a comment in
  `test/e2e/resilience.test.ts:408`.
- **`.claude/CLAUDE.md`** is untracked (it was removed from git in `aa9af17` and exists again
  locally). It is the project's working instructions; whether it is versioned is the owner's call.
- **Creating migrations needs Prisma's schema engine** (`prisma migrate diff`), which is
  downloaded from `binaries.prisma.sh`. It is cached on this machine. Applying migrations doesn't
  need it (`src/migrations.ts`). After each schema change, the committed client must be
  regenerated and committed (CI checks this).
- **Wrong comment in `src/queue.ts:127`.** It says the CRM retries last "about 4 hours"; 8
  attempts doubling from 30 s add up to ≈64 minutes (30 s … 32 min). The code is fine; the
  comment overstates the budget.
- **`createdAt` is the transaction start time** (`@default(now())`). Any new table read
  incrementally (an outbox, for example) must not rely on `createdAt` order alone.

## 5. Reusable components

| Component                                                                                        | Reuse in the engine                                                                                           |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Stage handlers (`qualifyLead`, `planFirstContact`, `sendMessage`, `runFollowUpStep`, `syncLead`) | Become step implementations. They are already idempotent per dedupe key and re-check eligibility at run time. |
| `LeadEvent` + `dedupeKey`                                                                        | Stays the business audit trail and the per-step idempotency guard.                                            |
| Error classes (`PermanentSendError`, `CrmPermanentError`, `CrmRateLimitError`)                   | Map directly to retryable/permanent classification.                                                           |
| Dry-run adapters and failure injection (`DRY_RUN_*_FAILURE`, latency)                            | Failure-injection harness for Phase 5.                                                                        |
| `test/e2e/support.ts` (`e2eContext`, child-process worker)                                       | Crash and restart tests.                                                                                      |
| `startup.ts` (`gracefulShutdown`, connection checks), `logger.ts` (redaction)                    | Worker lifecycle and structured logs.                                                                         |
| `src/migrations.ts`                                                                              | Applies the engine's migrations offline.                                                                      |
| `QueueMonitor`, alerts, admin auth                                                               | Inspection endpoints and alerts for the engine.                                                               |
| BullMQ                                                                                           | Transport only (wake-ups), if kept.                                                                           |

## 6. Proposed implementation strategy

These are proposals. The decisions that shape later phases go into ADRs in Phase 1 before any
code is written.

1. **A generic engine module, `src/workflow/`,** with no lead-specific code. LeadFlow registers
   a workflow definition (steps, retry policy per step) and step handlers.
2. **Postgres tables** (Phase 1 schema proposal): workflow runs (type, business key unique per
   type for idempotent creation, state, version), steps (state, attempt, next attempt time, lease
   owner, lease expiry, lease token, last error), attempt history, outbox. Inputs carry ids, not
   personal data, and rows referencing a lead cascade on erasure, so the privacy guarantees hold.
3. **Claiming with `FOR UPDATE SKIP LOCKED`** and a lease checked against the database clock.
   Every commit by a worker is conditional on its lease token (fencing), so a stale worker can't
   overwrite a reassigned step.
4. **Retries owned by the engine:** attempt count, backoff and next attempt time in Postgres;
   retryable vs. permanent from the existing error classes; terminal failure recorded and
   inspectable, replacing the CRM-only dead letter.
5. **Outbox for wake-ups:** step state and an outbox row commit together; a dispatcher publishes
   to BullMQ (or the scheduler polls directly). BullMQ carries step ids only, never state, so
   losing Redis delays work but loses nothing. This replaces the per-stage reconcile sweeps.
6. **External calls:** record the attempt before calling the provider. A crash leaves an attempt
   with an unknown outcome, which is retried with the provider idempotency key where one exists
   (Resend) and otherwise retried at-least-once and reported. **No exactly-once claim for
   external delivery.**
7. **Migration of the lead pipeline (Phase 6) behind a switch**, stage by stage, with the
   existing E2E suite run in both modes. The old and new paths never process the same lead, so
   there is no double orchestration during the transition.
8. **Schema changes** use new migrations applied by `src/migrations.ts`, with the client
   regenerated and committed.

## 7. Risks

| Risk                                                                 | Mitigation                                                                          |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Two orchestrators processing the same lead during the transition     | A single switch; tests for both modes; no mixed mode per lead.                      |
| Breaking existing behavior (315 unit, 100 integration, 16 E2E tests) | Run the full suite after every task; existing tests are not weakened.               |
| Polling load and connection-pool exhaustion                          | Bounded batch claims, backoff when idle, one pool per process; measured in Phase 5. |
| Clock skew between workers                                           | Lease expiry computed with the database `now()`.                                    |
| Scope: Phase 6 rewires every stage                                   | Incremental stage-by-stage migration; each stage merged only when green.            |
| Erasure must remove personal data from new tables                    | Cascade from `Lead`; ids-only inputs; covered by the privacy tests.                 |
| `prisma migrate diff` needs the downloaded engine                    | Available on this machine; documented.                                              |
