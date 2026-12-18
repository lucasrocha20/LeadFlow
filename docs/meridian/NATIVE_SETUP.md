# Running LeadFlow without Docker (native PostgreSQL and Redis)

LeadFlow needs two services: **PostgreSQL** (data and audit trail) and **Redis** (BullMQ job queues, rate-limit counters, alert state). The application reaches them **only** through two environment variables, `DATABASE_URL` and `REDIS_URL`. No host, port or credential is hard-coded, so services installed on the machine work exactly like the ones from `docker-compose.yml`. Docker stays supported, but you don't need it.

This guide assumes a Linux host with Node.js 22 and npm. Every command was run during Phase 1 unless marked otherwise (see [Validation status](#validation-status)).

## 1. Prerequisites

| Requirement | Version                                                    | Check                                      |
| ----------- | ---------------------------------------------------------- | ------------------------------------------ |
| Node.js     | 22 (the npm scripts need 22.9+ for `--env-file-if-exists`) | `node --version`                           |
| npm         | bundled with Node                                          | `npm --version`                            |
| PostgreSQL  | tested with 17 (older versions untested)                   | `psql --version`, `pg_isready`             |
| Redis       | tested with 7 (older versions untested)                    | `redis-server --version`, `redis-cli ping` |

If the services are not installed yet (Debian/Ubuntu, needs root):

```bash
sudo apt-get install -y postgresql redis-server
sudo service postgresql start     # or: sudo systemctl start postgresql
sudo service redis-server start   # or: sudo systemctl start redis-server
```

Check that both are up:

```bash
pg_isready -h localhost -p 5432   # "localhost:5432 - accepting connections"
redis-cli -h localhost -p 6379 ping   # "PONG"
```

## 2. Create the database role and databases

These are **local development credentials**. Use your own values anywhere that isn't a throwaway machine, and never commit real credentials.

```bash
sudo -u postgres psql <<'SQL'
CREATE ROLE leadflow WITH LOGIN CREATEDB;
CREATE DATABASE leadflow OWNER leadflow;
-- Separate database for the DB-backed tests (see "Tests" below).
CREATE DATABASE leadflow_test OWNER leadflow;
SQL
```

`CREATEDB` is only needed for Prisma's shadow database when you _author_ migrations (`npm run db:migrate`). Applying them (`npm run db:setup`) does not need it.

The URLs in `.env.example` carry no password, which works where local TCP connections are trusted (Homebrew's PostgreSQL, for example). Most Linux packages require a password over TCP (`scram-sha-256` in `pg_hba.conf` for `127.0.0.1/32` and `::1/128`). In that case, set one with `sudo -u postgres psql -c '\password leadflow'` (it prompts, so the password never reaches your shell history), then add it to both database URLs in `.env`: after `postgresql://leadflow`, write a colon and the password, before the `@`.

## 3. Configure the environment

```bash
cp .env.example .env
```

The defaults in `.env.example` already point at native services on the standard ports:

```bash
DATABASE_URL=postgresql://leadflow@localhost:5432/leadflow
REDIS_URL=redis://localhost:6379
```

Adjust them if your services differ:

| Situation                   | Value                                            |
| --------------------------- | ------------------------------------------------ |
| Postgres on another port    | `postgresql://leadflow@localhost:5433/leadflow`  |
| Redis with a password       | put it between `redis://:` and `@localhost:6379` |
| Redis database other than 0 | `redis://localhost:6379/2`                       |

`POSTGRES_PORT` and `REDIS_PORT` are only read by `docker-compose.yml`. The application ignores them.

Keep `MESSAGING_PROVIDER`, `EMAIL_PROVIDER` and `CRM_PROVIDER` on `dry-run` (the default). In dry-run mode no message or CRM call leaves the machine.

## 4. Install dependencies

```bash
npm ci
```

This needs the npm registry, a mirror of it, or a local npm cache that already holds the lockfile's packages (`npm ci --offline`). Nothing else is downloaded: Prisma's native engine is not needed, because the generated client is committed and migrations run without it ([OFFLINE_INSTALL.md](OFFLINE_INSTALL.md)).

The Prisma CLI checks for updates over the network. Offline, export `CHECKPOINT_DISABLE=1` to skip that check:

```bash
export CHECKPOINT_DISABLE=1
```

## 5. Create the schema and default data

```bash
npm run db:setup    # apply migrations (no Prisma engine needed) + seed
```

The seed only creates missing templates and follow-up sequences, so it is safe to run again. The worker refuses to start without them.

## 6. Check the setup

```bash
npm run doctor
```

```
LeadFlow doctor

  ok    Node.js 22.x
  ok    environment configuration is valid
  ok    MESSAGING_PROVIDER=dry-run (no network calls)
  ok    EMAIL_PROVIDER=dry-run (no network calls)
  ok    CRM_PROVIDER=dry-run (no network calls)
  ok    PostgreSQL 17.x at localhost:5432/leadflow
  ok    7 migrations applied
  ok    templates and follow-up sequences are seeded
  ok    Redis 7.x at localhost:6379

All checks passed.
```

`doctor` is read-only. It exits with code 1, plus a hint, when something needs fixing (see [Troubleshooting](#9-troubleshooting)).

## 7. Run the API and the worker

They are independent processes. Start each in its own terminal.

**Development** (TypeScript, reloads on change, loads `.env`):

```bash
npm run dev          # API on http://localhost:3000
npm run dev:worker   # background worker
```

**Compiled** (`npm start` does not read `.env`, so pass it to Node):

```bash
npm run build
node --env-file=.env dist/server.js
node --env-file=.env dist/worker.js
```

Verify:

```bash
curl -s localhost:3000/health         # {"status":"ok"}          (liveness)
curl -s localhost:3000/health/ready   # {"status":"ok","checks":{"redis":"ok","database":"ok"}}
```

### What happens when a service is missing

| Process | Postgres or Redis unreachable at startup                                                                                                                                                                                                                                 |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| API     | Starts and listens. Logs one warning per unreachable service with the target `host:port/db` and a hint. `/health` returns 200 and `/health/ready` returns 503 until the service is back. A Redis outage is logged once, then as a count every 30 s, then as "recovered". |
| Worker  | Exits with code 1 and a short message on stderr (no stack trace) naming each failing service, its `host:port/db` and what to do. It also exits when migrations or seed data are missing.                                                                                 |

Credentials are never printed. Messages show only host, port and database name.

## 8. Shut down

Send `SIGINT` (Ctrl+C) or `SIGTERM`. Each process stops accepting work and waits for in-flight HTTP requests (API) or running jobs (worker), closes its queues, Redis connections and database pool, then exits with code 0. If that takes longer than `SHUTDOWN_TIMEOUT_MS` (default 30000), the process logs `shutdown timed out` and exits with code 1. A job interrupted that way is retried by BullMQ after its lock expires, and every job handler is idempotent.

## 9. Troubleshooting

| Message (worker stderr, API warning or `doctor`)                                           | Cause and fix                                                                                                                                                   |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PostgreSQL check failed for localhost:5432/leadflow (DATABASE_URL): server not reachable` | Postgres isn't running, or listens on another host or port. Run `pg_isready -h <host> -p <port>`, start the service, or fix the URL.                            |
| `… password authentication failed for user "leadflow"`                                     | Wrong user or password in `DATABASE_URL`, or `pg_hba.conf` rejects password logins over TCP.                                                                    |
| `… database "leadflow" does not exist`                                                     | Create it (step 2).                                                                                                                                             |
| `… relation "…" does not exist` / `pending migration(s)`                                   | Run `npm run db:setup`.                                                                                                                                         |
| `… refers to templates or sequences that don't match the database`                         | Run `npm run db:seed`.                                                                                                                                          |
| `Redis check failed for localhost:6379 (REDIS_URL): connect ECONNREFUSED`                  | Redis isn't running, or listens elsewhere. Run `redis-cli -h <host> -p <port> ping`.                                                                            |
| `… WRONGPASS` / `NOAUTH`                                                                   | Set the password in `REDIS_URL`, between `redis://:` and `@host:port`.                                                                                          |
| `Invalid environment configuration: … DATABASE_URL`                                        | Variable missing or malformed. With `npm start`/`node dist/…`, `.env` is not loaded automatically (see step 7).                                                 |
| `IMPORTANT! Eviction policy is … It should be "noeviction"` (printed by BullMQ)            | Redis may evict queue keys under memory pressure. Set `maxmemory-policy noeviction` in `redis.conf`, or run `redis-cli CONFIG SET maxmemory-policy noeviction`. |
| `EADDRINUSE`                                                                               | Another program uses `PORT`. Change `PORT` in `.env`.                                                                                                           |

## 10. Resource notes

- **Database connections:** each process (API, worker, a script) uses its own `pg` pool of up to **10** connections (the node-postgres default, which `@prisma/adapter-pg` keeps). With PostgreSQL's default `max_connections = 100`, that leaves plenty of headroom for one API, one worker and the test suite.
- **Redis connections:** the API uses one connection. The worker uses two: a fail-fast one for enqueueing and one for the BullMQ workers, which BullMQ duplicates for blocking commands.
- **Redis persistence:** the follow-up schedule is also stored in Postgres (`Enrollment.nextRunAt`), and the worker rebuilds the delayed jobs at startup and every 10 minutes. Losing Redis data therefore does not lose follow-ups. Enabling AOF or RDB is still recommended outside throwaway environments.

## 11. Tests

```bash
npm test                  # unit tests; no services needed
npm run test:integration  # Postgres/Redis tests
npm run test:e2e          # the real API and worker, end to end
```

Integration and E2E tests run only against the `leadflow_test` database created in step 2 and a Redis database the app doesn't use. Set both in `.env`:

```bash
TEST_DATABASE_URL=postgresql://leadflow@localhost:5432/leadflow_test
TEST_REDIS_URL=redis://localhost:6379/1
```

The test setup refuses any other target, then applies the migrations and the seed to the test database by itself. See [TESTING.md](TESTING.md).

## 12. Using Docker instead (optional)

```bash
docker compose up -d --wait   # Postgres 17 + Redis 7 on 127.0.0.1:${POSTGRES_PORT:-5432} / ${REDIS_PORT:-6379}
```

Everything after step 3 is identical. Set `DATABASE_URL`/`REDIS_URL` to the Compose ports.

## Validation status

**Phase 7 (2026-12-17): verified natively, with no Docker and no network.**

- **Services:** PostgreSQL 18.7 and Redis 8.0.5 ran as ordinary local processes. They came from the official Ubuntu 26.04 packages, extracted without root (`apt-get download` + `dpkg -x`).
- **Isolation:** everything ran in a network namespace with only a loopback interface. There was no internet or DNS, and the Docker services' ports were unreachable.
- **Steps followed:**
  - `initdb` and start;
  - step 2's SQL (role and both databases);
  - `.env` from `.env.example` with the ports adjusted;
  - `npm ci --offline` from the npm cache;
  - `db:setup`, twice (idempotent), then `doctor`;
  - API and worker from `dist/`, a lead through the pipeline, SIGTERM (both exit 0);
  - unit (315), integration (91) and E2E (15) tests.

  All of it passed on **Node 22.24.0**.

Not executed: installing the packages system-wide (`sudo apt-get install`) and `sudo -u postgres psql`. The audit host has no root access. The same SQL ran against a cluster initialized with a `postgres` superuser instead. Those two commands are standard package-manager and PostgreSQL operations. Details: [FINAL_READINESS_REPORT.md](FINAL_READINESS_REPORT.md).

Phase 1 ran the same steps against the Compose containers over `localhost`. It also covered failure behavior: `doctor` and the worker with stopped services and an empty database, and a Redis outage and recovery while both processes ran.
