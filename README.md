# LeadFlow

**Automated lead follow-up: capture, qualification, immediate contact, scheduled follow-up and CRM sync, with no manual work.**

LeadFlow captures leads from web forms, scores them against configurable rules, contacts them right away over WhatsApp and email, follows up on a schedule until they reply, and keeps HubSpot up to date. Every step is written to an append-only audit trail, and every stage is idempotent: duplicate webhooks and redelivered jobs don't create duplicate leads or messages (the one remaining crash window is documented in [ARCHITECTURE.md](docs/meridian/ARCHITECTURE.md#reliability-model)).

**Why.** Leads go cold in minutes, while manual follow-up takes hours and stops after a try or two. LeadFlow answers every lead immediately on the right channel, keeps following up until the lead replies or opts out, respects consent and quiet hours, and gives sales a CRM timeline of everything that happened. Nobody has to copy data between tools.

```
form webhook ─▶ capture ─▶ qualification ─▶ first contact ─▶ follow-up sequence ─▶ CRM sync
                 (dedupe)    (hot/warm/cold)   (WhatsApp/email)   (stops on reply or opt-out)
```

![Node](https://img.shields.io/badge/Node-22-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Fastify](https://img.shields.io/badge/Fastify-5-000000?logo=fastify)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Prisma%207-4169E1?logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-BullMQ-DC382D?logo=redis&logoColor=white)
![Tests](https://img.shields.io/badge/tests-400%2B-brightgreen)

---

## Screenshots

**A lead going through the pipeline.** One form POST is captured, scored as `hot` (100 points), and gets its first contact planned. Email goes out immediately. WhatsApp is held until quiet hours end (`delayMs`).

![Capture, scoring and first contact](docs/screenshots/terminal-capture.png)

**Queue dashboard (Bull Board at `/admin/queues`).** Every pipeline stage is its own BullMQ queue. Delayed jobs are scheduled follow-ups and messages waiting out quiet hours.

![Bull Board overview](docs/screenshots/bull-board-overview.png)

**Job details.** Job ids come from the stage's dedupe key, which is what makes re-enqueueing safe.

![message.send jobs](docs/screenshots/bull-board-message-send.png)

**Lead timeline (admin API).** The audit trail for one lead: captured → scored (with the rules that matched) → enrolled in a follow-up sequence → message sent → synced to the CRM.

![Lead timeline](docs/screenshots/terminal-lead-timeline.png)

**Leads and funnel metrics.** A hot, a warm, a cold and a spam lead. The warm lead replied, which stopped its sequence and moved it to `engaged`. Metrics show time to first contact, reply rate per touch and conversion.

![Leads and metrics](docs/screenshots/terminal-metrics.png)

> Screenshots come from a local run in `dry-run` mode, where messages and CRM calls are recorded instead of sent.

---

## Features

### Capture

- Webhook endpoint per form provider (`POST /webhooks/forms/:provider`). Website forms (shared secret) and **Typeform** (HMAC signature, checked against the raw request bytes).
- Normalization: E.164 phone numbers, lowercase emails, name splitting, UTM parameters, timezone.
- **Deduplication and merging**: retries of the same submission are ignored, and a returning person (same email or phone) is merged into the existing lead.

### Qualification

- A **rule engine driven by JSON** (`config/scoring.json`): points per rule, `hot`/`warm`/`cold` thresholds, and disqualifiers (no consent, disposable email domain, spam content…).
- Nested `any`/`all` conditions and operators (`eq`, `in`, `gte`, `exists`, `matches`…). Scoring changes need no code.
- Every rule in the shipped config is covered by a test, and a test enforces that.

### First contact and follow-up

- Channel strategy per tier (`config/contact.json`). For example, hot leads get WhatsApp + email and a sales rep alert.
- **Quiet hours** per lead timezone for WhatsApp/SMS.
- Templates and follow-up sequences are **stored in the database** (hot: 1h / 1d / 3d, warm: 1d / 3d / 7d, cold: 3d / 7d / 14d).
- Adapters: **WhatsApp Cloud API**, **Resend** (email), plus `dry-run` for development. Permanent failures and retryable failures are handled separately.

### Replies and opt-out

- Inbound WhatsApp (Meta webhook, signature verified) and inbound email.
- A reply **stops the sequence**, marks the lead `engaged` and alerts the rep.
- Opt-out keywords (`STOP`, `SAIR`, `CANCELAR`…) and a signed one-click **unsubscribe link**.

### CRM sync (HubSpot)

- Pull-based sync: pushes the contact, maps the lifecycle stage and logs each event as a CRM activity.
- Cursor-based: each event is pushed once (a crash in the middle of a sync can repeat a note; see `docs/next-steps.md` §2.5). Handles CRM rate limits (queue-wide backoff) and has a **dead-letter queue** plus a requeue command.
- HubSpot → LeadFlow webhooks (for example, a contact moved to the `customer` lifecycle stage converts the lead).

### Operations

- **Admin API** (`/admin/api`): leads (keyset pagination), lead timeline, pause/resume sequences, queue stats, retry failed jobs, CRM requeue.
- **Metrics**: time to first contact (median/p90), reply rate per sequence step, conversion by source and tier, send failure rates.
- **Alerts** for queue backlog, long-waiting jobs, send failures and parked CRM syncs, posted to a Slack-compatible webhook, with a Redis-backed cooldown so several workers notify only once.
- **Bull Board** queue UI behind the admin token.
- **Workflow inspection** (`/admin/api/workflows`): runs by type, state, lead or correlation id; each run with its steps and every attempt (worker, duration, outcome, retry time, provider metadata); scheduler, worker, retry and failure metrics; recovery status; cancel, pause, resume and retry.
- **`npm run doctor`** checks a machine's setup (config, Postgres migrated and seeded, Redis, which providers would go online).

### Offline development and testing

- Every integration has a deterministic **dry-run** provider that records each call and can simulate temporary/permanent failures, rate limits and latency. See [DRY_RUN_MODE.md](docs/meridian/DRY_RUN_MODE.md).
- **`OFFLINE_MODE=true`** refuses real providers and blocks any non-loopback request, so a local run can't reach the internet.
- Unit, integration and end-to-end test suites. The last two run only against a dedicated, guarded `*_test` database.

### Privacy and hardening (LGPD/GDPR)

- **Consent ledger**: each capture records which purposes were granted, with evidence (text shown, IP, page URL).
- **Suppression list** of hashed addresses that must never be contacted again, checked on every capture.
- **Right to access / erasure** endpoints, plus automatic **data retention** that erases inactive leads.
- Per-IP **rate limiting** (Redis-backed, fails open), `trust proxy` configuration, readiness checks.
- Tokens and query strings are kept out of logs, server errors are answered generically, and baseline security headers are set ([SECURITY_AUDIT.md](docs/meridian/SECURITY_AUDIT.md)).

---

## Architecture

```
                 ┌────────────────────────── API (Fastify) ──────────────────────────┐
 Form/Typeform ─▶│ /webhooks/forms    /webhooks/replies    /unsubscribe    /admin/*  │
 WhatsApp/email ▶│      │                    │                                       │
 HubSpot ───────▶│      ▼                    ▼                                       │
                 │  captureLead         handleInbound  ──▶ PostgreSQL (Prisma)       │
                 └──────┬────────────────────────────────────────▲────────────────────┘
                        │ enqueue (job id = event id)            │
                        ▼                                        │
                 ┌──────────── Redis / BullMQ ───────────┐       │
                 │ lead.captured → lead.qualified →      │       │
                 │ message.send ⇄ followup.step          │       │
                 │ crm.sync (→ crm.sync.dead)            │       │
                 └──────┬────────────────────────────────┘       │
                        ▼                                        │
                 ┌──────────── Worker ───────────────────┐       │
                 │ qualifyLead · planFirstContact ·      │───────┘
                 │ sendMessage · runStep · syncLead      │──▶ WhatsApp / Resend / HubSpot
                 │ + reconcile, CRM sweep, alerts,       │
                 │   retention (periodic)                │
                 └───────────────────────────────────────┘
```

More detail in [docs/meridian/ARCHITECTURE.md](docs/meridian/ARCHITECTURE.md).

**Durable workflow engine.** `src/workflow/` is a workflow engine built on PostgreSQL. Runs, steps and attempts are rows; workers claim due steps with `SKIP LOCKED` under fenced leases; retries back off; a transactional outbox sends BullMQ wake-ups, but BullMQ owns no state. A reaper recovers crashed or hung workers. With `WORKFLOW_ENGINE=engine`, captures, sends, follow-ups and CRM syncs run as workflows (`src/flows/`). Capture and its run commit in one transaction, and every attempt is inspectable through the admin API. The default (`legacy`) keeps the BullMQ pipeline shown above; every worker runs both, so switching is safe in either direction. See [leadflow-integration.md](docs/architecture/leadflow-integration.md) and [operations.md](docs/architecture/operations.md).

Design choices worth highlighting:

- **Idempotency everywhere.** Each stage writes a `LeadEvent` with a unique `dedupeKey` derived from its input and enqueues the next job using the event id as the job id. A crash between "write" and "enqueue" is fixed by a plain retry, with no duplicates (tested in `test/e2e/resilience.test.ts`).
- **Append-only audit trail.** `LeadEvent` is the single source for the timeline, the metrics and the CRM activity feed.
- **Testable by construction.** `buildApp(deps)` takes every dependency as an argument, and adapters take `fetch` as a parameter. Unit tests run with fakes and no network. A separate DB suite runs the real pipeline end to end on isolated queues.
- **Configuration as data.** Scoring rules, channel strategy, quiet hours, CRM stage mapping, templates and sequences can all change without a deploy.

**Stack:** TypeScript (ESM, strict) · Node 22 · Fastify 5 · PostgreSQL + Prisma 7 · Redis + BullMQ · Zod 4 · Vitest · GitHub Actions · Docker (optional, for local services and deployment images).

---

## Getting started

### Prerequisites

- **Node.js 22** and npm
- **PostgreSQL** and **Redis**, either installed on the machine or from Docker Compose
- No internet access is needed after `npm ci`, which works from an npm mirror or the local npm cache alone: Prisma's binary download server isn't needed ([OFFLINE_INSTALL.md](docs/meridian/OFFLINE_INSTALL.md)). No accounts or credentials are needed: every provider defaults to dry-run.

Full requirements and every setting: [docs/meridian/ENVIRONMENT.md](docs/meridian/ENVIRONMENT.md).

### 1. Install and start the infrastructure

```bash
git clone https://github.com/lucasrocha20/LeadFlow.git
cd LeadFlow
npm ci
cp .env.example .env
```

Then start PostgreSQL and Redis in one of two ways:

- **Natively (no Docker).** Install and start both services, then create the database:

  ```bash
  sudo -u postgres psql -c "CREATE ROLE leadflow WITH LOGIN CREATEDB;"
  sudo -u postgres createdb -O leadflow leadflow
  sudo -u postgres createdb -O leadflow leadflow_test   # for the integration/E2E tests
  ```

  The defaults in `.env` already point at `localhost:5432` and `localhost:6379`, without a password; if your PostgreSQL requires one over TCP, see the native setup guide. Step-by-step instructions, including installing the services: [docs/meridian/NATIVE_SETUP.md](docs/meridian/NATIVE_SETUP.md).

- **With Docker (optional):**

  ```bash
  docker compose up -d --wait     # Postgres 17 + Redis 7 on 127.0.0.1
  docker compose exec postgres createdb -U leadflow leadflow_test   # for the integration/E2E tests
  ```

> If ports 5432/6379/3000 are already taken, change `PORT` and the ports in `DATABASE_URL`/`REDIS_URL`/`TEST_*` in `.env` (and `POSTGRES_PORT`/`REDIS_PORT` for Compose).

### 2. Enable the endpoints you want to try

Webhooks and the admin area are off until their secret is set. Edit `.env`:

```bash
FORM_WEBHOOK_SECRET=my-form-secret
REPLY_WEBHOOK_SECRET=my-reply-secret
# At least 24 characters; generate one with: openssl rand -hex 16
ADMIN_TOKEN=
```

Keep `MESSAGING_PROVIDER`, `EMAIL_PROVIDER` and `CRM_PROVIDER` on `dry-run` for now. Nothing is really sent:

- every message and CRM call is recorded to `var/dry-run.jsonl` (`tail -f` it) and summarized in the worker log;
- `OFFLINE_MODE=true` (the default in `.env.example`) guarantees nothing leaves the machine;
- `DRY_RUN_*_FAILURE` and `DRY_RUN_LATENCY_MS` simulate provider failures and slowness.

See [docs/meridian/DRY_RUN_MODE.md](docs/meridian/DRY_RUN_MODE.md).

### 3. Create the database and run

```bash
npm run db:setup      # apply migrations + seed default templates and follow-up sequences
npm run doctor        # checks config, Postgres (migrated, seeded), Redis and the providers

npm run dev           # terminal 1: API on http://localhost:3000
npm run dev:worker    # terminal 2: background worker
```

The API and the worker are independent processes: start, stop and scale them separately. Stop either with Ctrl+C (SIGINT) or SIGTERM: it finishes in-flight requests and jobs first, waiting at most `SHUTDOWN_TIMEOUT_MS`. To run the compiled build instead: `npm run build`, then `node --env-file=.env dist/server.js` and `node --env-file=.env dist/worker.js`. Under a process manager, start `node` directly like this (as the Docker image does) rather than through `npm run`: npm doesn't forward a signal sent only to itself, so the app would never see SIGTERM.

Check it: `curl localhost:3000/health/ready` → `{"status":"ok","checks":{"redis":"ok","database":"ok"}}`

---

## Try it: a hands-on walkthrough

These commands assume the secrets from step 2 and port 3000.

**1. Submit a hot lead**

```bash
curl -X POST localhost:3000/webhooks/forms/website \
  -H 'content-type: application/json' \
  -H 'x-webhook-secret: my-form-secret' \
  -d '{
    "submissionId": "demo-1",
    "name": "Ana Souza",
    "email": "ana@acme-demo.example",
    "company": "Acme",
    "consentEmail": true,
    "consentMessaging": true,
    "utm": { "source": "google", "medium": "cpc" },
    "fields": { "budget": "10k-50k", "company_size": "50-200" }
  }'
```

In the worker terminal you'll see `lead scored` (score 90, tier `hot`; add a `phone` with a Brazilian mobile number for 100 and a WhatsApp first contact too), `first contact planned`, and one `dry-run message` per message sent (the recipient masked). The rendered messages are in `var/dry-run.jsonl`. Send the same request again and the response says `"duplicate": true`.

**2. Try other profiles.** Change the payload to see qualification at work:

| Payload change                                                                | Result                           |
| ----------------------------------------------------------------------------- | -------------------------------- |
| `gmail.com` email, no phone, no `fields`                                      | `cold`: one email, slow sequence |
| `"fields": { "budget": "5k-10k" }` with a phone                               | `warm`                           |
| `mailinator.com` email, or `"consentEmail": false, "consentMessaging": false` | `disqualified`: never contacted  |

**3. Reply as the lead.** This stops the follow-up sequence and marks the lead `engaged`:

```bash
curl -X POST localhost:3000/webhooks/replies/email \
  -H 'content-type: application/json' \
  -H 'x-webhook-secret: my-reply-secret' \
  -d '{ "from": "Ana Souza <ana@acme-demo.example>", "text": "Sounds good, call me Thursday", "messageId": "<r1@mail>" }'
```

Reply with `"text": "STOP"` instead to see the opt-out: consent is withdrawn and the address is suppressed.

**4. Inspect it**

```bash
TOKEN=$(grep '^ADMIN_TOKEN=' .env | cut -d= -f2)
curl -u admin:$TOKEN localhost:3000/admin/api/leads             # list
curl -u admin:$TOKEN localhost:3000/admin/api/leads/<leadId>    # timeline + enrollments
curl -u admin:$TOKEN localhost:3000/admin/api/metrics           # funnel metrics
curl -u admin:$TOKEN localhost:3000/admin/api/queues            # queue stats
```

Open **http://localhost:3000/admin/queues** in a browser (any username, the token as password) for the Bull Board UI. The CRM sync runs every 30 seconds. Soon after that, the timeline shows a `crm_synced` event.

To browse the database directly: `npm run db:studio`.

---

## Testing for real (actual messages and CRM)

Once the dry run works, switch one provider at a time in `.env` and restart the API and worker. **Use your own email/phone as the lead.**

| What                          | Settings                                                                                     | Notes                                                                                                                                                              |
| ----------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Email** (Resend)            | `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM="You <you@your-verified-domain.com>"` | On the free tier without a verified domain, Resend only delivers to your own account email.                                                                        |
| **WhatsApp** (Meta Cloud API) | `MESSAGING_PROVIDER=whatsapp`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`           | Use the test number from Meta's developer dashboard and add your phone as a recipient. Business-initiated messages outside the 24h window need approved templates. |
| **Inbound WhatsApp replies**  | `WHATSAPP_APP_SECRET`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN`                                       | Expose the API with a tunnel (for example `ngrok http 3000`) and set the webhook URL to `https://<tunnel>/webhooks/replies/whatsapp`.                              |
| **Unsubscribe links**         | `PUBLIC_BASE_URL=https://<tunnel>`, `UNSUBSCRIBE_SECRET`                                     | Adds a working `{{unsubscribeUrl}}` to emails.                                                                                                                     |
| **HubSpot**                   | `CRM_PROVIDER=hubspot`, `HUBSPOT_ACCESS_TOKEN`                                               | Create a private app in a free/developer HubSpot account with `crm.objects.contacts.read/write`. Contacts show up with the stage and an activity per event.        |
| **Rep alerts**                | `SALES_ALERT_EMAIL=you@…`                                                                    | Hot leads and replies alert this address.                                                                                                                          |
| **Slack alerts**              | `ALERT_WEBHOOK_URL`                                                                          | Incoming-webhook URL.                                                                                                                                              |

Quiet hours (21:00–08:00, `America/Sao_Paulo` by default) delay WhatsApp messages. To test at night, send the lead's `"timezone"` as one where it's daytime, or edit `quietHours` in `config/contact.json`.

A realistic end-to-end check: submit a hot lead with your email and phone → receive the WhatsApp message and email → reply from your phone → the lead turns `engaged` in `/admin/api/leads`, the sequence stops, and the HubSpot contact shows the full activity history.

---

## Automated tests

```bash
npm test                  # unit tests: no database or network needed
npm run test:integration  # Postgres/Redis tests (needs TEST_DATABASE_URL and TEST_REDIS_URL)
npm run test:e2e          # full runs from form to CRM through the real API and worker
npm run test:db           # integration + e2e
npm run lint && npm run typecheck && npm run format:check
```

Integration and E2E tests only run against a dedicated `*_test` database and a separate Redis database, which their setup migrates and seeds; see [docs/meridian/TESTING.md](docs/meridian/TESTING.md). CI (GitHub Actions) runs lint, typecheck and unit tests, then the integration and E2E suites against real Postgres/Redis service containers with a schema drift check, then builds both Docker images.

### Troubleshooting

| Symptom                                                                                      | Fix                                                                                                                                                            |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker exits with `PostgreSQL check failed … server not reachable` (or Redis `ECONNREFUSED`) | The service isn't running, or the URL's host/port is wrong. The message names the variable and the target. Run `npm run doctor`.                               |
| `… database "leadflow" does not exist` / `password authentication failed`                    | Create the database or fix the credentials (see [NATIVE_SETUP.md](docs/meridian/NATIVE_SETUP.md#9-troubleshooting))                                            |
| Worker exits with `refers to templates or sequences that don't match the database`           | `npm run db:seed` (or `npm run db:setup`)                                                                                                                      |
| `pending migration(s)` / `relation … does not exist`                                         | `npm run db:setup`                                                                                                                                             |
| `Invalid environment configuration: …`                                                       | The named variable is missing or malformed; see [ENVIRONMENT.md](docs/meridian/ENVIRONMENT.md). `npm start` doesn't load `.env`; use `node --env-file=.env …`. |
| `Must be dry-run when OFFLINE_MODE=true`                                                     | Set `OFFLINE_MODE=false` to use a real provider                                                                                                                |
| `Refusing to run integration/E2E tests`                                                      | Set `TEST_DATABASE_URL` (name ending in `_test`) and `TEST_REDIS_URL` (another Redis database); see [TESTING.md](docs/meridian/TESTING.md)                     |
| `/health/ready` returns 503                                                                  | Postgres or Redis is down; the response says which                                                                                                             |
| A WhatsApp message is "delayed"                                                              | Quiet hours (21:00–08:00 in the lead's timezone; `config/contact.json`)                                                                                        |
| `EADDRINUSE`                                                                                 | Another program uses `PORT`; change it in `.env`                                                                                                               |
| BullMQ prints `Eviction policy is … It should be "noeviction"`                               | Set `maxmemory-policy noeviction` in Redis                                                                                                                     |

---

## Deployment

The Docker image has two targets: `runtime` (API by default, worker via `node dist/worker.js`) and `release` (migrations + seed, run before each deploy).

```bash
docker build --target runtime -t leadflow .
docker build --target release -t leadflow-release .
```

See [`docs/deploy.md`](docs/deploy.md) for the full runbook: environment, staging, privacy operations (LGPD/GDPR access, erasure, retention) and the pilot checklist.

## Project layout

```
src/
  server.ts · worker.ts  entry points (API, worker)
  api.ts · pipeline.ts   wiring for the API and the worker
  capture/        form adapters, normalization, dedupe
  qualification/  JSON rule engine and scoring job
  contact/        first-contact planning, sending, quiet hours, message adapters
  followup/       sequence enrollment and steps
  inbound/        replies, opt-out, unsubscribe
  crm/            HubSpot sync, activities, rate limiting
  admin/          admin API service, metrics, alerts
  privacy/        consent ledger, suppression, erasure
  workflow/       durable workflow engine: state machine, leases, retries, outbox, worker, metrics
  flows/          LeadFlow's processes as workflows (intake, send, follow-up, CRM sync)
  dryRun/         simulated providers: failures, recording, offline guard
  routes/         HTTP routes
config/           scoring.json · contact.json · crm.json
prisma/           schema, migrations, default templates/sequences, seed
scripts/          doctor.ts · crm-requeue.ts
test/             unit · db/ integration · e2e/ end-to-end · setup/ test-database guard
docs/             deploy.md · next-steps.md · meridian/ · architecture/ (below)
```

## Documentation

| Document                                                             | Contents                                                                                      |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [ARCHITECTURE.md](docs/meridian/ARCHITECTURE.md)                     | Processes, pipeline stages, data model, reliability model, integrations                       |
| [ENVIRONMENT.md](docs/meridian/ENVIRONMENT.md)                       | Requirements and every setting                                                                |
| [NATIVE_SETUP.md](docs/meridian/NATIVE_SETUP.md)                     | Running without Docker, with troubleshooting                                                  |
| [DRY_RUN_MODE.md](docs/meridian/DRY_RUN_MODE.md)                     | Offline mode, simulated providers, recordings                                                 |
| [OFFLINE_INSTALL.md](docs/meridian/OFFLINE_INSTALL.md)               | Installing and migrating without internet or Prisma's binary host; clean-install verification |
| [TESTING.md](docs/meridian/TESTING.md)                               | Test categories, test databases, adding tests                                                 |
| [END_TO_END_VALIDATION.md](docs/meridian/END_TO_END_VALIDATION.md)   | What the system was shown to do, with results                                                 |
| [SECURITY_AUDIT.md](docs/meridian/SECURITY_AUDIT.md)                 | Security and data-safety findings and fixes                                                   |
| [MILESTONES.md](docs/meridian/MILESTONES.md)                         | What's done and what's planned                                                                |
| [FINAL_READINESS_REPORT.md](docs/meridian/FINAL_READINESS_REPORT.md) | Final compatibility audit: Node 22, native services, offline                                  |
| [PROJECT_PROPOSAL.md](docs/meridian/PROJECT_PROPOSAL.md)             | What LeadFlow is and the next milestones                                                      |
| [deploy.md](docs/deploy.md) · [next-steps.md](docs/next-steps.md)    | Deployment runbook · detailed roadmap                                                         |

### Workflow engine

| Document                                                             | Contents                                                                          |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [workflow-engine.md](docs/architecture/workflow-engine.md)           | Design: execution model, leases, concurrency, scheduler, implementation status    |
| [state-machine.md](docs/architecture/state-machine.md)               | Run, step and attempt states and how transitions are enforced                     |
| [reliability.md](docs/architecture/reliability.md)                   | Retries, idempotency, outbox, guarantees, crash recovery mechanisms               |
| [leadflow-integration.md](docs/architecture/leadflow-integration.md) | LeadFlow's processes on the engine; `WORKFLOW_ENGINE`; coexistence with BullMQ    |
| [operations.md](docs/architecture/operations.md)                     | Operator guide: inspection endpoints, metrics, log events, runbooks, retention    |
| [execution-examples.md](docs/architecture/execution-examples.md)     | Diagrams and real output of a lead's runs                                         |
| [failure-testing.md](docs/architecture/failure-testing.md)           | Failure-injection tests and their results                                         |
| [limitations.md](docs/architecture/limitations.md)                   | Known limitations                                                                 |
| [final-report.md](docs/architecture/final-report.md)                 | Final validation: test results, failure injection, recovery, throughput, evidence |
| [adr/](docs/architecture/adr/README.md)                              | Architecture decision records 0001–0011                                           |

## License

MIT, see [LICENSE](LICENSE).
