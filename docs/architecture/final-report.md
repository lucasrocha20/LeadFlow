# Final validation report (Phase 8)

Evidence that LeadFlow's custom workflow engine works as designed: what was run, how, and what
it produced. Every number below comes from a run on 2026-12-18; nothing is estimated unless it
says so. Commands to reproduce are in §10.

**Environment:** Node v24.20.0; PostgreSQL 17.11 and Redis 7.4.11 (Docker Compose,
`postgres:17-alpine`, `redis:7-alpine`); Linux 6.18 on WSL2, 8 CPUs; dry-run providers and
`OFFLINE_MODE` throughout; synthetic `.example` data only.

## 1. Verdict

The engine does what [workflow-engine.md](workflow-engine.md) and
[reliability.md](reliability.md) say it does. Runs persist in PostgreSQL. Workers coordinate
through fenced leases and never execute a step twice at once. Starts and wake-ups are
idempotent. Failures are retried with backoff or recorded, and crashes, restarts and outages are
recovered without losing or duplicating committed work. External delivery is at-least-once, as
documented: a crash between a provider call and its commit is recorded as `outcomeUnknown`, and
the retry reuses the idempotency key. Every suite passes. The limits found are throughput (§7)
and the items in [limitations.md](limitations.md).

## 2. Test suites

| Check                                                           | Result                               |
| --------------------------------------------------------------- | ------------------------------------ |
| `prisma validate`, `lint`, `format:check`, `typecheck`, `build` | pass                                 |
| `npm run doctor` (dev services)                                 | all checks passed                    |
| `npm test` (unit)                                               | 29 files, **395 passed**             |
| `npm run test:integration`                                      | 18 files, **246 passed**             |
| `npm run test:e2e`                                              | 8 files, **22 passed** (2 new, §6)   |
| `npm run test:db` (integration + e2e in one run)                | 26 files, **268 passed** (193 s)     |
| Schema drift (dev and test databases)                           | exit 0 on both                       |
| Prisma client regenerated                                       | byte-identical to the committed copy |

Engine tests among them (as listed by `vitest list`): unit `workflow-transitions` 61,
`workflow-retry` 15; integration `workflow-transitions` (trigger parity) 52, `workflow-core` 20,
`workflow-scheduler` 17, `workflow-reliability` 24, `workflow-failures` 9,
`workflow-observability` 9, `flows` 15; e2e `engine-mode` 4, `engine-crash-recovery` 2.
That is **228** tests of the engine and its LeadFlow integration.

## 3. Failure injection

`test/db/workflow-failures.test.ts` (method and results: [failure-testing.md](failure-testing.md)):
the database cut, stalled and reset through a TCP proxy; connections killed with
`pg_terminate_backend` inside commits; repeated database restarts under a running worker; a
worker process SIGKILLed mid-step; and a seeded chaos test mixing all of them.

| Run                          | Result     |
| ---------------------------- | ---------- |
| whole file                   | 9/9 passed |
| chaos, `WF_CHAOS_SEED=1`     | passed     |
| chaos, `WF_CHAOS_SEED=4242`  | passed     |
| chaos, `WF_CHAOS_SEED=31337` | passed     |
| chaos, random seed           | passed     |

Each run asserts that every run completes, every commit happens exactly once, and
`checkConsistency()` finds no violation.

## 4. Concurrency

The concurrency tests (`-t "concurren|race|disjoint|exactly once|two at once|duplicate"` over
`workflow-core`, `-scheduler`, `-reliability`): **10/10 passed**. They cover concurrent
duplicate starts (one run), two executors racing for one step (one execution), concurrent
claimers with separate pools (disjoint steps), three workers on 40 two-step runs (no step ever
executed by two at once), concurrent reapers (each lease recovered once), and concurrent outbox
dispatchers (each message delivered once). The benchmark (§7) repeats the check at scale: 9,000
attempts per configuration with up to 8 worker processes, with exactly one attempt per step and
no consistency violation.

## 5. Migrations

Two fresh, empty scratch databases, migrated by each runner, then dropped:

| Check                                                | Result                            |
| ---------------------------------------------------- | --------------------------------- |
| engine-free runner (`scripts/migrate.ts`), first run | 11 applied                        |
| same runner, second run                              | 0 applied, 11 already applied     |
| `prisma migrate deploy` on the other database        | 11 applied                        |
| drift against `schema.prisma`, both databases        | exit 0 (identical to the schema)  |
| `prisma migrate status`, both                        | "Database schema is up to date!"  |
| `prisma migrate deploy` after the engine-free runner | "No pending migrations to apply." |

`test/db/migrations.test.ts` additionally checks checksums, rollback of a failing migration and
refusal past a failed one. The four engine migrations were also applied to the existing
development database (with its data) in Phases 2–7.

## 6. Startup, restart and crash recovery

**Live check of the built application** (`test/bench/live-check.ts --restart-postgres`:
`dist/server.js` and `dist/worker.js` as real processes, engine mode):

| Scenario                                                  | Observed                                                                                                                                                                                                      |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clean startup                                             | worker ready in 505 ms, API in 607 ms; `/health` 200; `/health/ready` 200 (`database: ok`, `redis: ok`); no warning or error logged                                                                           |
| Capture, end to end                                       | intake + 2 sends completed in 1.4 s; follow-up run scheduled; all four runs share one correlation id; timeline `captured, scored, rep_notified, enrolled, message_sent`                                       |
| Worker stopped (SIGTERM), lead captured, worker restarted | stop exit code 0; while down the lead's intake run waited `running`; restarted worker ready in 505 ms and finished it (3.7 s after capture); no warning or error                                              |
| PostgreSQL container restarted under both processes       | both processes stayed up; ready again 1.4 s after the restart began; next lead processed in 1.6 s; logged only `readiness check failed`, `workflow poll failed`, `outbox dispatcher failed` during the outage |
| Shutdown                                                  | recovery status: 0 expired leases, 0 poison steps, 0 overdue, 0 outcome-unknown, 0 outbox backlog; 0 consistency violations; API and worker exit 0                                                            |

**Worker crash in engine mode** (`test/e2e/engine-crash-recovery.test.ts`, new; `src/worker.ts`
as a child process with 60 s provider latency so both sends are leased when it dies):

- SIGTERM: the two sends in flight complete, the worker exits 0 and deregisters (`stoppedAt`).
- SIGKILL: both steps stay `leased` until the 30 s lease expires. The reaper records the dead
  attempts as `lease_expired` with `outcomeUnknown: true` and a `retryAt`, and another worker
  sends each message once (one success record per dedupe key, attempts `[lease_expired,
succeeded]`). Recovered **36 s** after the kill (lease 30 s + backoff). The file passed in all 8 runs today (6 alone, plus `test:e2e` and `test:db`).
  The legacy BullMQ path recovers the same scenario through BullMQ's stalled-job check
  (`crash-recovery.test.ts`, still passing).

## 7. Throughput and latency

`test/bench/workflow-throughput.ts`: chains of three no-op steps (perform does nothing; commit
starts the next step), so this measures the engine's own cost per step: claim, lease check,
attempt history, fenced commit and outbox write. Workers use the production defaults
(concurrency 10, poll 1–5 s, immediately again after a full batch). Backlog of 3,000 runs, one
worker per child process (`--processes`):

| Worker processes | Steps/s | Runs/s | Attempt p50 / p95 | Start rate (runs/s) |
| ---------------- | ------- | ------ | ----------------- | ------------------- |
| 1                | 186     | 62     | 32 / 53 ms        | 417                 |
| 2                | 291     | 97     | 40 / 64 ms        | 385                 |
| 4                | 315     | 105    | 75 / 121 ms       | 340                 |
| 8                | 263     | 88     | 174 / 339 ms      | 364                 |

Every configuration: all attempts succeeded, one attempt per step, every process used, 0
consistency violations. A repeat with 4 processes and 4,000 runs gave 285 steps/s. With all
workers in one process the result is similar (218–297 steps/s), bounded by that process's one
thread.

**What limits it.** At 4 workers PostgreSQL used 1.5–2.5 of 8 CPUs. Sampling
`pg_stat_activity` under load gave CPU 48%, `LWLock:WALWrite` 31%, `IO:WalSync` 10% and
`Lock:transactionid` 7%. So 41% of active time is waiting for WAL flushes: commit durability
(`fsync=on`, `synchronous_commit=on`) on this machine's Docker volume. More workers add
contention, not throughput. Faster storage raises the ceiling; relaxing durability would too,
but is not proposed: it trades the guarantee the engine exists for.

**Idle latency.** A single run started while the worker is idle, with no BullMQ wake-ups:
p50 0.8–3.4 s, max 5.1 s over 10 samples per run. That is the adaptive 1–5 s poll interval. The
wake-ups the pipeline sends through the outbox and BullMQ cut this (the E2E capture above took
1.4 s for five steps across three runs).

**Against LeadFlow's volume (estimate).** A hot lead creates about 20 steps over its life: 2 for
intake, up to 3 first-contact sends and alerts, about 7 follow-up advances and sends, and
several CRM syncs. At about 260–300 steps/s that is roughly 13–15 leads per second sustained,
over a million a day. The expected volume is hundreds to thousands a day. Real steps do more
database work than no-op steps, so the true ceiling is lower, but the margin is two to three
orders of magnitude. Measured on a developer machine, not production hardware.

## 8. Architecture against implementation

| Design claim                                                                                                                                                                                        | Checked how                                                                                                                                                                                                     | Result |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Every write is conditional on the from-state; worker writes are fenced on `leaseVersion`                                                                                                            | read every write in `repository.ts`: run transitions `WHERE state = from`; complete, renew, reschedule, fail, expire, defer `WHERE state = 'leased' AND leaseVersion = v`; attempts `WHERE outcome = 'running'` | holds  |
| Transitions are enforced by the database too                                                                                                                                                        | triggers; `workflow-transitions` parity tests (52) compare them with `transitions.ts`                                                                                                                           | holds  |
| `perform` runs outside transactions; `commit` and completion in one                                                                                                                                 | `engine.ts` `runLease`; fault hooks crash at each point (`workflow-reliability` crash tests)                                                                                                                    | holds  |
| BullMQ carries wake-ups only                                                                                                                                                                        | wake-ups name a step id; the poller alone completes everything with Redis down (`workflow-failures`, live check)                                                                                                | holds  |
| Outbox written in the transaction that makes a step claimable                                                                                                                                       | `outbox.ts`, `workflow-reliability` outbox tests                                                                                                                                                                | holds  |
| Defaults (lease 30 s, heartbeat lease/3, reaper 5 s, poll 1–5 s, concurrency 5, stop grace 25 s, poison deferral 5 min, metadata 4 KB, errors 2000 chars, registry 7 days, outbox retention 7 days) | compared with the constants in `src/workflow/*.ts`                                                                                                                                                              | match  |

Drift found and fixed in the docs: the design's data-model table lacked `outcomeUnknown`,
`retryAt`, `metadata` and the Phase 7 indexes, and named the worker column `queues` (it is
`workflows`). The retry-policy table named Phase 1's planned step names (`send:*`,
`notify-rep`, `step:*`) instead of the implemented `send` and `advance`. Phase 7 corrected
three docs that claimed throughput had been measured; §7 is now that measurement.

## 9. Evidence of a custom engine

- **No workflow or queue framework owns state.** Runtime dependencies are unchanged by
  Phases 2–8: `@bull-board/*`, `@fastify/rate-limit`, `@prisma/*`, `bullmq`, `dotenv`,
  `fastify`, `ioredis`, `libphonenumber-js`, `pg`, `pino`, `zod`. The lockfile contains no
  Temporal, Inngest, pg-boss, Graphile Worker, or LLM/AI SDK.
- **The engine is this repository's code:** `src/workflow/` (2,968 lines: state machine,
  repository, engine, worker, retry, outbox, BullMQ transport, recovery, consistency, metrics,
  inspection) and `src/flows/` (LeadFlow's four workflows), 3,432 lines in all. Four migrations:
  `workflow_core`, `workflow_workers`, `workflow_outbox`, `workflow_observability` (tables,
  partial indexes, transition and immutability triggers).
- **Guarantees and their proof:**

| Property         | Mechanism                                                                                                 | Proven by                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Persistence      | runs, steps, attempts and outbox rows in PostgreSQL; business writes in the same transaction              | `workflow-core`; live check (worker down, database restarted)                              |
| Coordination     | `FOR UPDATE SKIP LOCKED` claims, leases with heartbeats, `leaseVersion` fencing                           | `workflow-scheduler` concurrency tests; benchmark (8 processes, one attempt per step)      |
| Idempotency      | unique `(type, idempotencyKey)`, singleton keys, outbox `messageKey`, provider idempotency keys           | `workflow-reliability` idempotency tests; `flows` replayed webhook                         |
| Failure handling | retry policies with backoff and jitter, permanent and rate-limited errors, failure hooks, poison deferral | `workflow-retry`, `workflow-reliability` retry tests, `workflow-observability` poison test |
| Recovery         | reaper with `outcomeUnknown`, bookkeeping retries, outbox redelivery, operator retry/resume               | `workflow-failures` (outages, restarts, SIGKILL, chaos); `engine-crash-recovery`           |
| Observability    | correlation ids, attempt metadata, `event` logs, SQL metrics, inspection API                              | `workflow-observability`; [execution-examples.md](execution-examples.md)                   |

## 10. Reproducing

```bash
docker compose up -d --wait                       # or native services (docs/meridian/NATIVE_SETUP.md)
npm run lint && npm run format:check && npm run typecheck && npm run build && npm run doctor
npm test && npm run test:db                       # needs TEST_DATABASE_URL / TEST_REDIS_URL
WF_CHAOS_SEED=4242 npm run test:integration -- test/db/workflow-failures.test.ts -t chaos
node --env-file=.env --import tsx test/bench/workflow-throughput.ts --runs 3000 --workers 1,2,4,8 --processes
node --env-file=.env --import tsx test/bench/live-check.ts --restart-postgres   # after npm run build
```

Both scripts refuse anything but the guarded test database and delete what they create.
`--restart-postgres` restarts the Compose PostgreSQL container (development machines only).

## 11. Unresolved limitations

All in [limitations.md](limitations.md). The most relevant after this validation:

- External delivery is at-least-once: WhatsApp and HubSpot can see a duplicate after a crash in
  the call-to-commit window. Every such attempt is flagged `outcomeUnknown`.
- Throughput is about 300 engine steps/s on this hardware, bound by WAL flushes (§7). That is
  ample for LeadFlow but not measured in production.
- Without wake-ups, scheduling latency is the poll interval (up to 5 s).
- The legacy BullMQ pipeline still runs alongside the engine (`WORKFLOW_ENGINE` defaults to
  `legacy`). Switching the default, and later removing the legacy path, is a product decision.
- Workers killed without a clean stop remain `stale` in the registry for up to 7 days. The test
  database showed 7 such rows from crash tests; their work had been recovered.
