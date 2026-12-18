# Testing LeadFlow

LeadFlow has three test categories, each a [Vitest project](https://vitest.dev/guide/projects) in `vitest.config.ts`. None of them needs Docker, internet access, real accounts or credentials. All test data is synthetic.

| Category        | Files                | Needs              | Command                            |
| --------------- | -------------------- | ------------------ | ---------------------------------- |
| **Unit**        | `test/*.test.ts`     | nothing            | `npm test` (= `npm run test:unit`) |
| **Integration** | `test/db/*.test.ts`  | PostgreSQL + Redis | `npm run test:integration`         |
| **End-to-end**  | `test/e2e/*.test.ts` | PostgreSQL + Redis | `npm run test:e2e`                 |

`npm run test:db` runs integration and E2E, and `npm run test:all` runs all three. `npm run test:watch` re-runs unit tests on change. To run a single file or test, use `npx vitest run test/quiet-hours.test.ts` or `npx vitest run --project unit -t "returns 503"`. Without `--project`, a name filter selects all three projects, and the integration/E2E guard then needs the `TEST_*` variables: `npx` doesn't load `.env`, but `npm run test:all -- -t "…"` does. A file under `test/db/` or `test/e2e/` always runs in its project, with that project's setup and guard.

## What each category covers

**Unit (26 files).** Pure logic and HTTP handling with fakes, with no services and no network:

- the scoring engine and rules (every default rule has a matching and a non-matching case, which a test enforces);
- normalization, quiet hours, templates, configuration and startup checks;
- the HTTP routes through `app.inject()` (webhooks, replies, unsubscribe, admin, rate limiting);
- the real provider adapters' requests and error mapping, with an injected `fetch`;
- dry-run adapters, simulated failures and the offline guard;
- the test-database guard itself.

The unit project sets `DATABASE_URL` and `REDIS_URL` to empty strings, so a unit test can't reach a service by accident.

**Integration (`test/db/`, 9 files).** The code against real PostgreSQL and Redis:

- capture (dedupe, merge, concurrency), qualification, first contact, follow-up sequences, replies and opt-out;
- CRM sync (cursor, rate limits, dead letters), admin queries and metrics, privacy (consent, suppression, erasure, retention);
- startup checks, and the isolation check below.

Queue-processing cases run real BullMQ queues and workers: retries, backoff, rate limits, and a whole follow-up sequence.

**End-to-end (`test/e2e/`, 5 files).** The real `createApi()` and `startPipeline()` with the shipped configuration and seed (shared harness: `test/e2e/support.ts`). Results are in [END_TO_END_VALIDATION.md](END_TO_END_VALIDATION.md).

- `workflow.test.ts`: the 14-step workflow, from webhook to an interrupted follow-up, with audit-trail and state checks.
- `e2e.test.ts`: the full lifecycle, including CRM sync, erasure and re-submission.
- `resilience.test.ts`: duplicate webhooks and jobs, two competing workers, invalid payloads, provider failures with dead-letter recovery, and database/queue failures mid-capture.
- `crash-recovery.test.ts`: `src/worker.ts` as a child process, interrupted by SIGTERM (graceful) and SIGKILL (stalled-job recovery; about 60 s).
- `engine-crash-recovery.test.ts`: the same in engine mode (`WORKFLOW_ENGINE=engine`): SIGTERM lets the leased sends finish; after SIGKILL the reaper expires the leases (30 s), flags the attempts `outcomeUnknown`, and another worker sends each message once (about 40 s).
- `dry-run.test.ts`: no network request, and simulated failures through BullMQ's retries.

## Test databases: what keeps tests away from real data

Integration and E2E tests write and delete rows and Redis keys. They therefore run only against targets set aside for tests:

```bash
# .env (or the environment)
TEST_DATABASE_URL=postgresql://leadflow:leadflow@localhost:5432/leadflow_test
TEST_REDIS_URL=redis://localhost:6379/1
```

Before any test file runs, the shared global setup (`test/setup/services.ts`) does the following:

1. **Guard** (`test/setup/guard.ts`). It refuses to run, listing every problem, when:
   - either variable is missing or isn't a `postgresql://` / `redis://` URL;
   - the database name doesn't end in `_test`;
   - `TEST_DATABASE_URL` is the same database (host, port, name) as `DATABASE_URL`;
   - `TEST_REDIS_URL` is the same Redis server and database index as `REDIS_URL` (`/0` when omitted);
   - `NODE_ENV=production`.

   Credentials are never printed.

2. **Reachability.** It checks both services, with the same messages as the app's startup (which service, `host:port/db`, a hint).
3. **Migrations and seed.** It applies the migrations with the engine-free runner (`src/migrations.ts`, interchangeable with `prisma migrate deploy`; see [OFFLINE_INSTALL.md](OFFLINE_INSTALL.md)) and seeds the default templates and sequences in the test database. The tests therefore never depend on the state of a development database. A new, empty `leadflow_test` is enough.

Inside the integration and E2E projects, `DATABASE_URL` and `REDIS_URL` are set to the test URLs (`vitest.config.ts`). Code under test can't reach the development database even if it reads the usual variables. `test/db/isolation.test.ts` checks this on every run: it asserts the mapping and that the connected database's name ends in `_test`.

### Creating the test database

Native PostgreSQL (see [NATIVE_SETUP.md](NATIVE_SETUP.md), step 2):

```bash
sudo -u postgres createdb -O leadflow leadflow_test
```

With Docker Compose:

```bash
docker compose exec postgres createdb -U leadflow leadflow_test
```

Redis needs nothing. Database indexes 0–15 exist by default, so use one the app doesn't (`/1` when `REDIS_URL` uses the default `/0`).

## Isolation and cleanup within a run

- **Files run one at a time** in the integration and E2E projects. They share one database and one Redis database.
- **Projects run one after the other** when a command runs several (`test:db`, `test:all`): integration first, then E2E (`sequence.groupOrder`). Every E2E pipeline runs a workflow worker, which claims any due LeadFlow workflow step in the database whatever its BullMQ prefix, including the integration tests' (`test/db/flows.test.ts`). For the same reason `test/e2e/engine-mode.test.ts` closes its systems after each test.
- **Workflow runs** reference their lead by subject id (no foreign key), so tests delete a lead's runs with the lead (`e2eContext` does). `test/db/flows.test.ts` also removes `flow-test` leads and LeadFlow runs left by an interrupted earlier run, since its reaper would otherwise retry their expired leases.
- **Rows:** each test creates its own leads, with random synthetic addresses (`…@example.com`, or a company domain the scoring rules need) and unique names for its templates and sequences. Each deletes what it created (leads, and any suppressions, erasure logs, templates or sequences) in `afterAll`.
- **Redis:** every queue, worker and `QueueEvents` in a DB test uses its own BullMQ prefix (`testPrefix()` in `test/db/support.ts`), and the test deletes those keys afterwards (`deleteKeys()`). The E2E tests do the same with their own prefixes. Nothing uses the default `bull:` prefix, so a test never shares queues with another test, an earlier run, or a worker on the same Redis database.
- **Time:** tests that depend on time pass a clock (`now`, `crmNow`) or use Vitest fake timers. The E2E tests turn off quiet hours so results don't depend on the time of day.

Verified on 2026-12-17: three consecutive `npm run test:db` runs gave 94/94 each, and no `leadflow-test-*` keys were left in the test Redis database afterwards.

## When a test can't run

Nothing is skipped silently. Without the test variables, an integration or E2E run stops before any test with a message like this:

```
Error: Refusing to run integration/E2E tests:
- TEST_DATABASE_URL is not set. Point it at a dedicated test database, e.g. postgresql://leadflow:leadflow@localhost:5432/leadflow_test
- TEST_REDIS_URL is not set. Point it at a Redis database the app does not use, e.g. redis://localhost:6379/1
See docs/meridian/TESTING.md.
```

The same applies when a service is down. The message names the variable, the target, and what to check:

```
Test services are not ready:

PostgreSQL check failed for localhost:5432/leadflow_test (TEST_DATABASE_URL): server not reachable
Hint: Is PostgreSQL running and listening on that host and port? See docs/meridian/NATIVE_SETUP.md.
```

`npm test` (unit) needs neither variable.

## CI

`.github/workflows/ci.yml`:

- **`check`** runs `npm test` (unit), lint, format check, typecheck and the build, with no services.
- **`db`** starts Postgres (database `leadflow_test`) and Redis service containers and sets `TEST_DATABASE_URL`/`TEST_REDIS_URL`. It runs the release steps (`migrate deploy`, `db:seed`) and the schema drift check against the test database, then `npm run test:integration` and `npm run test:e2e`.

This job was simulated locally: a copy of the tree with no `.env`, only the `TEST_*` variables, and a newly created, empty database. The setup migrated and seeded it, and both suites passed. The workflow itself only runs on GitHub.

## Adding tests

- **Pure logic or an HTTP route:** a unit test in `test/`. Build the app with `testAppDeps({...})` and fake queues with `fakeQueue()` (`test/helpers.ts`).
- **Database or Redis behavior:** an integration test in `test/db/`. Use unique synthetic data, delete it in `afterAll`, and give every BullMQ object `testPrefix('<name>')`, with `deleteKeys(redis, prefix)` in the `finally`.
- **A whole flow:** an E2E test in `test/e2e/` with `createApi` and `startPipeline`, its own `prefix`, `intervals: false`, and explicit calls to periodic tasks (`pipeline.crmSweep()`).
- **A test that waits:** poll with a deadline (see `waitFor` in the E2E tests) rather than fixed sleeps.

## Benchmarks and live checks (not tests)

`test/bench/` holds scripts that measure or exercise the system rather than assert; they are not
part of any Vitest project. Both refuse anything but the guarded test database and Redis
(`resolveTestTargets`) and delete what they create. Results: `docs/architecture/final-report.md`.

```bash
node --env-file=.env --import tsx test/bench/workflow-throughput.ts [--runs 1000] [--steps 3] [--workers 1,2,4] [--concurrency 10] [--processes]
npm run build && node --env-file=.env --import tsx test/bench/live-check.ts [--restart-postgres]
```

`workflow-throughput.ts` drains a backlog of no-op step chains with N workers (in one process, or
one child process each with `--processes`) and prints steps/s, attempt latency and a correctness
check, then measures idle start-to-finish latency. `live-check.ts` runs the built API and worker
(`dist/`) in engine mode on port 3099 and checks startup, a capture end to end, a worker restart,
optionally a PostgreSQL container restart, and a clean shutdown.
