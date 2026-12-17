# Installing without internet access or Prisma's binary host

LeadFlow installs, migrates, starts and passes its tests on a machine whose only package source is an npm registry mirror, or the local npm cache. It does not need Docker, cloud services, or access to `binaries.prisma.sh`, Prisma's download server for native engines.

## What must be present

| Requirement                                                                                                                 | Why                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Linux, Node.js 22.9+ and npm                                                                                                | The npm scripts use `--env-file-if-exists`                                                                                                                                                             |
| The packages in `package-lock.json`, from an npm registry or mirror, or already in the local npm cache (`npm ci --offline`) | All 444 packages resolve from `registry.npmjs.org`; the mirror must also carry the linux-x64 optional binaries (`@esbuild/linux-x64`, `@rolldown/binding-linux-x64-gnu`, `lightningcss-linux-x64-gnu`) |
| PostgreSQL (tested: 17 and 18) and Redis (tested: 7 and 8), running locally                                                 | See [NATIVE_SETUP.md](NATIVE_SETUP.md)                                                                                                                                                                 |

**Not required:**

- the Prisma schema engine;
- a `~/.cache/prisma` directory;
- `PRISMA_ENGINES_MIRROR` or `PRISMA_SCHEMA_ENGINE_BINARY`;
- Docker;
- any network access beyond the package source during `npm ci`.

## The problem this solves

Prisma 7 (7.10.1 here) downloads a native **schema engine** (`schema-engine-<platform>`, about 22 MiB, Apache-2.0) from `binaries.prisma.sh`, not from npm. The CLI fetches it before running `generate`, `migrate`, `db`, `validate`, `format`, `version` and `init`. Before this change, a machine without that host (and without a cached copy) failed at the first step: `npm ci` ran `prisma generate` as `postinstall`, which failed. That left no client, no migrations, and nothing runnable. Reproduced in [MERIDIAN_READINESS_AUDIT.md](MERIDIAN_READINESS_AUDIT.md) §6.2.

The application itself never needs the engine at run time: the generated client talks to PostgreSQL through the pure-JavaScript `pg` adapter (`src/db.ts`). Only two tooling steps did:

| Step                         | Engine-free path                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Generating the Prisma Client | The generated client is committed (`src/generated/prisma`); `scripts/prisma-generate.mjs` regenerates it when it can and verifies the committed copy when it can't |
| Applying migrations          | `src/migrations.ts` applies the committed SQL migrations with `pg`, keeping Prisma's own bookkeeping                                                               |

Prisma remains the ORM, and `prisma migrate` remains the way migrations are written. Nothing about the data access code changed.

## How it works

### Prisma Client: committed, regenerated, verified

- **What's committed.** `src/generated/prisma` (17 TypeScript files, about 720 KB, plus `stamp.json`) is committed. It contains no engine, no platform-specific code and no paths, and regenerating it produces byte-identical files.
- **What `npm ci` / `npm run db:generate` do** (both run `node scripts/prisma-generate.mjs`):
  1. Run `prisma generate`. On success, write `stamp.json`: the Prisma version and the SHA-256 of `prisma/schema.prisma`.
  2. If generation can't run (for example, the engine can't be downloaded), check the committed client against the stamp. If it was generated from the current schema with the installed Prisma version, print an explicit notice and continue.
  3. Otherwise **fail** with instructions. A stale or unstamped client is never used silently (tested: a changed schema, or a missing stamp, makes the step exit 1).
- **CI** (`.github/workflows/ci.yml`, `check` job) regenerates during `npm ci` and fails if the committed client differs: `git diff --exit-code -- src/generated`.

**When you change `prisma/schema.prisma`:** create the migration as usual (see the Gotchas in `.claude/CLAUDE.md`), run `npm run db:generate` on a machine where Prisma can fetch its engine, and commit `src/generated/prisma` (including `stamp.json`) with the schema change.

### Migrations: `npm run db:migrate:apply`

`src/migrations.ts` (run by `scripts/migrate.ts`):

- applies each `prisma/migrations/*/migration.sql` not yet recorded as finished, in order;
- records it in Prisma's `_prisma_migrations` table, with the same DDL, the same checksum (the SHA-256 of `migration.sql`, checked against rows written by Prisma) and the same advisory lock as `prisma migrate` (`pg_advisory_lock(72707369)`). It never runs concurrently with a `prisma migrate deploy`.

Differences from `prisma migrate deploy`:

- **Transactions:** each migration runs in its own transaction, so a failure leaves nothing applied and nothing recorded.
- **Prisma's failed-migration markers:** it refuses to run if Prisma left one.
- **Edited files:** it warns when an applied migration was edited afterwards.

The two are interchangeable. On a fresh database, the runner applied all 7 migrations; the real Prisma CLI then reported `Database schema is up to date!` (`migrate status`) and `No difference detected` (`migrate diff` against `schema.prisma`), and `prisma migrate deploy` found nothing pending. A second run of the runner applied nothing.

`npm run db:setup` = `db:migrate:apply` + `db:seed` (the seed runs with `tsx`, not through the Prisma CLI). The integration and E2E test setup uses the same runner. Where the engine _is_ available, `npm run db:deploy` (`prisma migrate deploy`) still works and is used by the Docker release image and CI.

## Commands that still need Prisma's engine

These are for authoring and inspection on a development machine with internet access. None is needed to install, run or test LeadFlow:

| Command                                                              | Purpose                            |
| -------------------------------------------------------------------- | ---------------------------------- |
| `npm run db:migrate` (`prisma migrate dev`)                          | Creating new migrations            |
| `npx prisma migrate diff` / `migrate status` / `validate` / `format` | Schema tooling, the CI drift check |
| `npm run db:deploy` (`prisma migrate deploy`)                        | Alternative to `db:migrate:apply`  |
| `npm run db:studio`                                                  | Database browser                   |

On a machine with an internal mirror of Prisma's binaries, set `PRISMA_ENGINES_MIRROR` (or point `PRISMA_SCHEMA_ENGINE_BINARY` at a local engine) to use these too.

## Verifying a clean installation

```bash
scripts/verify-offline-install.sh            # verifies what `git archive HEAD` contains
scripts/verify-offline-install.sh --worktree # verifies the current working tree
```

The script:

1. copies the project to a temporary directory, checking that no `.env` or `node_modules` comes along;
2. installs with `npm ci --offline` (override with `NPM_CI_FLAGS=""` to use your registry or mirror), using an **empty home directory** (no Prisma engine cache) and an **unreachable** `PRISMA_ENGINES_MIRROR`;
3. checks that the client is present, and reports whether it was regenerated or verified;
4. runs typecheck, build and unit tests;
5. with `DATABASE_URL`/`REDIS_URL` set: runs `db:setup` and `doctor`, starts the compiled API and worker, waits for `/health/ready`, then stops both with SIGTERM;
6. with `TEST_DATABASE_URL`/`TEST_REDIS_URL` set: runs the integration and E2E tests.

### Result on 2026-12-17

The verification ran inside a Linux network namespace with only loopback (no internet, so `binaries.prisma.sh` was unreachable). It used Node 22.24.0, natively running PostgreSQL 18.7 and Redis 8.0.5 (fresh data directories), and the working tree.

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
PASS  integration: Tests  91 passed
PASS  e2e: Tests  15 passed
```

## Limits

- **Schema changes need Prisma's engine somewhere** (to create the migration and regenerate the client). This is a development-time step, enforced by the stamp check and CI.
- **The npm source must be complete for linux-x64**, including the optional native binaries listed above. That's an npm-mirror property this project can't control.
