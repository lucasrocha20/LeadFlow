# LeadFlow — Meridian Readiness Engineering Plan

## Role

Act as a Senior Staff Software Engineer, Software Architect, and Quality Engineer.

Your mission is to audit, improve, test, and prepare the existing LeadFlow repository for submission to the Meridian project approval process.

You must work directly with the existing codebase. This is an engineering improvement task, not a rewrite or a greenfield implementation.

Treat this as a real production-quality software project.

All communication, documentation, code comments, commit messages, technical reports, and generated project documentation must be written in English.

---

# 1. Project Context

LeadFlow is an event-driven lead automation platform built with:

- TypeScript
- Node.js
- Fastify
- Prisma
- PostgreSQL
- Redis
- BullMQ
- React (where applicable)
- WhatsApp Cloud API
- Resend
- HubSpot integrations

Its core capabilities include:

- Lead ingestion through webhooks and forms.
- Configurable lead qualification and scoring.
- Automated messaging and follow-up sequences.
- WhatsApp and email integrations.
- CRM synchronization.
- Queue-based asynchronous processing.
- Idempotency and duplicate event prevention.
- Audit trails and event history.
- Monitoring and operational metrics.
- Consent management and data retention.

The project already exists and must remain recognizable as LeadFlow.

Do not replace its architecture or remove existing functionality without a strong technical justification.

---

# 2. Meridian Environment Constraints

The target development environment has the following characteristics:

- Linux.
- 4 CPU cores.
- 16 GB RAM.
- Node.js 22.
- npm.
- PostgreSQL installed locally.
- Redis installed locally.
- Git.
- Python 3.12.
- Chrome and Playwright.
- No internet access.
- No Docker.
- No GPU.

Important restrictions:

1. Docker and Docker Compose are unavailable.
2. PostgreSQL and Redis must run as local services.
3. External APIs cannot be assumed to be reachable.
4. No real customer accounts may be used.
5. No real personal, financial, health, or confidential data may be used.
6. No real API keys, credentials, passwords, or access tokens may be committed or used.
7. All integration workflows must be testable without external network access.

The existing Docker-based development workflow should remain supported when possible. Docker must become optional rather than being removed.

---

# 3. General Engineering Rules

Follow these rules throughout the entire process:

- Inspect before modifying.
- Preserve existing functionality.
- Prefer small, incremental changes.
- Avoid unnecessary dependencies.
- Avoid unnecessary abstractions.
- Follow existing architectural conventions.
- Do not introduce breaking changes without justification.
- Do not silently skip failing tests.
- Do not weaken tests to make them pass.
- Do not replace real functionality with superficial mocks.
- Keep development and production configurations separate.
- Use deterministic tests and synthetic data.
- Never introduce real external credentials.
- Never assume a feature exists without inspecting the code.
- Never claim a test passed without actually executing it.

If a problem is not reproducible or cannot be verified, document it instead of pretending it was fixed.

Do not invent scripts, commands, files, or architectural components. Inspect the actual repository first.

---

# 4. Execution Strategy

Work through the following phases in order.

Do not execute the entire plan blindly.

At the end of each phase:

1. Summarize what was inspected.
2. Explain what was changed.
3. List files created, modified, or removed.
4. Execute relevant validation commands.
5. Report test results.
6. Identify remaining risks.
7. Wait for my approval before proceeding to the next phase.

You may perform read-only inspections of subsequent phases when useful, but do not implement future phases before approval.

If you discover a critical issue that prevents the current phase from proceeding, explain it and propose a solution.

## Progress

| Phase | Status | Deliverable |
| --- | --- | --- |
| 0 — Baseline audit | ✅ done 2026-12-17 | `docs/meridian/BASELINE_AUDIT.md` |
| 1 — Native PostgreSQL and Redis | ✅ done 2026-12-17 (native services verified in Phase 7; system-wide `sudo apt-get install` not exercised) | `docs/meridian/NATIVE_SETUP.md` |
| 2 — Offline integrations | ✅ done 2026-12-17 | `docs/meridian/DRY_RUN_MODE.md` |
| 3 — Test infrastructure | ✅ done 2026-12-17 | `docs/meridian/TESTING.md` |
| 4 — End-to-end validation | ✅ done 2026-12-17 | `docs/meridian/END_TO_END_VALIDATION.md` |
| 5 — Security audit | ✅ done 2026-12-17 | `docs/meridian/SECURITY_AUDIT.md` |
| 6 — Documentation | ✅ done 2026-12-17 | `ARCHITECTURE.md`, `MILESTONES.md`, `ENVIRONMENT.md`, README |
| 7 — Final compatibility audit | ✅ done 2026-12-17 | `docs/meridian/FINAL_READINESS_REPORT.md` |
| 8 — Project proposal | ✅ done 2026-12-17 | `docs/meridian/PROJECT_PROPOSAL.md` |

---

# PHASE 0 — Repository Discovery and Baseline Audit ✅ (done 2026-12-17)

Before changing anything, inspect the entire repository.

Investigate:

- Directory structure.
- package.json files.
- Workspace configuration.
- TypeScript configuration.
- Environment variables.
- Prisma schema and migrations.
- Database initialization.
- Redis configuration.
- BullMQ queues and workers.
- Docker Compose files.
- Test infrastructure.
- Unit tests.
- Integration tests.
- E2E tests.
- External service adapters.
- API initialization.
- Worker initialization.
- Logging and monitoring.
- Security configuration.
- Existing documentation.
- Existing CI configuration.

Run all relevant existing validation commands.

Determine:

- Whether dependencies install successfully.
- Whether the application builds.
- Whether type checking succeeds.
- Whether linting succeeds.
- Whether unit tests pass.
- Whether integration tests require Docker.
- Whether API and workers can start independently.
- Whether the current application has hidden dependencies on external services.

Create:

docs/meridian/BASELINE_AUDIT.md

Include:

1. Current architecture.
2. Current functionality.
3. Existing scripts and commands.
4. Current test coverage and test limitations.
5. Docker dependencies.
6. External network dependencies.
7. Security considerations.
8. Compatibility risks.
9. Recommended improvements.
10. A prioritized implementation plan.

IMPORTANT:

Do not modify application code during this phase.

Wait for my approval before proceeding.

**Status (verified 2026-12-17):**

- [x] Repository inspected: structure, configs, schema/migrations, queues/workers, adapters, tests, CI, Docker, docs.
- [x] Dependencies install (`npm ci` on a fresh clone).
- [x] Build, typecheck, lint and format check pass.
- [x] Unit tests pass (242 passed, 77 DB tests skipped without `DATABASE_URL`).
- [x] DB/Redis tests pass (85/85, incl. E2E), migrations, seed and drift check pass.
- [x] Integration tests need Postgres + Redis, not Docker itself (determined).
- [x] API and worker start independently (determined, incl. behavior with services down).
- [x] Hidden external dependencies identified (none at runtime in dry-run; tooling only).
- [x] `docs/meridian/BASELINE_AUDIT.md` created with all 10 required sections.
- [x] No application code modified.

---

# PHASE 1 — Native PostgreSQL and Redis Support ✅ (done 2026-12-17)

Goal: Make LeadFlow fully executable in the Meridian environment without Docker.

Inspect the current database and Redis initialization mechanisms.

Implement:

1. Native PostgreSQL connection support.
2. Native Redis connection support.
3. Environment-based service configuration.
4. Clear startup validation.
5. Useful connection error messages.
6. Independent API and worker startup.
7. Database migration instructions.
8. Database seed instructions.

Requirements:

- PostgreSQL must be configurable through DATABASE_URL.
- Redis must be configurable through REDIS_URL.
- Localhost connections must work.
- Existing Docker-based development must remain supported.
- No Docker dependency should remain in the native execution path.

Do not hardcode credentials, ports, or hostnames where configuration already exists.

Inspect connection pooling, graceful shutdown, and resource cleanup.

Create or update:

- docs/meridian/NATIVE_SETUP.md
- .env.example
- Relevant npm scripts.
- Relevant startup and shutdown code.

Do not introduce unnecessary dependencies.

Validation:

- Start PostgreSQL locally.
- Start Redis locally.
- Run migrations.
- Run seeds if appropriate.
- Start the API.
- Start the worker.
- Verify database and Redis connectivity.
- Verify graceful shutdown.

Wait for approval.

**Status (verified 2026-12-17):**

Implementation:

- [x] PostgreSQL configurable through `DATABASE_URL`, Redis through `REDIS_URL`; localhost works; no hardcoded hosts, ports or credentials.
- [x] Clear startup validation and actionable connection errors (`src/startup.ts`): worker exits 1 with a readable message; API warns and keeps serving with `/health/ready` at 503.
- [x] Throttled Redis error logging with recovery messages (API and worker).
- [x] Graceful shutdown with `SHUTDOWN_TIMEOUT_MS` (default 30 s).
- [x] Connection pooling and resource cleanup inspected (pg pool of 10 per process; all clients closed on shutdown).
- [x] Migration and seed instructions (`npm run db:setup`) and setup check (`npm run doctor`).
- [x] Docker-based development still supported (Compose unchanged, now optional).
- [x] No new dependencies.
- [x] `docs/meridian/NATIVE_SETUP.md`, `.env.example`, npm scripts, startup/shutdown code updated.

Validation:

- [~] Start PostgreSQL locally: Postgres 17 reached over `localhost` TCP, but running from the Compose container (no native install or sudo on the audit host). Native `apt-get` install and role creation not yet executed.
- [~] Start Redis locally: same as above (Redis 7 container over `localhost`).
- [x] Run migrations (`npm run db:setup` on the dev DB and on an empty `leadflow_test` DB).
- [x] Run seeds (idempotent; 8 templates, 3 sequences).
- [x] Start the API (`/health` 200, `/health/ready` 200; 503 with services down, back to 200 on recovery).
- [x] Start the worker (starts with services up; exits 1 with a clear message when they're down, unmigrated or unseeded).
- [x] Verify database and Redis connectivity (`npm run doctor`, readiness checks, 5 DB-backed startup tests).
- [x] Verify graceful shutdown (SIGTERM → exit 0 for both; timeout path covered by unit tests).
- [x] Full suite: lint, format, typecheck, build pass; 269 unit tests passed; 90/90 DB tests passed.

Open items carried forward: native package install on the Meridian host (Phase 7); Node 22 run (Phase 7). DB tests using the default BullMQ queues: fixed in Phase 3.

---

# PHASE 2 — Offline Integration Architecture ✅ (done 2026-12-17)

Goal: Ensure every external integration can be tested without internet access or real accounts.

Inspect all integration adapters.

Expected integrations may include:

- WhatsApp Cloud API.
- Resend.
- HubSpot.
- Slack.
- Other existing providers.

Do not assume all of them exist. Inspect first.

Implement or improve a clean provider abstraction with deterministic local implementations.

Requirements:

1. Each external provider must be independently configurable.
2. Local development must not require real credentials.
3. Dry-run mode must not perform network requests.
4. Simulated responses must be deterministic.
5. Simulated failures must be configurable for testing.
6. Operations must remain observable.
7. Existing production integrations must remain available.

Dry-run mode must support:

- Recording outbound messages.
- Recording email attempts.
- Recording CRM synchronization attempts.
- Simulating successful responses.
- Simulating temporary failures.
- Simulating permanent failures.
- Testing retry behavior.

Ensure that dry-run mode cannot accidentally fall back to real API calls.

Inspect every code path to verify that no external HTTP requests occur when dry-run mode is enabled.

Add automated tests for these guarantees.

Update:

- .env.example
- docs/meridian/DRY_RUN_MODE.md
- Provider configuration documentation.

Wait for approval.

**Status (verified 2026-12-17):**

Inspected: WhatsApp (`whatsapp.ts`), Resend (`resend.ts`), HubSpot (`hubspot.ts`), the Slack-compatible alert sender (`webhookSender`), and the dry-run adapters and their factories. No other outbound integration exists (no Twilio, SendGrid, Pipedrive, or SMS provider).

- [x] Each provider independently configurable (`MESSAGING_PROVIDER`, `EMAIL_PROVIDER`, `CRM_PROVIDER`, `ALERT_WEBHOOK_URL`).
- [x] No real credentials needed locally (all dry-run by default).
- [x] Dry-run makes no network requests: the factories and a full pipeline run with a trapped `fetch` never call it (unit + DB tests).
- [x] Deterministic simulated responses (ids derived from the dedupe key or contact).
- [x] Configurable failures: `DRY_RUN_{EMAIL,WHATSAPP,CRM}_FAILURE` = `temporary[:N]`, `permanent`, CRM `rate_limit[:N]`.
- [x] Observable: every attempt logged, and recorded to `DRY_RUN_RECORD_PATH` (JSONL) with its outcome.
- [x] Recording of outbound messages, email attempts and CRM sync attempts.
- [x] Simulated success, temporary failure, permanent failure and rate limit, raised as the real error classes.
- [x] Retry behavior verified through real BullMQ (email `temporary:1` delivered on attempt 2; WhatsApp `permanent` → `message_failed`) and through the real processes (CRM `temporary:1` synced after one retry).
- [x] No fallback to real APIs: explicit provider match only, plus `OFFLINE_MODE` (config rejects real providers and remote alert URLs; the runtime guard blocks non-loopback `fetch`).
- [x] Production integrations unchanged (their tests pass).
- [x] `.env.example`, `docs/meridian/DRY_RUN_MODE.md`, README and CLAUDE.md updated.
- [x] Lint, format, typecheck and build pass; 296 unit tests passed; 92/92 DB tests passed (dev DB, and again on `leadflow_test` with Redis database 1).

Open items: simulated-failure counters are per process and in memory; the record file isn't covered by erasure or retention (documented); dry-run log lines still contain recipient and body (Phase 5).


---

# PHASE 3 — Database and Test Infrastructure ✅ (done 2026-12-17)

Goal: Make automated tests work without Docker.

Inspect the current testing architecture.

Identify:

- Unit tests.
- Integration tests.
- Database tests.
- Redis tests.
- Queue tests.
- API tests.
- E2E tests.

Implement a test strategy compatible with local PostgreSQL and Redis.

Requirements:

1. Tests must use synthetic data.
2. Tests must be deterministic.
3. Tests must not depend on external services.
4. Tests must not use production databases.
5. Tests must clean up resources safely.
6. Tests must not require Docker.
7. Test failures must be visible and actionable.

Separate test categories where appropriate:

- Unit.
- Integration.
- End-to-end.

Provide clear commands to run each category.

Do not unnecessarily replace existing test frameworks.

Create or update:

- docs/meridian/TESTING.md
- Test configuration.
- Test setup and teardown.
- npm scripts.

Validate:

- Unit tests.
- Database integration tests.
- Redis integration tests.
- Queue processing tests.
- API integration tests.

Wait for approval.

**Status (verified 2026-12-17):**

Inspected: 23 unit files, 8 DB files (incl. the E2E), the BullMQ use in each, `test/helpers.ts`, `vitest.config.ts`, the CI jobs and the seed.

- [x] Categories separated as Vitest projects: unit (`test/*.test.ts`), integration (`test/db/`), end-to-end (`test/e2e/`).
- [x] Commands: `npm test` / `test:unit`, `test:integration`, `test:e2e`, `test:db` (integration + e2e), `test:all`.
- [x] No production or development database: the global setup refuses anything but a `*_test` database and a Redis database other than the app's, then maps them onto `DATABASE_URL`/`REDIS_URL`; `test/db/isolation.test.ts` asserts it on every run.
- [x] Tests don't depend on prior state: the setup migrates and seeds the test database (verified from an empty database with no `.env`).
- [x] No Docker needed: only `TEST_DATABASE_URL`/`TEST_REDIS_URL` pointing at any Postgres/Redis.
- [x] Safe cleanup: every DB test's BullMQ objects use a unique prefix, with their keys deleted afterwards (the default-prefix issue from Phase 1 is fixed); rows are deleted per test.
- [x] Deterministic: three consecutive `test:db` runs gave 94/94 each, with no leftover Redis keys.
- [x] Synthetic data and no external services (unit `DATABASE_URL`/`REDIS_URL` blanked; E2E `fetch` trap).
- [x] Failures visible and actionable: missing or unsafe targets and unreachable services stop the run with a specific message (no silent skips).
- [x] Validated: unit 303 passed; integration 91 (database, Redis, queue processing, API through `inject`); e2e 3; `test:all` 397 passed. Lint, format, typecheck and build pass; the release image's migrate + seed works with the refactored seed.
- [x] `docs/meridian/TESTING.md`, `vitest.config.ts`, `test/setup/`, npm scripts, CI, `.env.example`, README, CLAUDE.md and NATIVE_SETUP updated.

Open items: the CI workflow change was simulated locally, not yet run on GitHub; there's no coverage tooling (deliberately no new dependency).


---

# PHASE 4 — Complete End-to-End Workflow Validation ✅ (done 2026-12-17)

Goal: Prove that LeadFlow works as a complete system.

Using only synthetic data and local services, validate the following workflow:

1. Submit a synthetic lead through an existing ingestion endpoint.
2. Validate the incoming payload.
3. Persist the lead.
4. Calculate its qualification score.
5. Apply qualification rules.
6. Enqueue the appropriate background job.
7. Process the job through BullMQ.
8. Execute the configured dry-run communication provider.
9. Record the operation.
10. Schedule follow-up activities.
11. Simulate an incoming lead response.
12. Verify that pending follow-ups are interrupted.
13. Verify audit history.
14. Verify that all state transitions are consistent.

Also validate:

- Duplicate webhook delivery.
- Idempotency.
- Concurrent job processing.
- Retry behavior.
- Worker interruption.
- Job recovery.
- Invalid payloads.
- Provider failures.
- Database transaction failures where practical.

Do not assume the current implementation supports every scenario.

Fix genuine bugs discovered during testing.

Add regression tests for every meaningful bug fixed.

Create:

docs/meridian/END_TO_END_VALIDATION.md

Include actual test results.

Wait for approval.

**Status (verified 2026-12-17):**

Workflow (`test/e2e/workflow.test.ts`; each step is an assertion):

- [x] 1–2. Synthetic lead submitted through `POST /webhooks/forms/website`; payload validated and normalized.
- [x] 3. Persisted: lead, consent ledger, `captured` event.
- [x] 4–5. Scored `hot` by the JSON rules (`scored` event).
- [x] 6–7. `lead.captured` and `lead.qualified` jobs (ids = event ids) processed by BullMQ.
- [x] 8–9. First contact through the dry-run providers; events' `externalId`s match the provider records.
- [x] 10. Follow-up enrollment active; its `followup.step` job delayed in BullMQ for `nextRunAt`.
- [x] 11–12. Email reply → enrollment stopped and lead engaged; the delayed step, promoted, sends nothing.
- [x] 13. Audit history in the expected order, with unique dedupe keys.
- [x] 14. Consistent final state.

Scenarios (`resilience.test.ts`, `crash-recovery.test.ts`, `dry-run.test.ts`):

- [x] Duplicate webhook delivery: 10 concurrent identical submissions → 1 lead, contacted once.
- [x] Idempotency: redelivered jobs (new ids, same data) change nothing and don't reach the provider.
- [x] Concurrent processing: 2 worker sets × 20 leads, each processed exactly once.
- [x] Retry behavior: temporary failure retried through BullMQ; permanent failure not retried; CRM dead letter → requeue → synced.
- [x] Worker interruption: SIGTERM finishes in-flight jobs and exits 0.
- [x] Job recovery: after SIGKILL, stalled jobs are recovered by another worker in ~60 s and sent exactly once.
- [x] Invalid payloads: 401/404/400/413 with nothing persisted or enqueued; uncontactable submissions kept, never contacted (deliberate).
- [x] Provider failures: messages (temporary/permanent) and CRM (permanent → dead letter → requeue).
- [x] Database/queue failures: capture transaction rolled back; enqueue failure healed by the retry; send-stage failure characterized (at-least-once).
- [x] Fix genuine bugs: none found in the application; nothing to fix (findings needing a decision are listed in the report).
- [x] `docs/meridian/END_TO_END_VALIDATION.md` with actual results. E2E 15/15; `test:db` 106/106 in 2 consecutive runs; unit 304; lint, format, typecheck, build pass; no leftovers in the test databases.

Open items (need a decision): at-least-once delivery when the DB fails after a provider accepted (next-steps §2.2); keeping uncontactable submissions; ~60 s crash recovery with BullMQ's default locks; leads stranded by Redis data loss (next-steps §2.1, not re-tested).


---

# PHASE 5 — Security and Data Safety Audit ✅ (done 2026-12-17)

Goal: Ensure the repository and its workflows are safe for Meridian.

Inspect:

- Environment variable handling.
- Secret management.
- Authentication.
- Authorization.
- Webhook signatures.
- Rate limiting.
- Input validation.
- SQL injection risks.
- Logging of sensitive information.
- Error responses.
- CORS configuration.
- Data retention.
- Consent management.
- Data deletion.
- Test fixtures.
- Seed data.
- Git history where appropriate.

Requirements:

1. No real credentials in the repository.
2. No real customer information.
3. No sensitive production logs.
4. No real account authentication required.
5. No external services required during Meridian sessions.
6. Synthetic fixtures must be used.
7. Logs must not expose sensitive information.
8. Dangerous destructive operations must be appropriately isolated.

Inspect .gitignore and .env.example.

Do not print or expose any discovered secrets in reports.

If a potential secret is found, report its location without reproducing its value.

Do not rewrite Git history automatically.

Create:

docs/meridian/SECURITY_AUDIT.md

Document findings and actual remediation status.

Wait for approval.

**Status (verified 2026-12-17):**

Inspected: env handling, secrets, auth/authz, webhook signatures, rate limiting, input validation, SQL, logging, error responses, CORS, retention, consent, deletion, fixtures, seed, screenshots, `.gitignore`, `.env.example`, git history (10 commits), dependencies, Docker images.

- [x] No real credentials in the repository or its history (pattern scan: 4 hits, all placeholders; `.env` never committed). No values reproduced.
- [x] No real customer information; test addresses moved to reserved `.example` domains or `lead-fixture-NN` local parts (34 lines, 17 files).
- [x] No sensitive logs: tokens and query strings redacted from request logs (F1); dry-run logs without personal data (F2); address fields censored.
- [x] No real account authentication required; no external services required (dry-run + `OFFLINE_MODE`).
- [x] Synthetic fixtures and seed (seed has no personal data).
- [x] Error responses: 5xx no longer leak internal messages (F3); 4xx shape unchanged.
- [x] Headers: baseline hardening on every response (F4); CORS deliberately absent (server-to-server API).
- [x] Dependencies: advisories 26 → 5 within current majors; the 5 remaining are assessed and documented (CLI-only, or not reachable).
- [x] Destructive operations gated (admin token + confirm, opt-in retention, guarded test databases).
- [x] Git history not rewritten.
- [x] Regression tests: `test/log-safety.test.ts` (11), updated adapter tests; 315 unit + 106 integration/E2E passed; lint, format, typecheck, build pass; both Docker images build, and the runtime image smoke test passed.
- [x] `docs/meridian/SECURITY_AUDIT.md` with findings and remediation status; earlier reports corrected where Phase 5 proved them wrong.

Open items (decisions): read-only Bull Board; per-user admin auth (next-steps §4.2); provider error text in logs; revisit the Prisma CLI and Bull Board/glob advisories on upstream releases.


---

# PHASE 6 — Documentation and Developer Experience ✅ (done 2026-12-17)

Goal: Make LeadFlow easy to understand, install, run, test, and extend.

Improve the README without unnecessarily rewriting existing documentation.

The README should clearly explain:

1. What LeadFlow is.
2. The problem it solves.
3. Its main capabilities.
4. Architecture overview.
5. Technology stack.
6. Repository structure.
7. Local prerequisites.
8. Native installation without Docker.
9. Optional Docker installation.
10. Environment configuration.
11. Database setup.
12. Running the API.
13. Running workers.
14. Running tests.
15. Dry-run integrations.
16. Troubleshooting.

Add architecture documentation where useful.

Create:

- docs/meridian/ARCHITECTURE.md
- docs/meridian/MILESTONES.md
- docs/meridian/ENVIRONMENT.md

Keep all documentation in English.

Avoid unsupported claims about scalability, throughput, performance, or production readiness.

Wait for approval.

**Status (verified 2026-12-17):**

README (targeted edits, not a rewrite) now covers all 16 points:

- [x] 1–3. What LeadFlow is, the problem it solves ("Why"), capabilities (incl. offline development).
- [x] 4–6. Architecture overview (links ARCHITECTURE.md), stack, repository structure.
- [x] 7–9. Prerequisites; native installation (no Docker) and optional Docker as two paths.
- [x] 10–13. Environment configuration (ENVIRONMENT.md), database setup (`db:setup`, `doctor`), running the API and the worker (dev and compiled, signals).
- [x] 14–16. Tests by category, dry-run integrations, troubleshooting table.
- [x] Unsupported claims removed or corrected: "to CRM in under a second", "never send a message twice", "nothing is sent twice" (CRM), test badge; unmeasured "fine for thousands of leads" softened in next-steps.md. No performance or scalability claims remain without data.

New and updated documents:

- [x] `docs/meridian/ARCHITECTURE.md`: processes, pipeline table (trigger, handler, events and dedupe keys), data model, reliability model with known gaps, integrations, observability, test architecture, repository map.
- [x] `docs/meridian/ENVIRONMENT.md`: requirements (only tested versions), profiles, every setting (generated from the config schema and cross-checked with `.env.example`), tooling-only and reserved variables, config files.
- [x] `docs/meridian/MILESTONES.md`: completed product and readiness milestones with evidence; planned milestones with verifiable "done when"; LLM qualification marked out of scope.
- [x] `.env.example` reserved provider variables labeled; CLAUDE.md points at the docs; NATIVE_SETUP version claims limited to what was tested.

Validation:

- [x] All relative links and anchors in the README and docs resolve.
- [x] README followed from a clean copy: `npm ci` → `.env` from `.env.example` → new databases → `db:setup` → `doctor` (all ok) → `npm run dev` and `dev:worker` → walkthrough (hot 100, duplicate, reply → engaged, admin API, Bull Board, records, no address in logs) → Ctrl+C exits in ~1 s → unit 315, integration 91, e2e 15 passed. Walkthrough databases removed afterwards.
- [x] Main tree: lint, format, typecheck, build and doctor pass; 315 unit + 106 integration/E2E passed.

Finding: a signal sent only to `npm run` isn't forwarded to the app (npm behavior); documented (run `node` directly under a process manager, as the Docker image does).


---

# PHASE 7 — Final Meridian Compatibility Audit ✅ (done 2026-12-17)

Goal: Verify that the complete repository is ready for the Meridian environment.

Perform a clean validation using the target environment assumptions.

Checklist:

[x] Node.js 22 compatibility. (full run on Node 22.24.0)
[x] npm dependency installation. (`npm ci` online; `npm ci --offline` from primed caches)
[x] No Docker requirement. (final run with native services, Docker unreachable)
[x] Native PostgreSQL connectivity. (PostgreSQL 18.7 as a local process)
[x] Native Redis connectivity. (Redis 8.0.5 as a local process)
[x] Database migrations. (`db:setup` twice, drift check clean)
[x] Synthetic seed data. (8 templates, 3 sequences, no personal data)
[x] API startup. (`/health`, `/health/ready` ok)
[x] Worker startup. (separate process, startup checks pass)
[x] Dry-run integrations. (records written; E2E with failures and latency)
[x] No external network requirement. (everything ran with only loopback)
[x] Unit tests. (315 passed)
[x] Integration tests. (91 passed)
[x] End-to-end tests. (15 passed)
[x] Lint. (passed)
[x] Type checking. (passed)
[x] Production build. (passed)
[x] Graceful shutdown. (SIGTERM → exit 0 for both processes)
[x] No real credentials. (history and working-tree scans)
[x] No confidential data. (synthetic data, reserved domains)
[x] Documentation complete. (9 reference docs + final report; links resolve)

Run every relevant command and report the actual results.

Do not mark an item as passed unless it was verified.

Create:

docs/meridian/FINAL_READINESS_REPORT.md

The report must include:

1. Project overview.
2. Architecture summary.
3. Changes implemented.
4. Validation commands executed.
5. Actual test results.
6. Known limitations.
7. Remaining risks.
8. Environment compatibility.
9. Final readiness assessment.

**Status (verified 2026-12-17):** every checklist item above verified in a clean copy, on Node 22.24.0, inside a network namespace with only loopback (no internet, no DNS, Docker ports unreachable), against natively running PostgreSQL 18.7 and Redis 8.0.5 (official Ubuntu packages, extracted without root). 421/421 tests passed there, and again on Node 24 with the Compose services. Fixed in this phase: test `waitFor` deadlines used the wall clock (an early "timeout" after 51 s of a 120 s wait on this Hyper-V guest); they now use a monotonic clock. Not exercised: system-wide `sudo apt-get install` / `sudo -u postgres` (no root on the audit host). Offline install needs the npm and Prisma caches primed. Report: `docs/meridian/FINAL_READINESS_REPORT.md`.


---

# PHASE 8 — Meridian Project Submission ✅ (done 2026-12-17)

After all previous phases have been completed and validated, prepare a project proposal in English.

Create:

docs/meridian/PROJECT_PROPOSAL.md

Include:

## Project Name

LeadFlow — Event-Driven Lead Automation Platform

## Project Description

Explain the actual existing functionality.

## Why This Project Matters

Explain the real problem the platform solves and why it is meaningful.

## Technical Complexity

Explain the engineering challenges:

- Event-driven architecture.
- Asynchronous processing.
- Distributed job execution.
- Idempotency.
- Reliability.
- Integration architecture.
- Workflow orchestration.
- Data consistency.
- Auditability.
- Testing and observability.

Only include capabilities that actually exist or clearly label planned capabilities.

## What I Want to Build Next

Describe meaningful future improvements.

## Success Criteria

Define measurable and technically verifiable outcomes.

## Initial Milestones

Propose milestones that each represent at least three hours of meaningful engineering work.

Each milestone must have:

- A clear objective.
- Technical scope.
- Expected implementation.
- Validation strategy.
- Definition of done.

The overall project does not need to be completed in the initial milestones.

The proposal must emphasize that LeadFlow is an existing, functional, personally owned project that will be progressively improved.

Do not claim Meridian approval.

**Status (verified 2026-12-17):**

- [x] `docs/meridian/PROJECT_PROPOSAL.md` with every required section: name, description, why it matters, technical complexity, what's next, success criteria, initial milestones.
- [x] Description limited to existing, tested functionality, with figures taken from the repository (≈6,500 lines of application code, 421 tests, 9 models, 15 event types, 6 queues).
- [x] Technical complexity covers all ten required areas; anything not built is marked **(planned)** with its milestone (exactly-once sends, throughput measurement, metrics endpoint).
- [x] Seven success criteria, each checkable by a command or a committed report.
- [x] Five initial milestones, each estimated at ≥ 5 hours, with objective, technical scope, expected implementation, validation strategy and definition of done.
- [x] Emphasizes an existing, functional, personally owned project, improved progressively; AI/LLM features explicitly out of scope; no approval claimed.
- [x] Linked from the README docs index and MILESTONES.md; links resolve; format check passes.

---

# 5. Important Project Restrictions

The following restrictions are mandatory:

- Do not use employer or client code.
- Do not use confidential information.
- Do not use real customer accounts.
- Do not use production credentials.
- Do not use real personal data.
- Do not introduce AI model training, inference infrastructure, or model evaluation functionality.
- Do not introduce security research or offensive cyber features.
- Do not introduce prohibited scientific or hazardous functionality.

The project must remain within the permitted software engineering scope.

---

# 6. Final Instructions

Your priority is correctness, maintainability, reliability, and compatibility.

Do not optimize for the number of changed files or lines of code.

Do not rewrite working components just to make the code look different.

Preserve the identity and existing business purpose of LeadFlow.

When you encounter an architectural issue, explain the trade-offs before making a significant change.

When you encounter an existing bug, reproduce it, fix it, and add a regression test.

When a requirement cannot be verified because of environmental limitations, explicitly document it.

Start with PHASE 0 only.

Do not modify application code until the baseline audit has been completed and presented.

After presenting PHASE 0, wait for my explicit approval before implementing PHASE 1.

Your first response must contain:

1. Repository structure summary.
2. Existing architecture summary.
3. Existing functionality summary.
4. Current build and test status.
5. Meridian compatibility risks.
6. Prioritized recommendations.
7. Proposed execution sequence.

Remember: the goal is not to manufacture a project for approval. The goal is to make an existing, meaningful software product technically reliable, demonstrably functional, and ready for serious engineering work.