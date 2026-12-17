# Meridian readiness audit: eligibility and project ambition

- **Date:** 2026-12-17
- **Brief:** `.claude/NEW_AUDIT_FOR_MERIDIAN.md`
- **Scope:** the repository at `28f47d6` plus the uncommitted working tree.
- **Uncommitted state:** the working tree still contains the remediation from the previous compliance audit ([MERIDIAN_REMEDIATION_LOG.md](MERIDIAN_REMEDIATION_LOG.md)). It touches 7 files and adds 2 reports.
- **Method:** this audit modified no files except this report. Its probes ran in scratch copies outside the repository.

Every finding is labeled:

- **Verified:** observed in the code or reproduced by running it.
- **Risk:** a plausible problem, with the evidence for it.
- **Unknown:** cannot be determined from the repository.

## 1. Executive assessment

**Requirement 1 (ambition) is met.** LeadFlow can credibly be positioned as _A Reliable Event-Driven Lead Processing System_.

- **Mechanisms, all verified in code:**
  - an append-only event log with unique dedupe keys;
  - event-derived job ids;
  - transactional, lock-protected stage transitions;
  - classified retries and a dead-letter queue (for CRM sync);
  - reconciliation from PostgreSQL (for follow-ups and CRM);
  - graceful and crash-tolerant workers.
- **Tests:** these guarantees are backed by named tests that inject the failures (duplicate webhooks, redelivered jobs, competing workers, database and queue failures, killed worker processes).
- **Gaps:** they are real and specific, which makes for good milestones: the DLQ covers only CRM sync, two pipeline stages aren't reconciled after Redis data loss, provider delivery is at-least-once, and nothing is measured.

**Requirement 2 (eligibility) shows no prohibited content.**

- There's no AI/ML functionality, offensive security, prohibited-domain code, real data, credentials or live-system dependency.
- Remaining eligibility items are owner attestations that the repository can't prove: ownership and employer rights, the origin of the Meridian brief text, and policy on AI-assisted authorship.

**Desktop compatibility has one blocking issue (verified by reproduction).**

- **The failure:** on a fresh machine whose only package source is an npm mirror, `npm ci` **fails**, because the project's `postinstall` (`prisma generate`) downloads Prisma's schema engine from `binaries.prisma.sh`, not from npm.
- **The consequences:** without that binary there is no generated client and no migrations. Then nothing runs: the API, the worker, the tests.
- **Why earlier runs passed:** every successful offline run so far (Phase 7) relied on a Prisma engine cache already present on the machine.

**Final status: READY AFTER CHANGES** (section 10).

## 2. Project ambition assessment

| Criterion                                                     | Assessment                                                                                                                                                                                                              | Evidence                                                                            |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Not a CRUD app                                                | **Verified.** The core is an asynchronous, multi-stage pipeline with external side effects (messages to people), not request/response data management.                                                                  | `src/pipeline.ts` (5 BullMQ workers plus periodic tasks), `src/queue.ts` (6 queues) |
| Central challenge is reliability under failure                | **Verified.** Duplicate webhooks, redelivery, crashes, transient failures and inconsistent states are handled explicitly and tested.                                                                                    | Sections 3.2–3.9                                                                    |
| Positioning as "Reliable Event-Driven Lead Processing System" | **Credible**, if it's stated with its known limits: at-least-once provider delivery in one window, no reconciliation for two stages, DLQ for CRM only. Claiming "exactly-once" or "no lost leads" today would be false. | Section 7                                                                           |

## 3. Verified architecture and capabilities

### 3.1 Event ingestion and persistence: verified

| Behavior                                                                                                                                      | Evidence                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| The webhook verifies the signature against the raw body and validates the payload with Zod: 401 on a bad signature, 400 on an invalid payload | `src/routes/webhooks.ts:26, 29, 37`; raw body in `src/routes/rawJson.ts` |
| Capture runs in one transaction, serialized per person by advisory locks on email and phone                                                   | `src/capture/captureLead.ts:43` (`pg_advisory_xact_lock`), `:95–96`      |
| Lead, consent records and the `captured` event are written together; the job is enqueued after commit                                         | `captureLead.ts:95–154`                                                  |
| Every event is a `LeadEvent` row with an optional unique `dedupeKey`                                                                          | `prisma/schema.prisma:110, 118`                                          |

### 3.2 Idempotency guarantees: verified (with one documented window)

| Mechanism                                                                                                                                                                                                            | Evidence                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Each stage derives a dedupe key from its input: capture `<source>:<externalId>`, qualification `scored:<captured event id>`, sends `first-contact:…` / `follow-up:…` / `rep-alert:…`, replies `reply:<channel>:<id>` | `captureLead.ts:88`, `src/qualification/qualifyLead.ts:53`, `src/contact/sendMessage.ts`    |
| Concurrent duplicates hit the unique constraint and resolve to the winner                                                                                                                                            | `captureLead.ts:147–148`, `qualifyLead.ts:94` (`isUniqueViolation`)                         |
| Job ids are event ids (or derived from the dedupe key), so re-enqueueing is a no-op                                                                                                                                  | `src/queue.ts:144, 147, 151, 157, 162`                                                      |
| A replayed webhook re-enqueues the same job, which heals a lost enqueue                                                                                                                                              | `captureLead.ts:83`                                                                         |
| A send checks for its `message_sent` event **before** calling the provider                                                                                                                                           | `sendMessage.ts:74`                                                                         |
| **Window:** if the database fails after a provider accepted a message, the retry calls the provider again. Resend deduplicates by `Idempotency-Key`; WhatsApp doesn't.                                               | `sendMessage.ts:116` (`idempotencyKey`); characterized by `test/e2e/resilience.test.ts:407` |

### 3.3 Queue and worker architecture: verified

| Queue            | Purpose                       | Concurrency | Evidence                                    |
| ---------------- | ----------------------------- | ----------- | ------------------------------------------- |
| `lead.captured`  | qualification                 | 5           | `src/queue.ts:5`, `src/pipeline.ts:131–142` |
| `lead.qualified` | first-contact planning        | 5           | `queue.ts:6`, `pipeline.ts:145–155`         |
| `message.send`   | provider calls                | 10          | `queue.ts:7`, `pipeline.ts:158–168`         |
| `followup.step`  | sequence steps (delayed jobs) | 5           | `queue.ts:8`, `pipeline.ts:171–177`         |
| `crm.sync`       | CRM push, serialized          | 1           | `queue.ts:9`, `pipeline.ts:182–199`         |
| `crm.sync.dead`  | dead letters (not consumed)   | —           | `queue.ts:11`                               |

The API and the worker are separate processes (`src/server.ts`, `src/worker.ts`), and the API only enqueues.

### 3.4 Retry and failure handling: verified

| Policy                                                                                            | Evidence                                                                         |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Default: 5 attempts, exponential backoff from 1 s; failed jobs kept 7 days                        | `src/queue.ts:78–82`                                                             |
| `message.send`: 6 attempts from 5 s                                                               | `queue.ts:88–89`                                                                 |
| `crm.sync`: 8 attempts from 30 s (about 4 h)                                                      | `queue.ts:128–129`                                                               |
| Permanent errors skip the remaining retries (`PermanentSendError` → `UnrecoverableError`)         | `sendMessage.ts:103–108, 180`                                                    |
| A message failure becomes a `message_failed` event, on a permanent error or the last attempt only | `sendMessage.ts:120`                                                             |
| A CRM rate limit pauses the queue instead of failing                                              | `src/crm/syncLead.ts` (`runCrmSyncJob`: `CrmRateLimitError` → `hooks.rateLimit`) |
| An admin endpoint retries a queue's failed jobs                                                   | `src/queue.ts:237–242`, `src/routes/admin.ts:157`                                |

### 3.5 Dead-letter queue: verified for CRM sync only

| Behavior                                                                                                                                                                                                                                             | Evidence                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| A permanent error, or the last attempt, dead-letters the lead: `crmSyncFailedAt`/`crmSyncError` set, an entry in `crm.sync.dead`                                                                                                                     | `src/crm/syncLead.ts:159–179`, `runCrmSyncJob`                         |
| Dead-lettered leads are skipped by later sweeps                                                                                                                                                                                                      | `syncLead.ts:41, 74`                                                   |
| Requeue by CLI or admin API                                                                                                                                                                                                                          | `syncLead.ts:183–196`, `scripts/crm-requeue.ts`, `src/routes/admin.ts` |
| An alert fires on any dead-lettered sync                                                                                                                                                                                                             | `test/alerts.test.ts:74`                                               |
| **No DLQ for the other queues.** Failed capture, qualification, send and follow-up jobs stay in BullMQ's failed set for 7 days (`removeOnFail`), then disappear. Sends leave a `message_failed` event; the other stages leave nothing in PostgreSQL. | `queue.ts:82`                                                          |

### 3.6 Worker recovery: verified

| Behavior                                                                                                                                                                                | Evidence                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Graceful shutdown: in-flight jobs finish, with a time limit (`SHUTDOWN_TIMEOUT_MS`)                                                                                                     | `src/startup.ts:219`, `src/config.ts:25`, `src/worker.ts:91`; `test/e2e/crash-recovery.test.ts:77` (SIGTERM → exit 0, sends completed) |
| After a crash, stalled jobs are recovered by another worker through BullMQ's lock expiry, with BullMQ defaults (not configured in the code). Measured at about 60 s, sent exactly once. | `crash-recovery.test.ts:103` (SIGKILL of a real worker process)                                                                        |
| Startup refuses to run with Postgres or Redis unreachable, or with seed data missing, naming the problem                                                                                | `src/startup.ts:71, 110`, `src/worker.ts`                                                                                              |

### 3.7 Reconciliation: verified for two of five stages

| Capability                                                                                                                               | Evidence                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| The follow-up schedule is persisted in PostgreSQL (`Enrollment.nextRunAt`) and its jobs are rebuilt at startup and every 10 minutes      | `src/followup/enrollment.ts:84`, `src/pipeline.ts:208`; `test/db/followup.test.ts:591` |
| The CRM backlog is derived from each lead's event cursor and swept every 30 s                                                            | `src/crm/syncLead.ts:30`, `pipeline.ts:209`                                            |
| **Not reconciled:** `lead.captured` and `lead.qualified` jobs lost with Redis data. Documented as a known limitation, recovered by hand. | `docs/deploy.md:23, 105`; no such function exists in `src/`                            |

### 3.8 Event history and auditability: verified

| Behavior                                                                                                                         | Evidence                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `LeadEvent` is append-only: nothing in `src/` updates or deletes events (deletion happens only by cascade when a lead is erased) | code search: no `leadEvent.update`, `delete` or `upsert`                                                 |
| 15 event types cover every stage, including sequence, CRM and consent events                                                     | `prisma/schema.prisma` (`LeadEventType`)                                                                 |
| The timeline, metrics, alerts and CRM activity feed are all derived from events                                                  | `src/admin/leads.ts:112`, `src/admin/metrics.ts:84–129`, `src/admin/alerts.ts:94`, `src/crm/syncLead.ts` |
| Consent changes are recorded with evidence; erasures are logged without personal data                                            | `src/privacy/consent.ts`, `src/privacy/erasure.ts`                                                       |

### 3.9 Automated tests and measurable guarantees: verified

421 tests (315 unit, 91 integration, 15 end-to-end), all passing as of 2026-12-17. The integration and end-to-end tests run only against a guarded `*_test` database (`test/setup/guard.ts`). The guarantees and the tests that measure them:

| Guarantee                                                                   | Test                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 10 identical concurrent webhooks give 1 lead, 1 contact                     | `test/e2e/resilience.test.ts:46`                                   |
| A redelivered job (new id, same data) changes nothing and calls no provider | `resilience.test.ts:67`                                            |
| 2 worker sets × 20 leads: each processed exactly once                       | `resilience.test.ts:100`                                           |
| Invalid input gets 401/404/400/413, with nothing persisted or enqueued      | `resilience.test.ts:125`                                           |
| CRM permanent failure → dead letter → requeue → synced                      | `resilience.test.ts:237`; `test/db/crm.test.ts:250`                |
| A database failure mid-transaction rolls back completely                    | `resilience.test.ts:342`                                           |
| A queue failure after commit is healed by the retry                         | `resilience.test.ts:369`                                           |
| At-least-once provider window (characterized)                               | `resilience.test.ts:407`                                           |
| SIGTERM: in-flight jobs complete. SIGKILL: recovered, sent once (~60 s)     | `test/e2e/crash-recovery.test.ts:77, 103`                          |
| Retries through BullMQ; `message_failed` only on the last attempt           | `test/db/contact.test.ts:360, 507`; `test/e2e/dry-run.test.ts:207` |
| A 429 is waited out without using an attempt                                | `test/db/crm.test.ts:338`; `test/crm-job.test.ts:23`               |
| The 14-step workflow, including an interrupted follow-up and audit order    | `test/e2e/workflow.test.ts:21`                                     |

**What isn't measured:** throughput, latency, recovery time under load, and behavior after Redis data loss. No benchmark exists (`docs/meridian/MILESTONES.md`, "Load test").

## 4. Eligibility risks

| Restriction                                                                    | Status                                                                        | Evidence and notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No employer, client or third-party confidential material                       | **Unknown → owner attestation**                                               | No markers found: no confidentiality notices, no company or client names, no internal hosts (see [MERIDIAN_AUDIT_REPORT.md](MERIDIAN_AUDIT_REPORT.md), C). Ownership can't be proven from the repository. The docs mention a "pilot" reviewed "with sales" for an unnamed business (`docs/deploy.md:82–97`, `docs/next-steps.md` Stage 1).                                                                                                                                                                                |
| No code without permission to share                                            | **Verified** for dependencies and license; **Risk** for the committed history | MIT license, © owner (`LICENSE`). 444 dependencies all from `registry.npmjs.org`; runtime licenses all permissive; MPL-2.0 and EPL-2.0 only in unmodified dev tooling. The Typeform docs sample ids are replaced in the working tree, but that fix is **uncommitted**, and the ids remain in history.                                                                                                                                                                                                                     |
| No AI/ML development, training, inference or serving                           | **Verified**                                                                  | No AI/ML dependency or code in `src/`, `scripts/`, `prisma/`, `config/` or `package.json`. "LLM-assisted qualification" appears only as an unbuilt idea: `docs/next-steps.md` §3.4 marks it out of scope, but `.claude/PLAN.md:123, 129` still lists it as an optional later step without that note (Risk: wording only). The development process used an AI coding assistant (`.claude/CLAUDE.md`, commit `Co-Authored-By` trailer); that's not ML functionality, but program rules on AI-assisted work are **Unknown**. |
| No security research or offensive functionality                                | **Verified**                                                                  | Security code is defensive only: signature verification, rate limiting, log redaction, an offline network guard. No scanning, exploitation or credential tooling.                                                                                                                                                                                                                                                                                                                                                         |
| No real personal, health, financial or children's data                         | **Verified**, with one Risk                                                   | The schema has no health, financial, identity-number, birth-date or minor fields (`prisma/schema.prisma`). Test data is fictional, on reserved domains. Risk: Brazilian placeholder phone numbers can't be guaranteed unassigned (previous audit, P-3).                                                                                                                                                                                                                                                                   |
| No real passwords, keys, tokens                                                | **Verified**                                                                  | No credential in files or history (previous audit, S-1). The local `.env` is untracked, never committed and holds placeholders; keep it out of the submission. Dev database login `leadflow:leadflow` is local-only.                                                                                                                                                                                                                                                                                                      |
| No live production systems or customer accounts                                | **Verified**                                                                  | All providers default to `dry-run` (`src/config.ts`); real adapters are built only on an explicit provider value (`src/contact/adapters/index.ts`, `src/crm/adapters/index.ts`). `.env.example` sets `OFFLINE_MODE=true`, which rejects real providers. The README section "Testing for real" is optional documentation, not a requirement.                                                                                                                                                                               |
| No prohibited biology, chemistry, explosives, missile or nuclear functionality | **Verified**                                                                  | Code search found none; the domain is sales lead follow-up.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Program text in the repository                                                 | **Unknown → owner attestation**                                               | `.claude/MERIDIAN_READINESS.md` (committed) plus `.claude/AUDIT_FOR_MERIDIAN.md` and `.claude/NEW_AUDIT_FOR_MERIDIAN.md` (untracked) reproduce Meridian's environment and submission rules. Whether that text may be included depends on its source.                                                                                                                                                                                                                                                                      |

## 5. External dependencies and prohibited-functionality risks

| Dependency                                                                                                                       | Needed?                                                                                                                                                                                  | Evidence                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WhatsApp Cloud API (`graph.facebook.com`), Resend (`api.resend.com`), HubSpot (`api.hubapi.com`), Slack-compatible alert webhook | **No.** Only when explicitly configured; dry-run implementations exist and are the default. `OFFLINE_MODE` refuses real providers at startup and blocks non-loopback `fetch` at runtime. | `src/contact/adapters/*.ts`, `src/crm/adapters/hubspot.ts`, `src/admin/alerts.ts`, `src/dryRun/offline.ts`; `test/dry-run.test.ts`, `test/e2e/dry-run.test.ts` (a `fetch` trap is never called) |
| npm registry                                                                                                                     | At install time only                                                                                                                                                                     | `package-lock.json`: 444 packages, all `registry.npmjs.org`, no git or tarball sources                                                                                                          |
| **`binaries.prisma.sh` (Prisma engines)**                                                                                        | **Yes, at install time. Not an npm package.**                                                                                                                                            | Reproduced below (6.2)                                                                                                                                                                          |
| Prisma update check                                                                                                              | No: harmless offline, disabled with `CHECKPOINT_DISABLE=1`                                                                                                                               | Documented in `docs/meridian/NATIVE_SETUP.md`                                                                                                                                                   |
| Docker images (`postgres:17-alpine`, `redis:7-alpine`, `node:22-bookworm-slim`)                                                  | **No.** Only for the optional Compose and deploy paths.                                                                                                                                  | `docker-compose.yml`, `Dockerfile`; no npm script calls Docker                                                                                                                                  |
| Shields.io badges (README)                                                                                                       | No: images only                                                                                                                                                                          | `README.md`                                                                                                                                                                                     |

No prohibited functionality was found (section 4).

## 6. Desktop compatibility assessment

### 6.1 Summary

| Requirement                                   | Status                                                         | Evidence                                                                                                                                                                                            |
| --------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux                                         | **Verified**                                                   | Developed and fully validated on Ubuntu 26.04 x86-64                                                                                                                                                |
| Node.js 22 and npm                            | **Verified**                                                   | Full suite on Node 22.24.0 / npm 10.9.9 (`FINAL_READINESS_REPORT.md`). `engines` says `>=20`, but the scripts use `--env-file-if-exists` (Node ≥ 22.9).                                             |
| PostgreSQL and Redis installed locally        | **Verified** (PostgreSQL 18.7, Redis 8.0.5 as local processes) | `FINAL_READINESS_REPORT.md` §4. Versions on the desktop are **Unknown**: tested with PostgreSQL 17 and 18 and Redis 7 and 8 only. Redis must use `maxmemory-policy noeviction`, the Ubuntu default. |
| No Docker                                     | **Verified**                                                   | Compose is optional; no npm script uses Docker; native setup documented (`docs/meridian/NATIVE_SETUP.md`)                                                                                           |
| No GPU                                        | **Verified**                                                   | No GPU-related dependency or code                                                                                                                                                                   |
| No internet or cloud dependencies at run time | **Verified**                                                   | The full system and all tests ran in a network namespace with only loopback (`FINAL_READINESS_REPORT.md`)                                                                                           |
| Incomplete package mirrors                    | **Blocking Risk (reproduced)**                                 | Prisma engines come from `binaries.prisma.sh`, outside npm (6.2)                                                                                                                                    |
| Startup instructions                          | **Verified**                                                   | `README.md`, `NATIVE_SETUP.md` (role, databases, `.env`, `db:setup`, `doctor`), `TESTING.md` (`TEST_DATABASE_URL`/`TEST_REDIS_URL`, `*_test` database)                                              |

### 6.2 Blocking issue: Prisma schema engine outside the npm registry (reproduced)

**Reproduction.** I made a scratch copy of the repository and gave `npm ci` a complete npm package source: the local npm cache, used with `--offline`. Prisma's own cache was empty, and `PRISMA_ENGINES_MIRROR` pointed at an unreachable address.

- **`npm ci` exits 1.** The root `postinstall` script (`prisma generate`, in `package.json`) fails with `request to …/schema-engine.gz.sha256 failed`.
- **After the failure:** there is no schema engine in `node_modules/@prisma/engines/` and no generated client (`src/generated/prisma`), so the API, the worker, the migrations and every test project are unusable.

**Why previous offline runs passed.** `~/.cache/prisma` already held the engine from an earlier online install. `FINAL_READINESS_REPORT.md` §7 listed that cache as a precondition, but it understated the consequence: without it, installation itself fails.

**Facts for the fix:**

- The engine is `schema-engine-debian-openssl-3.0.x`: 22.4 MiB, Apache-2.0, linked against `libssl.so.3`/`libcrypto.so.3`.
- It's needed for `prisma generate` (as configured here) and for `prisma migrate deploy` (`npm run db:setup`, and the integration/E2E test setup in `test/setup/services.ts`).
- At **run time**, the generated client uses the pure-JavaScript `pg` adapter and needs no engine (`src/db.ts`).
- Prisma supports `PRISMA_ENGINES_MIRROR` (an alternative download host) and `PRISMA_SCHEMA_ENGINE_BINARY` (a local binary).

**Unknown:** whether the evaluation desktop's mirror includes `binaries.prisma.sh`, or whether a pre-populated `~/.cache/prisma` or `node_modules` will be present.

### 6.3 Other compatibility notes

- **Platform packages:** the prebuilt native binaries (esbuild, rolldown, lightningcss for linux-x64) are ordinary npm optional packages. A mirror that includes them is enough. `msgpackr-extract` is optional and not required (pure-JS fallback).
- **Install scripts:** these are gated by `allowScripts` in `package.json` (`@prisma/engines@7.10.1`, `prisma@7.10.1`, `esbuild@0.28.2`).

## 7. Missing engineering capabilities

All of these are verified **absent** in the code:

| #   | Missing capability                                                                   | Why it matters                                                                  | Evidence                                                |
| --- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------- |
| M1  | Reconciliation for `lead.captured`/`lead.qualified` after Redis data loss            | Leads can stay unprocessed until fixed by hand                                  | `docs/deploy.md:105`; no function in `src/`             |
| M2  | Exactly-once provider delivery (an intent or outbox record before the provider call) | A WhatsApp message can be sent twice in one failure window                      | `test/e2e/resilience.test.ts:407`                       |
| M3  | A general dead-letter mechanism for all stages, with a durable record in PostgreSQL  | Non-CRM failures vanish from BullMQ after 7 days, and only sends leave an event | `src/queue.ts:82`                                       |
| M4  | Configurable worker lock and stalled-check settings, with tests                      | Crash recovery takes ~60 s on defaults; nothing in the code controls it         | `src/pipeline.ts` (no `lockDuration`/`stalledInterval`) |
| M5  | Measured performance (throughput, latency per stage, recovery time)                  | No quantitative reliability or performance claim can be made                    | `docs/meridian/MILESTONES.md` ("Load test")             |
| M6  | A metrics endpoint (queue depth, job outcomes, durations)                            | Health is visible only through logs and on-demand SQL                           | no exporter in `src/`                                   |
| M7  | Automated Redis-data-loss and outage tests across the pipeline                       | Recovery from Redis data loss isn't covered by tests                            | `test/`                                                 |
| M8  | Install without Prisma's binary host                                                 | Blocks the desktop                                                              | Section 6.2                                             |

## 8. Recommended milestones

Each is at least several hours of work, has a verifiable outcome, and builds on what exists. M2–M4 match `PROJECT_PROPOSAL.md`.

| Milestone                                                    | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Done when                                                                                                                                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Install and migrate without Prisma's binary host** (M8) | Remove the engine from the install path. Options, from least to most invasive: (a) make `postinstall` tolerate a missing engine and commit the platform-independent generated client (about 720 KB of TypeScript), with migrations applied by a small SQL runner over `prisma/migrations/*/migration.sql` that keeps `_prisma_migrations` compatible; (b) document and script `PRISMA_SCHEMA_ENGINE_BINARY`/`PRISMA_ENGINES_MIRROR` for environments that provide the engine; (c) vendor the 22 MiB engine (Apache-2.0, OpenSSL 3, Linux only), which isn't recommended. | `npm ci` from an npm-only source succeeds with an empty Prisma cache; `db:setup`, `doctor` and all 421 tests pass in a network-less namespace; the existing reproduction becomes a CI check |
| **2. Recover stranded leads** (M1, M7)                       | A periodic `reconcileStuckLeads` that re-enqueues under the original job ids, plus a "stuck leads" alert                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | An E2E test deletes Redis data mid-pipeline and every lead is still contacted exactly once                                                                                                  |
| **3. Exactly-once provider sends** (M2)                      | A send-intent record before the provider call; "unknown delivery" handling on retry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `resilience.test.ts:407` asserts one provider call; crash-point integration tests pass                                                                                                      |
| **4. Durable dead letters for every stage** (M3)             | Record final failures of every queue in PostgreSQL (an event or table), list and requeue them through the admin API, and alert on them                                                                                                                                                                                                                                                                                                                                                                                                                                   | A forced permanent failure in each stage is visible after BullMQ's retention window and can be requeued                                                                                     |
| **5. Reliability measurements** (M4, M5, M6)                 | An offline benchmark (throughput and per-stage latency), configurable lock and stalled settings, measured recovery time, and a metrics endpoint                                                                                                                                                                                                                                                                                                                                                                                                                          | A committed report with numbers on a stated machine; recovery time measured across settings                                                                                                 |

## 9. Prioritized remediation plan

Recommendations only. Nothing was implemented.

| Priority | Action                                                                                                                                                                                                                                                | Type        | Closes                                 |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | -------------------------------------- |
| **P0**   | Make installation independent of `binaries.prisma.sh` (milestone 1). At minimum, confirm whether the desktop provides Prisma engines; if it does, document the variables to set.                                                                      | Engineering | Blocking issue 6.2                     |
| **P0**   | Commit the previous audit's remediation, so the fixes (reserved domains, Typeform ids, screenshot) are in what gets submitted                                                                                                                         | Git         | Section 4, "permission to share"       |
| **P1**   | Owner attestations: (a) LeadFlow is personally owned and not subject to employer or client rights; (b) the Meridian brief text in `.claude/` may be included, or remove those files from the submission; (c) program rules on AI-assisted development | Owner       | Section 4, Unknowns                    |
| **P1**   | Mark the LLM idea in `.claude/PLAN.md:123, 129` as out of scope, like `docs/next-steps.md` §3.4                                                                                                                                                       | Docs        | AI/ML wording risk                     |
| **P1**   | Submit with `git archive` (no `.env`, no `node_modules`, no history) unless history is required                                                                                                                                                       | Packaging   | `.env` exposure; old values in history |
| **P2**   | Decide on placeholder phone numbers                                                                                                                                                                                                                   | Owner       | Personal-data caveat                   |
| **P2**   | State the tested service versions and the Node ≥ 22.9 requirement in `package.json` `engines`                                                                                                                                                         | Docs/config | Version unknowns                       |
| **P3**   | Milestones 2–5                                                                                                                                                                                                                                        | Engineering | Section 7                              |

## 10. Final status

**READY AFTER CHANGES**

- **Ambition:** meets the bar. The reliability mechanisms exist and are tested; the gaps are clear and well-scoped.
- **Eligibility:** no prohibited content found. Three owner attestations remain (ownership and employer rights, the Meridian brief text, AI-assistance policy).
- **Desktop:** one blocking issue, reproduced. `npm ci` fails without access to Prisma's binary host, which a package mirror doesn't cover. Fix or confirm it (P0) before submission. With the engine available, everything else was verified offline, on Node 22, with locally running PostgreSQL and Redis.
