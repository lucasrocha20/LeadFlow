# Final readiness report

- **Date:** 2026-12-17
- **Baseline:** commit `d3e8238`.
- **Work covered:** readiness Phases 0–7 (`.claude/MERIDIAN_READINESS.md`). That's 43 modified and 30 new files, uncommitted at the time of writing.
- **Target environment:**
  - Linux, 4 CPUs, 16 GB RAM;
  - Node.js 22 and npm;
  - PostgreSQL and Redis installed locally;
  - no Docker, no internet, no GPU.

Every result below was produced by a command that was actually run. Anything not verified says so.

## 1. Project overview

LeadFlow is an existing, working lead follow-up backend:

- It captures leads from website and Typeform webhooks, normalizes and deduplicates them, and records consent.
- It scores them with configurable JSON rules.
- It contacts them immediately over WhatsApp and email, with quiet hours and a rep alert for hot leads.
- It runs follow-up sequences until the lead replies or opts out.
- It keeps HubSpot updated with every event.

Around that pipeline sit:

- an admin API with metrics, alerts and a queue dashboard;
- privacy features (consent ledger, suppression, erasure, retention);
- an append-only audit trail of everything that happened to each lead.

## 2. Architecture summary

- **Two processes, one codebase:** a Fastify **API** and a BullMQ **worker**, sharing **PostgreSQL** (Prisma 7) and **Redis**.
- **Pipeline:** each stage writes a `LeadEvent` with a unique dedupe key, then enqueues the next job with the event id as the job id. That makes duplicate webhooks, redelivered jobs and a crash between commit and enqueue harmless.
- **Schedules:** follow-up schedules and the CRM backlog live in Postgres, and are rebuilt into Redis periodically.
- **Integrations:** every one sits behind an interface, with a deterministic dry-run implementation.

Details: [ARCHITECTURE.md](ARCHITECTURE.md).

## 3. Changes implemented

| Phase                     | Outcome                                | Main changes                                                                                                                                                                                                                                                                                                                                         |
| ------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 Baseline audit          | [BASELINE_AUDIT.md](BASELINE_AUDIT.md) | Read-only inspection; no code changed                                                                                                                                                                                                                                                                                                                |
| 1 Native PostgreSQL/Redis | Runs without Docker                    | `src/startup.ts`: actionable connection errors (service, target, hint, never credentials), throttled Redis error logs with recovery lines, bounded graceful shutdown (`SHUTDOWN_TIMEOUT_MS`). `npm run doctor` and `npm run db:setup`. The worker no longer prints `ioredis` stack traces during startup checks. [NATIVE_SETUP.md](NATIVE_SETUP.md). |
| 2 Offline integrations    | No real account or network needed      | Deterministic dry-run adapters with JSONL recording and configurable failures (`temporary[:N]`, `permanent`, CRM `rate_limit[:N]`) using the real error classes. `OFFLINE_MODE` (config refuses real providers; runtime guard blocks non-loopback `fetch`). [DRY_RUN_MODE.md](DRY_RUN_MODE.md).                                                      |
| 3 Test infrastructure     | Safe, Docker-free tests                | Vitest projects `unit` / `integration` / `e2e`. A global setup refuses anything but a `*_test` database and a separate Redis database, then migrates and seeds it. Every DB test uses its own BullMQ prefix and cleans up. CI uses `leadflow_test`. [TESTING.md](TESTING.md).                                                                        |
| 4 End-to-end validation   | System behavior demonstrated           | The 14-step workflow, duplicate webhooks and jobs, two competing workers, invalid payloads, provider failures with dead-letter recovery, database/queue failures, and SIGTERM/SIGKILL of real worker processes. `DRY_RUN_LATENCY_MS`. [END_TO_END_VALIDATION.md](END_TO_END_VALIDATION.md).                                                          |
| 5 Security audit          | Leaks closed                           | Query strings redacted from request logs, address fields censored, no personal data in dry-run logs, generic 5xx bodies, baseline security headers, dependency upgrades within current majors (advisories 26 → 5), test data on reserved domains. [SECURITY_AUDIT.md](SECURITY_AUDIT.md).                                                            |
| 6 Documentation           | README and reference docs              | README corrected and completed (unsupported claims removed, native/Docker setup paths, troubleshooting, docs index). [ARCHITECTURE.md](ARCHITECTURE.md), [ENVIRONMENT.md](ENVIRONMENT.md), [MILESTONES.md](MILESTONES.md).                                                                                                                           |
| 7 Final audit             | This report                            | Test `waitFor` deadlines moved to a monotonic clock (below). Native-run results recorded in NATIVE_SETUP and ENVIRONMENT.                                                                                                                                                                                                                            |

**Bugs found in the application:**

- The worker printed unhandled `ioredis` errors while Redis was down at startup (Phase 1).
- Secrets and personal data reached logs (Phase 5).
- Internal error messages reached HTTP callers (Phase 5).

All three are fixed and covered by regression tests. Phase 4 found no bug in the business logic.

**Found and fixed in the test infrastructure:**

- DB tests shared the default BullMQ queues (Phase 3).
- `waitFor` deadlines used the wall clock (Phase 7).

## 4. Validation commands executed

### Final run: target-environment conditions

A clean copy of the working tree (no `node_modules`, `.env`, build output or generated client) was validated by one script, run inside a Linux **user + network namespace**. The namespace has only a loopback interface: no internet, no DNS, and the Docker services' ports are unreachable. The run used uid 1000 and **Node.js 22.24.0 / npm 10.9.9**. It used **natively running PostgreSQL 18.7 and Redis 8.0.5**: official Ubuntu packages, extracted without root and started as local processes.

| Step                | Command(s)                                                                                                                              | Result                                                                                      |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Isolation           | interfaces, an outbound TCP connection, DNS, ports 5432/5433/6379/6380                                                                  | loopback only; internet unreachable; no DNS; all four ports unreachable                     |
| Offline install     | `npm ci --offline`                                                                                                                      | ✅ (from the npm cache; Prisma client generated)                                            |
| PostgreSQL          | `initdb`, `pg_ctl start`, `pg_isready`                                                                                                  | ✅ accepting connections on 127.0.0.1:5544                                                  |
| Redis               | `redis-server`, `redis-cli ping`                                                                                                        | ✅ `PONG`, `maxmemory-policy noeviction`                                                    |
| NATIVE_SETUP §2     | `CREATE ROLE leadflow …; CREATE DATABASE leadflow …; CREATE DATABASE leadflow_test …`                                                   | ✅                                                                                          |
| Configuration       | `.env` from `.env.example` (ports and two walkthrough secrets changed)                                                                  | `OFFLINE_MODE=true`, all providers `dry-run`                                                |
| Migrations and seed | `npm run db:setup`, run twice                                                                                                           | ✅ 7 migrations, 8 templates, 3 sequences; second run: nothing pending, nothing created     |
| Setup check         | `npm run doctor`                                                                                                                        | ✅ all 11 checks                                                                            |
| Static checks       | `prisma validate`, schema drift check, `lint`, `format:check`, `typecheck`, `build`                                                     | ✅ all                                                                                      |
| Processes           | `node --env-file=.env dist/server.js` and `dist/worker.js` (separately), `/health`, `/health/ready`, a website lead, `/admin/api/leads` | ✅ ready (database ok, redis ok); lead scored `hot` 80, `contacted`; dry-run record written |
| Graceful shutdown   | SIGTERM to both                                                                                                                         | ✅ exit codes 0 / 0                                                                         |
| Tests               | `npm test`, `npm run test:integration`, `npm run test:e2e`                                                                              | ✅ 315 / 91 / 15                                                                            |

The run's first attempt failed for two reasons that were not LeadFlow's: PostgreSQL's Unix-socket path exceeded 107 bytes in the scratch directory (fixed by running TCP-only, which LeadFlow uses), and an E2E wait timed out early (next section).

### Also run during this phase

| Command                                                              | Environment                    | Result                                             |
| -------------------------------------------------------------------- | ------------------------------ | -------------------------------------------------- |
| Full suite (lint, format, typecheck, build, unit, integration + E2E) | Node 24.20.0, Compose services | ✅ 315 unit, 106 integration + E2E                 |
| `crash-recovery.test.ts` alone, before the clock fix                 | Node 22, native, offline       | ✅ (recovery after 60 s)                           |
| Secret-pattern scan of the working tree (tracked + untracked)        | —                              | 1 hit: the known Typeform sample `responseToken`   |
| Scan for real-looking test addresses                                 | —                              | 0 (one doc that quoted old addresses was reworded) |
| Required documents present, links and anchors resolve                | —                              | ✅                                                 |

### The clock finding

In the first native run, the SIGKILL recovery test failed with "timed out", after **51 s** of a **120 s** wait. That's only possible if the wall clock jumped forward. `waitFor` measured its deadline with `Date.now()`, while Vitest measures with a monotonic clock. The host is a Hyper-V guest (WSL2) with Hyper-V TimeSync active, which steps the guest clock. No log line captures the step itself, so the cause is inferred, not proven.

The fix is correct regardless: all `waitFor` deadlines and the recovery measurement now use `performance.now()`. The complete run passed after that. Application code was checked for the same pattern: its timeouts use `setTimeout`, which is monotonic.

## 5. Test results

| Category    | Files  | Tests   | Node 22.24 (native, offline)        | Node 24.20 (Compose) |
| ----------- | ------ | ------- | ----------------------------------- | -------------------- |
| Unit        | 27     | 315     | ✅ 315 passed                       | ✅ 315 passed        |
| Integration | 9      | 91      | ✅ 91 passed                        | ✅ (part of 106)     |
| End-to-end  | 5      | 15      | ✅ 15 passed                        | ✅ (part of 106)     |
| **Total**   | **41** | **421** | **421 passed, 0 skipped, 0 failed** | **421 passed**       |

At the baseline there were 327 tests (242 unit + 85 DB). Without a database, 77 of them were skipped silently, and nothing ran natively or offline.

## 6. Known limitations

- **At-least-once provider delivery** in one failure window (the database fails after a provider accepted a message). The retry calls the provider again: Resend deduplicates, WhatsApp doesn't. Characterized by a test; the fix is planned (`docs/next-steps.md` §2.2).
- **CRM notes** can be duplicated in the same window (§2.5). **Lost `lead.captured`/`lead.qualified` jobs** after Redis data loss are not rebuilt (§2.1).
- **Crash recovery** takes about 60 s (BullMQ's default lock and stalled-check settings).
- **Real providers** (WhatsApp, Resend, HubSpot) are verified only through request-shape tests. No live account was used, by design.
- **Performance and capacity** have not been measured. No throughput, latency or resource figures are claimed.
- **The dry-run record file** is outside erasure and retention.
- **One shared admin token**, and Bull Board in full (read/write) mode.

## 7. Remaining risks

1. **Dependencies must be installable offline.** `npm ci --offline` works when two caches are primed, as verified here: npm's cache (`~/.npm`) for the lockfile's packages, and Prisma's engine cache (`~/.cache/prisma`, about 45 MB), which Prisma's install script reuses. A Meridian machine needs both (one online `npm ci` creates them), or a prepared `node_modules`, before the session.
2. **System-wide installation was not exercised.** `sudo apt-get install postgresql redis-server` and `sudo -u postgres psql` were not run (no root on the audit host). The same binaries and SQL were run without root.
3. **Node 22 behavior** was verified on 22.24.0. `engines` still says `>=20`, but the scripts need Node 22.9 or later (documented).
4. **The CI changes** (Phase 3) were simulated locally and haven't run on GitHub yet.
5. **5 dependency advisories** remain. They are assessed: 3 in the Prisma CLI, which isn't in the runtime image, and 2 in Bull Board's static-file lister, which isn't reachable with user input.
6. **Provider error text in logs** can include a recipient address.

## 8. Environment compatibility

| Requirement                     | Status                                                                   | Evidence                                                                     |
| ------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Node.js 22 compatibility        | ✅ Verified                                                              | Full run on 22.24.0 (§4)                                                     |
| npm dependency installation     | ✅ Verified (online in earlier phases; offline from a primed cache here) | `npm ci`, `npm ci --offline`                                                 |
| No Docker requirement           | ✅ Verified                                                              | Final run with native services; Docker unreachable from the namespace        |
| Native PostgreSQL connectivity  | ✅ Verified                                                              | PostgreSQL 18.7 as a local process; readiness, `doctor`, all suites          |
| Native Redis connectivity       | ✅ Verified                                                              | Redis 8.0.5 as a local process                                               |
| Database migrations             | ✅ Verified                                                              | `db:setup` (twice), drift check clean                                        |
| Synthetic seed data             | ✅ Verified                                                              | 8 templates and 3 sequences, no personal data; test data on reserved domains |
| API startup                     | ✅ Verified                                                              | `/health`, `/health/ready`                                                   |
| Worker startup                  | ✅ Verified                                                              | Separate process; startup checks pass                                        |
| Dry-run integrations            | ✅ Verified                                                              | Records written; E2E with failures and latency                               |
| No external network requirement | ✅ Verified                                                              | Everything above ran with only loopback available                            |
| Unit tests                      | ✅ 315 passed                                                            |                                                                              |
| Integration tests               | ✅ 91 passed                                                             |                                                                              |
| End-to-end tests                | ✅ 15 passed                                                             |                                                                              |
| Lint                            | ✅ Passed                                                                |                                                                              |
| Type checking                   | ✅ Passed                                                                |                                                                              |
| Production build                | ✅ Passed                                                                | `npm run build`; Docker images built in Phase 5                              |
| Graceful shutdown               | ✅ Verified                                                              | SIGTERM exits 0 (processes and E2E); timeout path unit-tested                |
| No real credentials             | ✅ Verified                                                              | History scan (Phase 5) and working-tree scan (this phase)                    |
| No confidential data            | ✅ Verified                                                              | Synthetic fixtures, reserved domains, screenshots inspected                  |
| Documentation complete          | ✅ Verified                                                              | 9 reference documents plus this report; links resolve                        |

The target's 4 CPUs and 16 GB of RAM were not reproduced (the audit host has 8 CPUs and 7 GB). Nothing in the workload needs more than the target provides, but this was not measured.

## 9. Final readiness assessment

**LeadFlow is ready to run and to be developed in the Meridian environment.** On Node 22, with locally running PostgreSQL and Redis, no Docker and no network access:

- it installs from a primed npm cache;
- it migrates and seeds its database;
- it starts the API and the worker independently;
- it processes leads end to end through deterministic dry-run integrations;
- it shuts down gracefully;
- it passes all 421 automated tests, with lint, type checking and the production build.

No real credentials, accounts or personal data are involved.

The conditions for that statement are in §7: dependencies must be in the npm cache before an offline session, and installing the database services system-wide is an ordinary operating-system step that wasn't exercised here. The limitations in §6 are product work, documented and planned, not obstacles to working on the project. This assessment is about engineering readiness. It doesn't claim production capacity or that any approval has been granted.
