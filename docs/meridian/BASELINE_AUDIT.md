# LeadFlow — Baseline Audit (Meridian Readiness, Phase 0)

- **Date:** 2026-12-17
- **Commit audited:** `d3e8238` (branch `main`)
- **Scope:** read-only inspection of the repository plus execution of the existing validation commands. No application code, configuration, test or script was modified in this phase.

---

## 0. How this audit was performed

| Step                                | Where                                                  | Notes                                                                                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source inspection                   | working tree                                           | Every top-level file, `src/`, `test/`, `prisma/`, `config/`, `scripts/`, `docs/`, CI and Docker files.                                                                                       |
| Clean install and static checks     | a fresh `git clone` of the repo in a scratch directory | Avoids the local `node_modules`, which turned out to be stale (see §8.1). No `.env` present, `DATABASE_URL`/`REDIS_URL` unset.                                                               |
| DB/Redis checks, API/worker startup | the same clone, with the local `.env` loaded           | Postgres 17 and Redis 7 from the repo's `docker-compose.yml` (ports 5433/6380 on this machine). Docker was used **only** because no native Postgres/Redis is installed on the audit machine. |
| Failure-mode probes                 | the same clone, containers stopped                     | API and worker started with Postgres and Redis unreachable; missing-env startup.                                                                                                             |

Host used for the audit: Linux (WSL2), **Node 24.20.0**, npm 11.19.0, Docker available, no native `psql`/`pg_ctl`/`redis-server`/`redis-cli`, Python 3 present, no Chrome/Chromium. This differs from the Meridian target (Node 22, native services, no Docker); the differences are called out where they matter.

**Side effects of the audit on the local machine (not the repository):**

- The local development database (Docker volume) was **two migrations behind** (`20260923232918_admin_pause`, `20260923235306_privacy`). `prisma migrate deploy` applied them as part of the documented validation sequence.
- The compose containers were started for the DB suite and stopped afterwards (they were not running before).
- The only file written in the repository is this report.

---

## 1. Current architecture

### 1.1 Shape

A single TypeScript (ESM, `NodeNext`) package, **not** a monorepo/workspace. Two processes are built from the same code:

```
                        ┌──────────────────────────── API process (src/server.ts) ───────────────────────────┐
 form / reply / CRM ───▶│ Fastify 5 (src/app.ts: buildApp)                                                   │
 webhooks, admin HTTP   │  /webhooks/forms/:provider  /webhooks/replies/*  /webhooks/crm/hubspot             │
                        │  /unsubscribe/*  /admin/api/*  /admin/queues (Bull Board)  /health, /health/ready   │
                        └────────┬──────────────────────────────────────┬─────────────────────────────────────┘
                                 │ Prisma 7 (pg driver adapter)          │ BullMQ producers (ioredis)
                                 ▼                                       ▼
                           PostgreSQL ◀───────────────────────────── Redis (queues, rate-limit counters, alert state)
                                 ▲                                       │
                                 │                                       ▼ BullMQ workers
                        ┌────────┴───────────── Worker process (src/worker.ts → src/pipeline.ts) ─────────────┐
                        │ lead.captured → qualify │ lead.qualified → plan first contact │ message.send → send   │
                        │ followup.step → run step │ crm.sync → push to CRM (dead letter: crm.sync.dead)        │
                        │ periodic: follow-up reconcile (10 min), CRM sweep (30 s), alerts (1 min),           │
                        │           retention (1 h)                                                           │
                        └──────────┬──────────────────────────────────────────────────────────────────────────┘
                                   ▼ provider adapters (dry-run by default)
                         WhatsApp Cloud API · Resend · HubSpot · alert webhook (Slack-compatible)
```

### 1.2 Key design properties (verified in code)

- **Thin entry points, injectable wiring.** `src/server.ts` / `src/worker.ts` only load config, open connections and handle signals. `createApi()` (`src/api.ts`) and `startPipeline()` (`src/pipeline.ts`) do the wiring and accept a BullMQ `prefix`, which the E2E test uses to isolate its queues. `buildApp(deps)` (`src/app.ts`) takes every dependency as an argument, so unit tests use fakes and `app.inject()`.
- **Event-sourced audit trail.** `LeadEvent` is append-only; every stage writes an event with a unique `dedupeKey` and enqueues the next job with the event id as the BullMQ job id. Retries and duplicate webhooks are therefore idempotent.
- **Queue abstraction.** Application code depends on the `JobQueue` and `QueueMonitor` interfaces (`src/queue.ts`), not on BullMQ directly.
- **Provider adapters behind interfaces.** `FormAdapter`, `ReplyAdapter`, `MessageAdapter`, `CrmAdapter`. Real adapters take `fetch` as a parameter so tests can assert on requests.
- **Configuration as data.** Scoring rules (`config/scoring.json`), contact strategy and quiet hours (`config/contact.json`), CRM stage mapping (`config/crm.json`), templates and sequences (database, created by `prisma/seed.ts`).
- **Pull-based CRM sync** with a per-lead cursor (`crmSyncedThrough`), lag (`SYNC_LAG_MS`), rate-limit handling and a dead-letter queue.

### 1.3 Data model (`prisma/schema.prisma`, 7 migrations)

`Lead`, `LeadEvent`, `Sequence`, `SequenceStep`, `Template`, `Enrollment`, `ConsentRecord`, `Suppression`, `Erasure`; enums `LeadTier`, `LeadStatus`, `Channel`, `LeadEventType`, `ConsentPurpose`, `EnrollmentStatus`. The schema and the migrations are in sync (drift check passed, §4).

---

## 2. Current functionality

All items below were confirmed in source; "verified by tests" means an existing test exercises it and passed during this audit.

| Area           | What exists                                                                                                                                                                                                                                      | Verified by tests                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Capture        | `POST /webhooks/forms/:provider` with `website` (shared-secret header) and `typeform` (HMAC signature) adapters; raw-body signature checks; normalization (email, phone via libphonenumber); dedupe/merge; consent capture.                      | Unit + DB + E2E                                                                |
| Qualification  | Pure JSON rule engine (`scoreLead`): score, tier (hot/warm/cold/disqualified), disqualifiers. Every default rule must have a matching and non-matching test (enforced).                                                                          | Unit + DB                                                                      |
| First contact  | Channel plan per tier, quiet hours with per-lead timezone, template rendering, rep alert for hot leads, eligibility re-check at send time.                                                                                                       | Unit + DB + E2E                                                                |
| Follow-up      | Sequences stored as data, enrollments with persisted `nextRunAt`, step jobs, completion → `unresponsive`, periodic reconcile from the DB, pause/resume.                                                                                          | DB + E2E                                                                       |
| Inbound        | WhatsApp (X-Hub-Signature-256) and email-relay (shared secret) replies; opt-out keywords; engagement stops sequences and alerts the rep; signed unsubscribe links (GET confirm / POST act).                                                      | Unit + DB + E2E                                                                |
| CRM            | HubSpot adapter (contacts, stage, owner, activities, delete), HubSpot → LeadFlow webhook (v3 signature), dead-letter queue and `npm run crm:requeue`.                                                                                            | Unit (HubSpot requests mocked via injected `fetch`) + DB + E2E (recording CRM) |
| Operations     | Admin API under `/admin/api` (leads with keyset pagination, timeline, pause/resume, queue stats, retry failed, CRM requeue, metrics, alerts, privacy export/erase), Bull Board at `/admin/queues`, bearer/Basic auth with a single shared token. | Unit (fake service) + DB                                                       |
| Alerts         | Queue backlog/wait, send failures, parked CRM syncs; Redis-backed cooldown; log + optional Slack-compatible webhook.                                                                                                                             | Unit                                                                           |
| Privacy        | Consent ledger, hashed suppression list, erasure (request/retention) with CRM-first ordering, retention job (`DATA_RETENTION_DAYS`).                                                                                                             | DB + E2E                                                                       |
| HTTP hardening | Per-IP rate limit in Redis (fails open), `TRUST_PROXY` handling, `/health` and `/health/ready`.                                                                                                                                                  | Unit                                                                           |

**Not present (despite being mentioned in the readiness brief or `.env.example`):**

- **No React or any frontend.** The only UI is Bull Board (served by `@bull-board/fastify`) and the minimal HTML unsubscribe page.
- **No Slack integration** beyond a generic `{text}` POST to `ALERT_WEBHOOK_URL`.
- **Twilio, SendGrid and Pipedrive** variables exist in `.env.example` but are marked "not implemented yet" and are not read by `src/config.ts`.
- **SMS channel** exists in the schema/enum but has no adapter.
- **LLM-assisted qualification** is listed as future work in `docs/next-steps.md` §3.4 and `.claude/PLAN.md` (Phase 2 "LLM pass not done"); it is not implemented.

---

## 3. Existing scripts and commands

From `package.json` (all verified to exist; execution status in §4):

| Command                                                                      | What it does                                                                              |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `npm run dev` / `npm run dev:worker`                                         | `tsx watch` with `--env-file-if-exists=.env`                                              |
| `npm run build`                                                              | `tsc -p tsconfig.build.json` → `dist/`                                                    |
| `npm start` / `npm run start:worker`                                         | `node dist/server.js` / `node dist/worker.js` (no env-file loading; env must be exported) |
| `npm run typecheck`                                                          | `tsc --noEmit` over `src`, `test`, `scripts`, seed and configs                            |
| `npm run lint` / `format` / `format:check`                                   | ESLint 10 (typescript-eslint) / Prettier 3                                                |
| `npm test` / `test:watch`                                                    | Vitest; `test/db/**` is skipped when `DATABASE_URL` is unset                              |
| `npm run test:db`                                                            | Vitest on `test/db` serially, loading `.env` if present                                   |
| `npm run db:generate` / `db:migrate` / `db:deploy` / `db:seed` / `db:studio` | Prisma (client generated into `src/generated/prisma`, gitignored, also on `postinstall`)  |
| `npm run crm:requeue [-- <leadId>…]`                                         | Clears CRM dead letters so the sweep re-syncs                                             |

Infrastructure: `docker compose up -d --wait` (Postgres 17 + Redis 7 bound to 127.0.0.1), `docker build --target runtime|release`.
CI (`.github/workflows/ci.yml`, Node 22): `check` (validate, lint, format, typecheck, unit tests, build), `db` (Postgres/Redis **service containers**, migrate deploy, seed, drift check, `test:db`), `docker` (both image targets).

---

## 4. Current build and test status (actual results)

### 4.1 Commands executed

| #   | Command                                                                                         | Environment                      | Result                                                                                                                                                                                                        |
| --- | ----------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `npm ci`                                                                                        | fresh clone, network available   | **Pass** (≈1 min 42 s). Warnings: 26 audit advisories (see §7.4); `msgpackr-extract` install script not in `allowScripts` (intended, see CLAUDE.md).                                                          |
| 2   | `npx prisma validate`                                                                           | no DB                            | **Pass**. Prisma CLI printed an "update available → 8.0.0-rc" banner, i.e. it performed an outbound update check (§6).                                                                                        |
| 3   | `npm run lint`                                                                                  | —                                | **Pass** (0 problems)                                                                                                                                                                                         |
| 4   | `npm run format:check`                                                                          | —                                | **Pass**                                                                                                                                                                                                      |
| 5   | `npm run typecheck`                                                                             | —                                | **Pass**                                                                                                                                                                                                      |
| 6   | `npm test`                                                                                      | `DATABASE_URL`/`REDIS_URL` unset | **Pass**: 23 files passed, 8 skipped; **242 tests passed, 77 skipped** (4.3 s)                                                                                                                                |
| 7   | `npm run build`                                                                                 | —                                | **Pass**                                                                                                                                                                                                      |
| 8   | `npx prisma migrate deploy`                                                                     | Docker Postgres                  | **Pass** (applied 2 pending migrations to the local dev DB)                                                                                                                                                   |
| 9   | `npm run db:seed`                                                                               | Docker Postgres                  | **Pass** (8 templates, 3 sequences already present; idempotent)                                                                                                                                               |
| 10  | `npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` | Docker Postgres                  | **Pass** ("No difference detected")                                                                                                                                                                           |
| 11  | `npm run test:db`                                                                               | Docker Postgres + Redis          | **Pass**: 8 files, **85 tests passed** (14.2 s), including `test/db/e2e.test.ts`                                                                                                                              |
| 12  | `node dist/server.js` (`NODE_ENV=production`)                                                   | services up                      | **Starts**. `/health` → 200 `{"status":"ok"}`; `/health/ready` → 200, `database: ok, redis: ok`. SIGTERM → clean exit 0.                                                                                      |
| 13  | `node dist/worker.js`                                                                           | services up                      | **Starts** (5 queues, all providers `dry-run`). SIGTERM → clean exit 0.                                                                                                                                       |
| 14  | `node dist/server.js`                                                                           | Postgres and Redis **stopped**   | **Starts and listens.** `/health` → 200, `/health/ready` → **503** with both checks `error`. Logged **42 `redis connection error` warnings in ~6 s** (one per queue per reconnect attempt). SIGTERM → exit 0. |
| 15  | `node dist/worker.js`                                                                           | Postgres and Redis **stopped**   | **Exits 1** with a raw `PrismaClientKnownRequestError` stack trace ("Can't reach database server at 127.0.0.1:5433") from the startup template check.                                                         |
| 16  | `node dist/server.js` with an empty environment                                                 | —                                | **Exits** with a readable Zod error naming `DATABASE_URL` and `REDIS_URL`.                                                                                                                                    |

### 4.2 Answers to the Phase 0 questions

| Question                                  | Answer                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Do dependencies install successfully?     | **Yes**, with network access (`npm ci` from the lockfile). Offline install requires a pre-populated npm cache or a vendored `node_modules`; not verified.                                                                                                                                                   |
| Does the application build?               | **Yes.**                                                                                                                                                                                                                                                                                                    |
| Does type checking succeed?               | **Yes.**                                                                                                                                                                                                                                                                                                    |
| Does linting succeed?                     | **Yes** (format check as well).                                                                                                                                                                                                                                                                             |
| Do unit tests pass?                       | **Yes**, 242/242 executed (77 DB-backed tests skipped by design without `DATABASE_URL`).                                                                                                                                                                                                                    |
| Do integration tests require Docker?      | **Not technically.** They need a reachable Postgres and Redis via `DATABASE_URL`/`REDIS_URL`; Docker is only the _documented_ way to get them (README, CLAUDE.md, CI service containers). There is no documented native path, and no separate test database (see §4.3).                                     |
| Can API and worker start independently?   | **Yes.** Each is its own process with its own connections. The worker additionally requires the database to be migrated **and seeded** (it refuses to start without the templates/sequences referenced in `config/contact.json`). The API starts even when Postgres/Redis are down (readiness reports 503). |
| Hidden dependencies on external services? | **None at runtime in the default (`dry-run`) configuration.** Outbound HTTP only happens when a real provider is selected or `ALERT_WEBHOOK_URL` is set. Tooling-level network access exists (npm install, Prisma CLI update check). Details in §6.                                                         |

### 4.3 Test coverage and limitations

- **Inventory:** 23 unit test files (`test/*.test.ts`) and 8 DB/Redis files (`test/db/*.test.ts`), 327 tests in total; fixtures in `test/fixtures/`; helpers `testAppDeps()` and `fakeQueue()` in `test/helpers.ts`.
- **Categories present:** pure unit (engine, rules, quiet hours, templates, config), HTTP-level (`app.inject()` with fakes: webhooks, replies, admin, hardening), adapter request-shape tests (WhatsApp, Resend, HubSpot, alert webhook via injected `fetch`), DB integration (capture, qualify, contact, follow-up, CRM, admin, privacy), and one full E2E (`test/db/e2e.test.ts`: real `createApi` + `startPipeline`, own BullMQ prefix, shipped config and seed, dry-run messaging, recording CRM).
- **No coverage tooling** is configured (no `@vitest/coverage-*`, no thresholds). Coverage percentages are therefore unknown, not estimated here.
- **DB tests run against whatever `DATABASE_URL` points to** — locally, the development database. They clean up the rows they create, but there is no dedicated test database, no guard against pointing them at a non-test database, and the E2E test depends on the dev seed being present.
- **Skipped-by-absence:** without `DATABASE_URL`, 77 tests are silently skipped and `npm test` still reports success. This is intentional for the `check` CI job, but a Meridian session could mistake it for full coverage.
- **Not covered by automated tests today:** startup/shutdown of the real `server.ts`/`worker.ts` entry points, behavior when Redis/Postgres go away mid-run, worker crash and job recovery (stalled jobs), concurrent duplicate webhooks across processes, provider failure injection in the E2E (dry-run adapters always succeed), real provider APIs (only request-shape tests).
- **Playwright/Chrome/Python** are not used anywhere in the repo.

---

## 5. Docker dependencies

| Place                                                            | Dependency                                                                                                                  | Impact without Docker                                                                                                                                                                                                                      |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `docker-compose.yml`                                             | Postgres 17 + Redis 7 for local development                                                                                 | None for the code: services are reached only via `DATABASE_URL`/`REDIS_URL`; no hostnames or ports are hardcoded in `src/`, `scripts/` or `prisma.config.ts`. Native services just need equivalent setup (user/db `leadflow`, or any URL). |
| `.env.example`                                                   | `POSTGRES_PORT`/`REDIS_PORT` only consumed by compose; URLs default to the `leadflow` user and password on `localhost:5432` | Works natively if a matching role/database exists; nothing documents creating them.                                                                                                                                                        |
| README "Getting started", CLAUDE.md commands, `test:db` comments | Docker is stated as a prerequisite ("You need Node 20+ and Docker")                                                         | Documentation gap only.                                                                                                                                                                                                                    |
| `.github/workflows/ci.yml`                                       | `db` job uses service containers; `docker` job builds images                                                                | CI only; unaffected by the Meridian environment.                                                                                                                                                                                           |
| `Dockerfile` (`runtime`, `release` targets), `docs/deploy.md`    | Deployment artifact                                                                                                         | Not needed for development or tests; keep as the optional/production path.                                                                                                                                                                 |

**Conclusion:** Docker is a convenience, not a code-level dependency. Phase 1 is mostly documentation, setup scripts and startup ergonomics, not architecture.

---

## 6. External network dependencies

### 6.1 Runtime (application code)

| Destination                               | Code                                    | When it is contacted                                                            | Default   |
| ----------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------- | --------- |
| `graph.facebook.com` (WhatsApp Cloud API) | `src/contact/adapters/whatsapp.ts`      | Only when `MESSAGING_PROVIDER=whatsapp`                                         | `dry-run` |
| `api.resend.com`                          | `src/contact/adapters/resend.ts`        | Only when `EMAIL_PROVIDER=resend`                                               | `dry-run` |
| `api.hubapi.com`                          | `src/crm/adapters/hubspot.ts`           | Only when `CRM_PROVIDER=hubspot` (worker sync **and** admin erasure in the API) | `dry-run` |
| `ALERT_WEBHOOK_URL` (any URL)             | `src/admin/alerts.ts` (`webhookSender`) | Only when the variable is set                                                   | unset     |

Provider selection is a closed Zod enum (`dry-run` \| `whatsapp`, etc.), and `config.ts` requires the matching credentials for real providers. In `createMessageAdapters`/`createCrmAdapter`, the non-`dry-run` branch is only taken on an explicit match, so dry-run **cannot fall back** to a real adapter through these factories. No other outbound HTTP calls exist in `src/` (searched for `fetch(` and `https://`).

**Gaps relevant to Phase 2:**

- Dry-run adapters **only log** (pino). Nothing durable is recorded (no table, no in-memory store exposed to tests or the admin API), and with `NODE_ENV=test` logging is disabled entirely.
- Dry-run adapters **always succeed**. There is no way to simulate temporary or permanent failures, rate limiting, or latency outside unit tests that construct their own fakes.
- There is no automated test asserting that **no network request** happens in dry-run mode (e.g. a global `fetch` trap).
- The E2E test uses its own recording CRM, not the shipped dry-run CRM adapter.

### 6.2 Tooling

- `npm ci` needs the registry (or a warm cache).
- The Prisma CLI performs an **update check** on each invocation (banner observed in this audit). Offline it should degrade gracefully, but it can be disabled with `CHECKPOINT_DISABLE=1`; not documented in the repo.
- `README.md` badges and `docs/` links reference external URLs (documentation only).
- Bull Board's UI assets are served from the installed package; offline rendering was **not verified** in this phase.

---

## 7. Security considerations

(A full audit is Phase 5; these are baseline observations. No secret values are reproduced.)

### 7.1 Strengths observed

- `.env` and `.env.*` are gitignored (except `.env.example`); `git log --all -- .env` shows the file **was never committed**. `.dockerignore` excludes `.env` as well.
- `.env.example` contains only empty placeholders and local-only defaults (the `leadflow` user and password on `localhost`, same as `docker-compose.yml`).
- Webhook authentication: Typeform HMAC, WhatsApp `X-Hub-Signature-256`, HubSpot v3 signature, shared-secret headers, all with timing-safe comparisons; signatures checked against the raw body.
- Each inbound provider is only enabled when its secret is configured; the admin surface only exists when `ADMIN_TOKEN` (≥24 chars) is set.
- Input validation with Zod on webhooks and config; parameterized queries via Prisma (raw SQL in `metrics.ts` uses tagged templates — to be confirmed in Phase 5).
- Consent ledger, suppression list (hashed addresses), erasure audit log without personal data, retention job.
- Compose ports are bound to `127.0.0.1`.

### 7.2 Observations to follow up

| #   | Observation                                                                                                                                                                                                                                                                                                                                   | Location                                 | Severity (initial)                                         |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------- |
| S1  | The local `.env` contains **non-empty** values for several secrets (webhook/app/unsubscribe/HubSpot client secret, sales alert address, public base URL). It is untracked and never committed; whether these are real or placeholder values was not assessed and no values are reproduced here. They must not be reused in Meridian sessions. | `.env` (untracked)                       | Low (local only)                                           |
| S2  | Dry-run adapters log **personal data**: recipient address and rendered message body (`src/contact/adapters/dryRun.ts`), full contact object (`src/crm/adapters/dryRun.ts`). Pipeline logs include lead ids but also plan details.                                                                                                             | dry-run adapters, `src/pipeline.ts`      | Medium (log hygiene)                                       |
| S3  | Single shared admin token, no per-user identity or audit of admin actions beyond logs.                                                                                                                                                                                                                                                        | `src/admin/auth.ts`                      | Low for Meridian (documented in `docs/next-steps.md` §4.2) |
| S4  | No CORS plugin and no security headers. Acceptable for a server-to-server API with no browser frontend, but the unsubscribe page and Bull Board are HTML.                                                                                                                                                                                     | `src/app.ts`                             | Low                                                        |
| S5  | Rate limiting fails open when Redis is down (deliberate trade-off for webhook delivery).                                                                                                                                                                                                                                                      | `src/app.ts`                             | Info                                                       |
| S6  | Test fixtures use synthetic names with real public email **domains** (e.g. free-mail providers, `mailinator.com`). This is intentional — scoring rules match on those domains — and the local parts are made up, but it should be stated explicitly as synthetic.                                                                             | `test/fixtures/qualification-leads.json` | Info                                                       |
| S7  | DB tests can run against any database `DATABASE_URL` points to (no test-database guard); erasure tests delete by id only, but a misconfigured URL would write test data into that database.                                                                                                                                                   | `test/db/*`                              | Medium (Phase 3)                                           |

### 7.3 Destructive operations

`POST /admin/api/privacy/erase` (requires `confirm: true` and the admin token), the retention job (opt-in via `DATA_RETENTION_DAYS`, minimum 30), `crm:requeue`, and `prisma migrate dev/reset`. None run by default.

### 7.4 Dependency advisories (`npm audit`, at audit time)

26 advisories (1 low, 16 moderate, 7 high, 2 critical). High/critical packages: `cross-spawn` (critical, Windows-only command injection, transitive), `vite` (critical, dev/test tooling via Vitest), `@prisma/config`, `prisma` (direct, dev), `effect`, `deepmerge-ts`, `mysql2`, `source-map-js` (transitive, mostly Prisma CLI/dev tooling), `zod` (direct, high), and `fastify` (direct, moderate: header-validation bypass in 5.12.2–5.12.5). The `zod` and `fastify` entries affect runtime dependencies and should be triaged first. `npm audit fix` was **not** run in this phase.

---

## 8. Compatibility risks for the Meridian environment

| #   | Risk                                                                                                                                                                                                                                                                                    | Evidence                                                       | Impact                                                                | Likelihood                                                                   |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| R1  | **No documented native setup.** Docs assume Docker for Postgres/Redis; no instructions to create the `leadflow` role/database, start Redis, or point the URLs at native services.                                                                                                       | README, CLAUDE.md, `.env.example`                              | Blocks a new Meridian session from running anything beyond unit tests | High                                                                         |
| R2  | **Tests share the dev database**; no test-database convention, no safety guard, E2E depends on the dev seed.                                                                                                                                                                            | `test/db/*`, `test:db` script                                  | Test pollution, accidental use of a non-test DB                       | High                                                                         |
| R3  | **Dependency installation needs network.** Meridian has no internet.                                                                                                                                                                                                                    | `npm ci`                                                       | Nothing runs if `node_modules` is not pre-provisioned                 | High (environment-dependent; outside the repo's control, must be documented) |
| R4  | **Node 22 not verified locally.** Audit host runs Node 24; CI and the Docker image use Node 22 and pass there; `engines` says `>=20`.                                                                                                                                                   | `package.json`, `ci.yml`, `Dockerfile`                         | Low; to be verified in Phase 7                                        | Low                                                                          |
| R5  | **Dry-run is log-only and always succeeds**, so retry, failure and dead-letter paths cannot be exercised end to end without real providers or custom fakes.                                                                                                                             | `src/contact/adapters/dryRun.ts`, `src/crm/adapters/dryRun.ts` | Phase 2/4 requirements cannot be demonstrated                         | High                                                                         |
| R6  | **Startup ergonomics when services are down.** API logs ~7 Redis errors/s while Redis is unreachable; the worker exits with a raw Prisma stack trace instead of a clear message; the worker also requires `db:seed`, which is easy to miss.                                             | §4.1 rows 14–15                                                | Poor first-run experience, hard-to-read failures                      | Medium                                                                       |
| R7  | **Prisma CLI network calls** (update check) and the `8.0.0-rc` "latest" tag.                                                                                                                                                                                                            | §4.1 row 2, CLAUDE.md gotcha                                   | Noise/delays offline; accidental major upgrade                        | Low                                                                          |
| R8  | **`prisma migrate dev` refuses non-interactive shells**; migrations must be authored with the `migrate diff` workaround.                                                                                                                                                                | CLAUDE.md                                                      | Friction for agent-driven sessions                                    | Medium                                                                       |
| R9  | **Stale local workspace.** The local `node_modules` is missing `@bull-board/api`, `@bull-board/fastify` and `@fastify/rate-limit` (`npm ls` reports `ELSPROBLEMS`), and the local DB was two migrations behind. Lint/typecheck in the working copy would fail until `npm ci` is re-run. | `npm ls`, `migrate deploy` output                              | Misleading local failures                                             | Certain (local only)                                                         |
| R10 | **Scope items in roadmap docs.** `docs/next-steps.md` §3.4 and `.claude/PLAN.md` mention LLM-assisted qualification, which falls under the brief's "no AI model inference" restriction.                                                                                                 | docs                                                           | Proposal/milestones must exclude or clearly mark it out of scope      | Medium (documentation)                                                       |
| R11 | **Readiness brief assumes components that do not exist** (React UI, Slack integration, Twilio/SendGrid/Pipedrive).                                                                                                                                                                      | §2                                                             | Overclaiming in later docs if not corrected                           | Medium (documentation)                                                       |
| R12 | **`.env.example` lists unimplemented provider variables** (Twilio, SendGrid, Pipedrive) that `config.ts` ignores.                                                                                                                                                                       | `.env.example`                                                 | Confusion about supported providers                                   | Low                                                                          |
| R13 | **`npm start` / `start:worker` do not load `.env`** (unlike `dev`), so native production-mode runs need exported variables.                                                                                                                                                             | `package.json`                                                 | Startup failure with a clear Zod error                                | Low                                                                          |

---

## 9. Recommended improvements

Grouped by the readiness phase that owns them. None of these were implemented in Phase 0.

**Phase 1 — Native PostgreSQL and Redis**

1. `docs/meridian/NATIVE_SETUP.md`: install/start Postgres and Redis as local services, create the role and database (and a separate test database), set `DATABASE_URL`/`REDIS_URL`, migrate, seed, start API and worker, verify `/health/ready`, stop with SIGTERM.
2. Make the Docker variables in `.env.example` clearly optional (compose-only) and add a native example.
3. Worker startup: catch connection failures in the template/sequence check and print a one-line actionable message (which service, which URL host/port, how to fix) instead of a raw stack trace; same for "not seeded".
4. Reduce Redis reconnect log noise (log the first failure and recovery, rate-limit repeats) without hiding real errors.
5. Optional: `npm run start`/`start:worker` variants that load `.env` (`node --env-file-if-exists`), and a `db:setup` convenience script (deploy + seed). Document `CHECKPOINT_DISABLE=1`.
6. Verify shutdown under load (in-flight jobs) and add a shutdown timeout so a hung close cannot block forever.

**Phase 2 — Offline integration architecture** 7. Turn the dry-run adapters into a deterministic **simulated** provider per integration (messaging, email, CRM, alert webhook): deterministic ids, a durable or inspectable record of attempts, configurable outcomes (success / temporary failure / permanent failure / rate limit), wired through the existing `MessageAdapter`/`CrmAdapter` interfaces and error classes (`PermanentSendError`, `CrmRateLimitError`, `CrmPermanentError`). 8. A test that traps global `fetch` (and fails on any outbound request) across a full dry-run pipeline run. 9. Redact or minimize PII in dry-run logs (S2).

**Phase 3 — Test infrastructure** 10. Separate `test:unit`, `test:integration`, `test:e2e` scripts; a dedicated `TEST_DATABASE_URL` (or a required `_test` suffix / explicit opt-in) and a Redis DB index/prefix for tests; a guard that refuses to run DB tests against a non-test database. 11. Make the E2E test self-seeding (or run the seed against the test DB in setup) so it does not depend on dev data. 12. Make "DB tests skipped" visible (summary line or a separate script that fails when infra is missing). 13. Optional: coverage reporting with `@vitest/coverage-v8` (one dev dependency) to replace guesses with numbers.

**Phase 4 — End-to-end validation** 14. Extend the E2E with failure injection via the simulated providers: retries, permanent failure, CRM dead-letter and requeue, duplicate webhook bursts, worker stop/restart mid-sequence (stalled-job recovery), invalid payloads.

**Phase 5 — Security** 15. Triage `npm audit` runtime advisories (`fastify`, `zod`) and upgrade within the current majors; leave Prisma on 7.x per the existing policy. 16. Log redaction policy (pino `redact`), review error responses, document the single-token admin model, consider basic security headers on HTML routes.

**Phase 6 — Documentation** 17. README: native-first setup with Docker as an option; correct the stack description (no React, Slack = generic webhook, list implemented vs planned providers); remove or mark unimplemented provider variables in `.env.example`. 18. Mark LLM-assisted qualification as out of scope for the Meridian work.

---

## 10. Prioritized implementation plan

Priorities: **P0** blocks running LeadFlow in Meridian; **P1** required by the readiness brief; **P2** quality improvements.

| Order | Phase | Item                                                                                                     | Priority | Effort | Validation                                                                                 |
| ----- | ----- | -------------------------------------------------------------------------------------------------------- | -------- | ------ | ------------------------------------------------------------------------------------------ |
| 1     | 1     | Native setup guide + `.env.example` cleanup (native default, Docker optional)                            | P0       | S      | Follow the guide on a host with native Postgres/Redis; migrate, seed, start both processes |
| 2     | 1     | Actionable startup errors (DB/Redis unreachable, not migrated, not seeded) and quieter reconnect logging | P1       | S–M    | Start with each service stopped; unit tests for the error formatting                       |
| 3     | 1     | `db:setup` / env-loading start scripts, shutdown timeout                                                 | P2       | S      | Manual start/stop; SIGTERM with in-flight jobs                                             |
| 4     | 3     | Test database isolation and guard; self-seeding E2E; `test:unit` / `test:integration` / `test:e2e`       | P0       | M      | Run each script against local services; guard refuses a non-test URL                       |
| 5     | 2     | Deterministic simulated providers with configurable failures and recorded attempts; fetch trap test      | P1       | M      | New unit + DB tests; full pipeline with zero outbound requests                             |
| 6     | 4     | E2E failure/recovery scenarios; fix and regression-test any bugs found                                   | P1       | M–L    | `test:e2e` results recorded in `END_TO_END_VALIDATION.md`                                  |
| 7     | 5     | Security audit, log redaction, dependency triage                                                         | P1       | M      | `npm audit`, log review, tests for redaction                                               |
| 8     | 6     | README/ARCHITECTURE/ENVIRONMENT/MILESTONES docs                                                          | P1       | M      | Doc walkthrough from a clean clone                                                         |
| 9     | 7     | Final compatibility audit on Node 22 with native services, no Docker                                     | P0       | S–M    | Full checklist with recorded command output                                                |
| 10    | 8     | Project proposal                                                                                         | P1       | S      | Claims cross-checked against this audit and later reports                                  |

> **Note on phase order:** the brief orders Phase 2 (offline integrations) before Phase 3 (test infrastructure). Because the existing dry-run path already makes no network calls, Phase 2 is not blocking; doing Phase 3's test-database isolation first (or together with Phase 1) would let Phase 2's new tests run safely against a dedicated database. I recommend keeping the brief's order but folding the test-DB guard into Phase 1, since Phase 1 already creates the native databases.

---

## Appendix A — Repository structure

```
.claude/            CLAUDE.md (agent guide), PLAN.md (original roadmap), MERIDIAN_READINESS.md (this effort's brief, untracked)
.github/workflows/  ci.yml (check, db, docker jobs)
config/             scoring.json, contact.json, crm.json (runtime rules as data)
docs/               deploy.md (runbook, pilot checklist), next-steps.md (roadmap), screenshots/
prisma/             schema.prisma, 7 migrations, seed.ts (templates + sequences)
scripts/            crm-requeue.ts
src/
  server.ts, worker.ts     thin entry points
  api.ts, pipeline.ts      wiring for API and worker
  app.ts                   buildApp (Fastify, rate limit, route registration)
  config.ts, logger.ts, db.ts, queue.ts
  capture/        form adapters (website, typeform), normalize, captureLead
  qualification/  rules, engine, qualifyLead
  contact/        adapters (dry-run, whatsapp, resend), planFirstContact, sendMessage, eligibility, quiet hours, templates
  followup/       enrollment, runStep, reconcile
  inbound/        reply adapters (whatsapp, email), handleInbound, optOut, unsubscribe tokens
  crm/            adapters (dry-run, hubspot), syncLead, activity, rateLimiter, webhook
  admin/          auth, service, leads, metrics, alerts
  privacy/        consent, suppression, erasure
  routes/         webhooks, replies, unsubscribe, crm, admin, health, rawJson
  generated/      Prisma client (gitignored)
test/             23 unit test files, helpers.ts, fixtures/, db/ (8 DB/Redis/E2E files)
Dockerfile, docker-compose.yml, .dockerignore, .env.example, eslint/prettier/tsconfig/vitest configs
```

## Appendix B — Environment variables (from `src/config.ts`)

Required: `DATABASE_URL` (postgres/postgresql URL), `REDIS_URL` (redis/rediss URL).
Defaults provided: `NODE_ENV`, `HOST`, `PORT`, `LOG_LEVEL`, `RATE_LIMIT_PER_MINUTE`, `DEFAULT_PHONE_COUNTRY`, `SCORING_RULES_PATH`, `CONTACT_CONFIG_PATH`, `CRM_CONFIG_PATH`, `MESSAGING_PROVIDER`, `EMAIL_PROVIDER`, `CRM_PROVIDER` (all providers default to `dry-run`), `ALERT_*` thresholds.
Optional feature switches (feature disabled when unset): `FORM_WEBHOOK_SECRET`, `TYPEFORM_WEBHOOK_SECRET`, `WHATSAPP_APP_SECRET`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, `REPLY_WEBHOOK_SECRET`, `PUBLIC_BASE_URL` + `UNSUBSCRIBE_SECRET` (together), `HUBSPOT_CLIENT_SECRET`, `ADMIN_TOKEN`, `SALES_ALERT_EMAIL`, `ALERT_WEBHOOK_URL`, `DATA_RETENTION_DAYS`, `TRUST_PROXY`.
Required only for real providers: `WHATSAPP_ACCESS_TOKEN` + `WHATSAPP_PHONE_NUMBER_ID`, `RESEND_API_KEY` + `EMAIL_FROM`, `HUBSPOT_ACCESS_TOKEN`.
Compose-only: `POSTGRES_PORT`, `REDIS_PORT`. Declared in `.env.example` but unused by the code: `TWILIO_*`, `SENDGRID_API_KEY`, `PIPEDRIVE_API_TOKEN`.

---

## Addendum — findings made during Phase 1

- **DB tests share the default BullMQ queues.** Only `test/db/e2e.test.ts` uses its own prefix. `capture`, `qualify`, `contact`, `followup` and `crm` DB tests enqueue on the default `bull:` queues, so a worker running against the same Redis database can consume their jobs. Workaround (documented in `NATIVE_SETUP.md` §11): run the DB tests against a separate Redis database index. Fixed in Phase 3: every DB test uses its own prefix (`test/db/support.ts`), and the test setup enforces a separate Redis database.
- **The worker printed `[ioredis] Unhandled error event` stack traces** while Redis was unreachable during startup, because its connections had no error listener before BullMQ attached one. Fixed in Phase 1 (`src/worker.ts`).

## Addendum — corrections from Phase 5

- S4 (headers) was partly wrong: the unsubscribe pages already sent a strict CSP, `no-referrer`, `no-store` and `nosniff`; Bull Board and the JSON API sent none. Phase 5 added baseline headers to every response (see SECURITY_AUDIT.md, F4).
- S2 (personal data in dry-run logs) was fixed in Phase 5 (SECURITY_AUDIT.md, F2), along with tokens in request logs (F1) and internal error messages in 500 responses (F3), which this audit hadn't spotted.
