# Environment

What LeadFlow needs to run, and every setting it reads. `src/config.ts` is the source of truth: it validates the environment with Zod at startup, and stops with a readable error naming the setting (never its value) when something is missing or malformed. `.env.example` is a commented starting point.

## Runtime requirements

| Component            | Version                                                               | Notes                                                                                                                                                                                                                                 |
| -------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux, macOS or WSL2 | any recent                                                            | Developed and validated on Linux (WSL2)                                                                                                                                                                                               |
| Node.js              | 22 (CI, Docker image; full suite verified on 22.24.0); also run on 24 | `engines` says ≥ 20, but the npm scripts use `--env-file-if-exists`, which needs Node 22.9 or later. Use 22.                                                                                                                          |
| npm                  | the version bundled with Node                                         | Dependencies come from `package-lock.json` (`npm ci`)                                                                                                                                                                                 |
| PostgreSQL           | tested with 17 (CI, Compose) and 18.7 (native)                        | Native or Docker; reached only through `DATABASE_URL`. Older versions are untested.                                                                                                                                                   |
| Redis                | tested with 7 (CI, Compose) and 8.0.5 (native)                        | Native or Docker; reached only through `REDIS_URL`. Use `maxmemory-policy noeviction`. Older versions are untested.                                                                                                                   |
| Docker               | optional                                                              | Only for `docker-compose.yml` (local services) and the deployment images                                                                                                                                                              |
| Internet access      | optional                                                              | Needed only for `npm ci` (an npm mirror or the local npm cache is enough) and for real providers. Prisma's binary host is not needed ([OFFLINE_INSTALL.md](OFFLINE_INSTALL.md)). Everything else works offline (`OFFLINE_MODE=true`). |

No GPU, no browser and no Python are needed. Setup without Docker is in [NATIVE_SETUP.md](NATIVE_SETUP.md).

### Resource use

| Process | PostgreSQL                     | Redis                                                                   |
| ------- | ------------------------------ | ----------------------------------------------------------------------- |
| API     | 1 pool of up to 10 connections | 1 connection                                                            |
| Worker  | 1 pool of up to 10 connections | 2 connections, plus one duplicated per BullMQ worker for blocking reads |

Both processes are single Node.js processes. No CPU, memory or throughput figures have been measured; see [MILESTONES.md](MILESTONES.md) for the planned load test.

## Profiles

| Profile                                                      | Key settings                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Local development, offline** (the `.env.example` defaults) | `NODE_ENV=development`, `OFFLINE_MODE=true`, all providers `dry-run`, `DRY_RUN_RECORD_PATH=var/dry-run.jsonl`, local `DATABASE_URL`/`REDIS_URL`                                                                                                                         |
| **Tests**                                                    | `TEST_DATABASE_URL` (name ends in `_test`) and `TEST_REDIS_URL` (another Redis database). The test projects set everything else; see [TESTING.md](TESTING.md).                                                                                                          |
| **CI**                                                       | `.github/workflows/ci.yml`: unit tests need nothing; the `db` job sets the `TEST_*` URLs to its service containers                                                                                                                                                      |
| **Production**                                               | `NODE_ENV=production` (JSON logs), real providers with credentials from a secret store, `ADMIN_TOKEN`, `PUBLIC_BASE_URL` + `UNSUBSCRIBE_SECRET`, `TRUST_PROXY` behind a load balancer, usually `DATA_RETENTION_DAYS`. Leave `OFFLINE_MODE` unset. See `docs/deploy.md`. |

`.env` is gitignored and never baked into images. Keep real credentials out of the repository and out of `.env.example`.

## Settings reference

"Default" is the value when the variable is unset or empty. An empty value (`KEY=`) counts as unset.

### Core

| Variable              | Default       | Description                                                                                                           |
| --------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`        | **required**  | PostgreSQL URL: `postgresql://`, then the user (and `:` plus the password, if any) and `@`, then `host:port/database` |
| `REDIS_URL`           | **required**  | `redis://host:port/db`; a password goes between `redis://:` and `@host` (`rediss://` for TLS)                         |
| `NODE_ENV`            | `development` | `development` (pretty logs), `production` (JSON logs) or `test` (logging off)                                         |
| `HOST`                | `0.0.0.0`     | API listen address                                                                                                    |
| `PORT`                | `3000`        | API listen port                                                                                                       |
| `LOG_LEVEL`           | `info`        | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`                                                        |
| `SHUTDOWN_TIMEOUT_MS` | `30000`       | On SIGINT/SIGTERM, how long to wait for in-flight requests and jobs before exiting with code 1                        |

### HTTP

| Variable                | Default | Description                                                                                                               |
| ----------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------- |
| `TRUST_PROXY`           | off     | Behind a proxy: `true`, a hop count, or a list of proxy IPs/CIDRs. Controls the client IP used by rate limiting and logs. |
| `RATE_LIMIT_PER_MINUTE` | `300`   | Requests per minute per client IP on every route except `/health*`. `0` disables the limit.                               |

### Workflow engine

| Variable          | Default  | Description                                                                                                                                                                                                                                                           |
| ----------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WORKFLOW_ENGINE` | `legacy` | Who starts new work: `legacy` (BullMQ jobs) or `engine` (workflow runs in PostgreSQL; see `docs/architecture/leadflow-integration.md`). Every worker finishes work started in either mode. Read by capture (API) and the CRM sweep (worker): set it the same on both. |

### Capture and qualification

| Variable                  | Default               | Description                                                                    |
| ------------------------- | --------------------- | ------------------------------------------------------------------------------ |
| `FORM_WEBHOOK_SECRET`     | unset (endpoint off)  | Enables `POST /webhooks/forms/website`. Callers send it in `X-Webhook-Secret`. |
| `TYPEFORM_WEBHOOK_SECRET` | unset (endpoint off)  | Enables `POST /webhooks/forms/typeform` (verifies `Typeform-Signature`)        |
| `DEFAULT_PHONE_COUNTRY`   | `BR`                  | ISO country used to parse phone numbers without a country code                 |
| `SCORING_RULES_PATH`      | `config/scoring.json` | Scoring rules, tiers and disqualifiers                                         |

### Contact and follow-up

| Variable               | Default                | Description                                                                                                         |
| ---------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `CONTACT_CONFIG_PATH`  | `config/contact.json`  | Channels per tier, quiet hours, sequences, opt-out keywords                                                         |
| `SALES_ALERT_EMAIL`    | unset (alerts skipped) | Receives hot-lead and reply alerts                                                                                  |
| `REPLY_WEBHOOK_SECRET` | unset (endpoint off)   | Enables `POST /webhooks/replies/email` (`X-Webhook-Secret`)                                                         |
| `PUBLIC_BASE_URL`      | unset                  | The API's public URL, used for unsubscribe links (and the HubSpot webhook). Set together with `UNSUBSCRIBE_SECRET`. |
| `UNSUBSCRIBE_SECRET`   | unset                  | Signs unsubscribe links. Set together with `PUBLIC_BASE_URL`.                                                       |

### Providers

| Variable                                            | Default              | Description                                                                            |
| --------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------- |
| `MESSAGING_PROVIDER`                                | `dry-run`            | `dry-run` or `whatsapp` (WhatsApp Cloud API)                                           |
| `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` | unset                | Required when `MESSAGING_PROVIDER=whatsapp`                                            |
| `WHATSAPP_APP_SECRET`                               | unset (endpoint off) | Enables inbound WhatsApp replies (verifies `X-Hub-Signature-256`)                      |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN`                     | unset                | Answers Meta's webhook verification                                                    |
| `EMAIL_PROVIDER`                                    | `dry-run`            | `dry-run` or `resend`                                                                  |
| `RESEND_API_KEY`, `EMAIL_FROM`                      | unset                | Required when `EMAIL_PROVIDER=resend` (`EMAIL_FROM`, e.g. `Sales <sales@your-domain>`) |
| `CRM_PROVIDER`                                      | `dry-run`            | `dry-run` or `hubspot`                                                                 |
| `CRM_CONFIG_PATH`                                   | `config/crm.json`    | Stage mapping, owners, CRM → LeadFlow rules                                            |
| `HUBSPOT_ACCESS_TOKEN`                              | unset                | Required when `CRM_PROVIDER=hubspot` (private app, contacts read/write)                |
| `HUBSPOT_CLIENT_SECRET`                             | unset (endpoint off) | Enables `POST /webhooks/crm/hubspot` (also needs `PUBLIC_BASE_URL`)                    |

### Offline and dry-run

Details in [DRY_RUN_MODE.md](DRY_RUN_MODE.md).

| Variable                                            | Default                          | Description                                                                                                               |
| --------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `OFFLINE_MODE`                                      | `false` (`.env.example`: `true`) | `true`: real providers and non-loopback alert URLs are refused at startup, and non-loopback `fetch` is blocked at runtime |
| `DRY_RUN_RECORD_PATH`                               | unset (log only)                 | JSONL file recording every simulated provider call                                                                        |
| `DRY_RUN_EMAIL_FAILURE`, `DRY_RUN_WHATSAPP_FAILURE` | `none`                           | `none`, `temporary`, `temporary:N` or `permanent` (dry-run providers only)                                                |
| `DRY_RUN_CRM_FAILURE`                               | `none`                           | Same values, plus `rate_limit` and `rate_limit:N`                                                                         |
| `DRY_RUN_LATENCY_MS`                                | `0`                              | Simulated latency of every dry-run call (0–120000)                                                                        |

### Operations and privacy

| Variable                   | Default                    | Description                                                                                                                                                                                  |
| -------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ADMIN_TOKEN`              | unset (admin off)          | At least 24 characters. Enables `/admin/api` and Bull Board at `/admin/queues` (bearer token, or Basic auth with the token as password).                                                     |
| `DATA_RETENTION_DAYS`      | unset (keep forever)       | Minimum 30. The worker erases leads inactive for this long; opted-out addresses stay suppressed.                                                                                             |
| `WORKFLOW_RETENTION_DAYS`  | `30`                       | The worker deletes finished workflow runs (with their steps and attempts) older than this, hourly; `0` keeps them. The lead timeline is not affected. See `docs/architecture/operations.md`. |
| `ALERT_WEBHOOK_URL`        | unset (alerts only logged) | Slack-compatible incoming webhook                                                                                                                                                            |
| `ALERT_QUEUE_BACKLOG`      | `500`                      | Alert when a queue has this many waiting jobs…                                                                                                                                               |
| `ALERT_QUEUE_WAIT_MINUTES` | `15`                       | …or its oldest job has waited this long                                                                                                                                                      |
| `ALERT_SEND_FAILURES`      | `5`                        | Alert at this many failed sends on one channel…                                                                                                                                              |
| `ALERT_WINDOW_MINUTES`     | `15`                       | …within this window                                                                                                                                                                          |
| `ALERT_COOLDOWN_MINUTES`   | `60`                       | A firing alert is repeated at most this often                                                                                                                                                |

### Read by tooling, not by the application

| Variable                                               | Read by                        | Description                                                                                                                                                          |
| ------------------------------------------------------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TEST_DATABASE_URL`, `TEST_REDIS_URL`                  | the integration/E2E test setup | Dedicated test targets; see [TESTING.md](TESTING.md)                                                                                                                 |
| `POSTGRES_PORT`, `REDIS_PORT`                          | `docker-compose.yml`           | Host ports for the Compose services                                                                                                                                  |
| \1                                                     |
| `PRISMA_ENGINES_MIRROR`, `PRISMA_SCHEMA_ENGINE_BINARY` | Prisma CLI                     | Optional: where the CLI gets its schema engine, for the authoring commands that need it (`db:migrate`, `migrate diff`). Not needed to install, migrate, run or test. |

### Reserved, not implemented

`.env.example` lists `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, `SENDGRID_API_KEY` and `PIPEDRIVE_API_TOKEN` for providers that might be added later (`docs/next-steps.md` §3.5). The application does not read them today.

## Configuration files

| File                  | Purpose                                                                                                | Validated by                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `config/scoring.json` | Rules, tier thresholds, disqualifiers, free-email domains                                              | `src/qualification/rules.ts` (at worker startup)                                                                  |
| `config/contact.json` | Channel plan per tier, quiet hours, follow-up sequence per tier, opt-out keywords, rep alert templates | `src/contact/config.ts`. The worker also checks that every template and sequence it names exists in the database. |
| `config/crm.json`     | Lead status → CRM stage fields, owners, CRM → LeadFlow rules                                           | `src/crm/config.ts`                                                                                               |

Templates and sequences live in the database (`npm run db:seed` creates the defaults from `prisma/defaults.ts`).
