# Meridian remediation report

- **Brief:** `.claude/FIX_MERIDIAN.md` (each P step is marked there as it was verified)
- **Inputs:** [MERIDIAN_READINESS_AUDIT.md](MERIDIAN_READINESS_AUDIT.md) (eligibility and ambition audit), [MERIDIAN_AUDIT_REPORT.md](MERIDIAN_AUDIT_REPORT.md) (compliance audit)
- **Date:** 2026-12-17

Results below are from commands actually run. Anything not verified says so.

## 1. Original issues and what was done

| #   | Priority | Original issue                                                                                                                                                    | Result                                                                                                                          |
| --- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 1   | P0       | `npm ci` failed without access to `binaries.prisma.sh`: Prisma 7 downloads its native schema engine from there, not npm, before `generate`/`migrate` (reproduced) | **Fixed and verified.** See §2.                                                                                                 |
| 2   | P0       | The previous audit's fixes were uncommitted                                                                                                                       | **Fixed:** `e37b864`                                                                                                            |
| 3   | P1       | `PLAN.md` didn't frame the project for Meridian, and the LLM idea wasn't marked out of scope there                                                                | **Fixed:** `d3c0497`                                                                                                            |
| 4   | P1       | No verified submission archive                                                                                                                                    | **Done:** §6. One file needs your decision.                                                                                     |
| 5   | Then     | Engineering milestones 1–5                                                                                                                                        | Reconciliation of stranded leads **implemented** (`6dc5195`); the others assessed, with changes that need approval listed in §8 |

During the work, two problems in my own verification tooling and one pre-existing flaky test were found and fixed (`89ed6e5`, §5).

## 2. P0: installation without Prisma's download server

**Investigation (verified):**

- Prisma 7.10.1 (`prisma`, `@prisma/client`, `@prisma/adapter-pg`), with the `prisma-client` generator.
- At run time the app uses the pure-JS `pg` adapter and needs no engine (`src/db.ts`).
- The CLI calls `ensureNeededBinariesExist` (download the schema engine) before `version`, `init`, `migrate`, `db`, `generate`, `validate`, `format` and `telemetry`. Pointing `PRISMA_SCHEMA_ENGINE_BINARY` at a missing file is rejected.
- `@prisma/schema-engine-wasm` exists on npm, but 7.10.1 only lists it as a version string; it can't run migrations. So no supported engine-free `migrate` exists in this version.
- The desktop's Prisma binaries are **unknown**, so they weren't assumed.

**Solution.** Prisma stays the ORM, and the architecture is unchanged:

- **Committed Prisma Client.** `src/generated/prisma` (17 TS files, 720 KB, plus `stamp.json`) contains no paths, platforms or binaries, and two generations were byte-identical.
- **`scripts/prisma-generate.mjs`** (`postinstall`, `db:generate`) runs `prisma generate` when possible. Otherwise it **verifies** the committed client against the schema SHA-256 and the Prisma version, and **fails** on a stale or unstamped client (both tested). Nothing is skipped silently.
- **CI** fails if the committed client differs from a fresh generation.
- **`src/migrations.ts`** (`npm run db:migrate:apply`) applies `prisma/migrations/*/migration.sql` with `pg`, using Prisma's own `_prisma_migrations` bookkeeping. The checksum is SHA-256 of `migration.sql`, checked equal on all 7 existing rows, and the advisory lock is the same `72707369`. It runs one transaction per migration.
- **Interchangeability, verified with the real CLI:** after the runner, `prisma migrate status` reports "Database schema is up to date!", the `migrate diff` drift check finds "No difference detected", and `prisma migrate deploy` has nothing pending. A re-run applies 0.
- **Script changes:** `db:setup` = runner + `db:seed` (now `tsx`, not the Prisma CLI). The test setup uses the runner. The Dockerfile copies the postinstall script before `npm ci`.
- **Verification procedure:** `scripts/verify-offline-install.sh`.
- **Docs:** `docs/meridian/OFFLINE_INSTALL.md` lists exactly what the environment needs: Node 22.9+, npm packages from a registry, mirror or cache including the linux-x64 optional binaries, and local PostgreSQL and Redis.

**Acceptance criteria:**

| Criterion                                                          | Result                                                                                                         |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Dependencies install from the local environment and package source | ✅ `npm ci --offline` with an empty Prisma cache and an unreachable engine mirror                              |
| Prisma Client generation without Prisma's download server          | ✅ The committed client is verified (generation itself needs the engine; documented, enforced by stamp and CI) |
| Migrations work with local PostgreSQL                              | ✅ 7 applied by the runner; interchangeable with Prisma Migrate                                                |
| The application starts                                             | ✅ Compiled API ready (`database: ok`, `redis: ok`), worker running, both exit 0 on SIGTERM                    |
| No silent Docker or cloud dependency                               | ✅ All of the above inside a network namespace with only loopback                                              |

## 3. P1: scope

`.claude/PLAN.md` now opens with **"Meridian scope: Reliable Event-Driven Processing Under Failures"**:

- it presents LeadFlow as a deterministic, event-driven processing system, and says it is not an AI product;
- it has 8 milestones (ingestion, idempotency, orchestration, retries, DLQ, worker recovery, reconciliation, audit/observability), each with "implemented today (evidence)", "planned" and measurable acceptance criteria.

The LLM pass and "multiple AI providers" are marked **OUT OF SCOPE FOR MERIDIAN** in `PLAN.md`, `docs/next-steps.md`, `MILESTONES.md` and `PROJECT_PROPOSAL.md`. No unmarked LLM mention remains outside the historical audit records. No AI code exists.

## 4. Engineering milestones

| Milestone (brief)              | Status                                                                                                                                                                                                                                                 | Evidence                                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Idempotent event processing | **Already in place, verified**: stable event ids (`LeadEvent.dedupeKey`, unique), concurrent duplicates handled, database-level guarantee. Remaining: the at-least-once provider window.                                                               | `prisma/schema.prisma`, `src/capture/captureLead.ts`; `test/e2e/resilience.test.ts` (10 concurrent duplicates, redelivered jobs)                                                    |
| 2. Reliable worker execution   | **Already in place, verified**: interruptions and recovery of pending jobs, no duplicate side effects after a crash. Remaining: explicit processing states and enforced transitions.                                                                   | `test/e2e/crash-recovery.test.ts` (SIGTERM, SIGKILL)                                                                                                                                |
| 3. Retry and DLQ               | **Partly in place**: bounded retries with policies; failure reasons recorded for sends and CRM; DLQ with controlled reprocessing **for CRM only**                                                                                                      | `src/queue.ts`, `src/crm/syncLead.ts`; `test/e2e/resilience.test.ts`, `test/e2e/dry-run.test.ts`                                                                                    |
| 4. Reconciliation              | **Implemented in this round**: detects captured-but-unscored and qualified-but-uncontacted leads, recovers them under their original job ids, and is itself idempotent                                                                                 | `src/reconcileLeads.ts`; `test/db/reconcile-leads.test.ts` (4), `test/e2e/reconciliation.test.ts` (Redis data deleted mid-pipeline → contacted once; repeats add nothing; 3/3 runs) |
| 5. Observability               | **Mostly in place**: processing status (timeline, queue stats), queue health (`/admin/api/queues`, Bull Board, alerts), retries/failures (metrics, failed-job retry), event history, synthetic data. Missing: worker heartbeat and a metrics endpoint. | `src/admin/`, `src/routes/admin.ts`                                                                                                                                                 |

## 5. Problems found and fixed during the work

| Problem                                                                                                      | Cause                                                                                                                                                                                                               | Fix                                                                                            |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `test/db/crm.test.ts` "resumes after a failure" failed once on native PostgreSQL (a pre-existing flaky test) | Events inserted back to back shared a millisecond (`createdAt` has ms precision), so their order fell back to random ids. The sync itself is correct: it orders by `(createdAt, id)` consistently, with a 10 s lag. | Test events get strictly increasing timestamps; 15/15 consecutive runs pass (`89ed6e5`)        |
| The verification script's readiness check failed once                                                        | It stopped at the first response, while Redis was still connecting                                                                                                                                                  | Waits for `"status":"ok"` (`89ed6e5`)                                                          |
| `/tmp` (tmpfs) filled up during verification                                                                 | Each run kept a ~480 MB work directory                                                                                                                                                                              | Removed after success unless `VERIFY_KEEP=1` (`89ed6e5`); only my own directories were deleted |

## 6. Git commits and archive

| Commit        | Content                                                                            |
| ------------- | ---------------------------------------------------------------------------------- |
| `e37b864`     | fix: address Meridian project audit findings (9 paths, the previous audit's fixes) |
| `c5092f6`     | fix: install and migrate without Prisma's binary download server                   |
| `d3c0497`     | docs: define the Meridian scope as reliable event-driven processing                |
| `89ed6e5`     | fix: deterministic CRM test ordering; robust offline-install verification          |
| `6dc5195`     | feat: reconcile leads stranded by lost queue jobs                                  |
| (this report) | docs: Meridian remediation report                                                  |

No history was rewritten and nothing was pushed. Left untracked and unchanged, apart from the status marks in the brief: your briefs `.claude/AUDIT_FOR_MERIDIAN.md`, `.claude/NEW_AUDIT_FOR_MERIDIAN.md` and `.claude/FIX_MERIDIAN.md`.

**Archive.** `leadflow-meridian.zip`, in the directory that contains the repository,, created with `git archive --format=zip HEAD` at the commit that adds this report, outside the repository.

- **What it contains:** exactly the tracked files at that commit: sources, the committed Prisma client, the lockfile, migrations, config, docs and tests.
- **What it leaves out:** `.env`, `node_modules`, `dist`, keys, logs, databases and the untracked briefs.
- **Checks:** its file list is compared with `git ls-tree` and its contents are secret-scanned after creation. The same tree minus this report (commit `6dc5195`) passed the full offline verification (§7).

**Needs your decision:** `.claude/MERIDIAN_READINESS.md` is tracked, so it's included, and it reproduces Meridian's environment and submission text. If you may not share that text, remove it from git, or rebuild the archive with `git archive --format=zip -o leadflow-meridian.zip HEAD -- . ':!.claude/MERIDIAN_READINESS.md'`.

## 7. Commands executed and actual results

The final verification is `scripts/verify-offline-install.sh`, run on `HEAD` = `6dc5195`. It ran inside a user + network namespace with only loopback ("internet: unreachable"), as uid 1000, on Node 22.24.0, with freshly initialized **native PostgreSQL 18.7 and Redis 8.0.5**, an empty Prisma cache and the npm cache only:

```
PASS  no .env in the copy
PASS  no node_modules in the copy
PASS  dependencies installed
PASS  Prisma engine unavailable: committed client verified against schema and Prisma version
PASS  no Prisma schema engine installed: nothing below depends on it
PASS  Prisma Client present
PASS  typecheck
PASS  build
PASS  unit tests: Tests  315 passed
Migrations at localhost:5545/leadflow: 7 applied, 0 already applied.
PASS  migrations and seed
PASS  doctor: all checks passed
ready: {"status":"ok","checks":{"redis":"ok","database":"ok"}}
PASS  API ready (database and redis ok)
PASS  worker running
PASS  both exited 0 on SIGTERM
PASS  integration: Tests  100 passed
PASS  e2e: Tests  16 passed
```

Also run (main working tree, Node 24, Compose services):

- `prisma validate`, `lint`, `format:check`, `typecheck`, `build`, `doctor`: all pass;
- unit 315, integration 100 and E2E 16 tests: all pass;
- `docker build` of both targets, plus the release step against a database: pass;
- the migration runner against the real Prisma CLI (status, drift, deploy): consistent;
- the stale-client and missing-stamp cases of `prisma-generate.mjs`: exit 1 as designed.

**The brief's final checks:**

| #   | Check                                | Result                                                    | Evidence                                         |
| --- | ------------------------------------ | --------------------------------------------------------- | ------------------------------------------------ |
| 1   | Test suite                           | ✅ 431 passed                                             | §7                                               |
| 2   | Lint, type checking                  | ✅                                                        | §7                                               |
| 3   | Dependency installation              | ✅ offline                                                | §2                                               |
| 4   | Prisma Client generation             | ✅ verified committed client; real generation also tested | §2                                               |
| 5   | Database migrations                  | ✅                                                        | §2                                               |
| 6   | Local PostgreSQL and Redis           | ✅ native processes                                       | §7                                               |
| 7   | API and workers                      | ✅                                                        | §7                                               |
| 8   | Synthetic event processing scenarios | ✅                                                        | `test/e2e/workflow.test.ts`                      |
| 9   | Duplicate handling                   | ✅                                                        | `test/e2e/resilience.test.ts`                    |
| 10  | Retry and DLQ                        | ✅ (DLQ: CRM only)                                        | `test/e2e/dry-run.test.ts`, `resilience.test.ts` |
| 11  | Worker recovery                      | ✅                                                        | `test/e2e/crash-recovery.test.ts`                |
| 12  | No external service at run time      | ✅                                                        | namespace run                                    |

## 8. Remaining blockers and unverified requirements

**Owner confirmations (mandatory under P1; can't be verified from the repository):**

1. LeadFlow is personally owned, with no employer or client rights over it.
2. `.claude/MERIDIAN_READINESS.md` may be shared (or remove it; see §6).
3. Meridian's rules on AI-assisted development (disclosed via `.claude/CLAUDE.md` and commit trailers).

**Not verified:**

- the evaluation desktop's actual npm mirror contents, and its PostgreSQL and Redis versions (tested: PostgreSQL 17 and 18, Redis 7 and 8);
- system-wide `apt-get install` of PostgreSQL and Redis (no root on the audit host);
- the CI workflow changes on GitHub (nothing pushed).

**Milestone work that needs your approval** (schema or architecture changes, per the brief):

- a durable DLQ for all stages (a new table and migration);
- explicit, enforced processing-state transitions;
- exactly-once provider sends (a send-intent record);
- a metrics endpoint and worker heartbeat.

## 9. Final readiness assessment

**NOT READY**, until the three owner confirmations in §8 are made.

Every technical P0 and P1 requirement is resolved and verified: offline installation without Prisma's server, committed remediation, Meridian scope, and a verified archive. The project installs, migrates, starts and passes all 431 tests with no network on Node 22 with native PostgreSQL and Redis.

Once you confirm points 1–3 (and decide about `.claude/MERIDIAN_READINESS.md`), the status becomes **READY WITH DOCUMENTED LIMITATIONS**. The limitations are the partly implemented milestones (DLQ beyond CRM, the state machine, the provider at-least-once window, the metrics endpoint), all documented in `.claude/PLAN.md` with acceptance criteria.
