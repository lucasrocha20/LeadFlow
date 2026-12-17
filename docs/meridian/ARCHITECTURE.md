# Architecture

LeadFlow is an event-driven backend that takes a lead from a form submission to first contact, follow-up and CRM, with no manual work. It's a single TypeScript codebase that runs as two processes, the **API** and the **worker**. They share **PostgreSQL** (state and audit trail) and **Redis** (BullMQ job queues).

## Processes

```
                ┌──────────────────────────── API process (src/server.ts) ────────────────────────────┐
 form / reply ─▶│ Fastify (src/app.ts)                                                                 │
 CRM webhooks   │  POST /webhooks/forms/:provider     captureLead ─┐                                    │
 admin, health  │  POST /webhooks/replies/:provider   handleInbound│   GET|POST /unsubscribe            │
                │  POST /webhooks/crm/hubspot         /admin/api/*, /admin/queues (Bull Board)          │
                │  GET  /health, /health/ready                     │                                    │
                └──────────────────────────────────────────────────┼────────────────────────────────────┘
                                 Prisma (pg) │                     │ BullMQ enqueue (job id = event id)
                                             ▼                     ▼
                                       PostgreSQL ◀──────────▶  Redis
                                             ▲                     │ BullMQ workers
                ┌────────────────────────────┴──── Worker process (src/worker.ts → src/pipeline.ts) ─────┐
                │ lead.captured ─▶ lead.qualified ─▶ message.send ◀─▶ followup.step      crm.sync          │
                │  (qualify)       (plan contact)    (send)           (run step)        (push to CRM)      │
                │ periodic: reconcile follow-ups (10 min) · CRM sweep (30 s) · alerts (1 min) · retention (1 h) │
                └───────────────────────────────────────────┬─────────────────────────────────────────────┘
                                                            ▼ provider adapters (dry-run by default)
                                              WhatsApp Cloud API · Resend · HubSpot · alert webhook
```

- **API:** stateless request handling. It validates and authenticates input, writes to Postgres, and enqueues jobs. It never calls a messaging provider. The one exception to "no outbound calls" is erasure, which deletes the CRM contact. `createApi()` (`src/api.ts`) wires the real dependencies; `buildApp(deps)` (`src/app.ts`) takes them as arguments, which is how unit tests run the HTTP layer with fakes.
- **Worker:** one BullMQ worker per queue, plus periodic tasks. `startPipeline()` (`src/pipeline.ts`) wires them. At startup the worker refuses to run unless Postgres and Redis answer and the templates and sequences named in `config/contact.json` exist (`src/startup.ts`).
- **Scaling model:** several API and worker processes can run side by side, since all coordination goes through Postgres (row locks, unique keys) and Redis (BullMQ job ids, locks). Correctness with two competing workers is tested (`test/e2e/resilience.test.ts`); throughput has not been measured.

## The pipeline

| Stage               | Trigger                                              | Handler                                                                                                                     | Writes (event, dedupe key)                                                                                                                                                                    | Next                                     |
| ------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| **Capture**         | `POST /webhooks/forms/:provider`                     | `FormAdapter.verify` + `normalize`, then `captureLead` (`src/capture/`)                                                     | `Lead` (new or merged), consent records, `captured` (`<source>:<externalId>`)                                                                                                                 | `lead.captured`                          |
| **Qualification**   | `lead.captured` job                                  | `qualifyLead` (`src/qualification/`): locks the lead, scores it with the JSON rules                                         | `scored` (`scored:<captured event id>`); lead tier and status                                                                                                                                 | `lead.qualified` (if not disqualified)   |
| **First contact**   | `lead.qualified` job                                 | `planFirstContact` (`src/contact/`): channels per tier, quiet-hours delay, rep alert                                        | none (planning only)                                                                                                                                                                          | one `message.send` per message           |
| **Send**            | `message.send` job                                   | `sendMessage`: re-checks eligibility, renders the template, calls the channel adapter                                       | `message_sent` / `rep_notified` (`first-contact:<lead>:<channel>`, `follow-up:<enrollment>:<step>`, `rep-alert:<lead>`…) or `message_failed`; on the first contact, `enrolled` + `Enrollment` | `followup.step` (delayed)                |
| **Follow-up**       | `followup.step` job (delayed to `nextRunAt`)         | `runStep` (`src/followup/`): locks the enrollment, stops if the lead isn't contactable, queues the step's message, advances | `Enrollment` progress; `sequence_completed` + status `unresponsive` after the last step                                                                                                       | `message.send`, the next `followup.step` |
| **Reply / opt-out** | `POST /webhooks/replies/:provider`, unsubscribe link | `handleInbound` / `createOptOut` (`src/inbound/`)                                                                           | `reply_received` (`reply:<channel>:<provider message id>`), `sequence_stopped`, status `engaged`; or `opted_out` with consent withdrawn                                                       | rep alert (`message.send`)               |
| **CRM sync**        | CRM sweep every 30 s → `crm.sync` job per lead       | `syncLead` (`src/crm/`): upserts the contact, sets the stage, pushes every event past the lead's cursor as an activity      | `crm_synced`; `crmSyncedThrough` cursor                                                                                                                                                       | —                                        |

Lead status moves through `new → qualified → contacted → engaged | unresponsive`, with `disqualified`, `do_not_contact` (opt-out) and `converted` (from the CRM) as outcomes. The E2E workflow test asserts a complete run of these transitions and the resulting event order ([END_TO_END_VALIDATION.md](END_TO_END_VALIDATION.md)).

## Data model (`prisma/schema.prisma`)

| Model                                  | Role                                                                                                                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Lead`                                 | The person: normalized contact data, score and tier, status, consent flags, CRM id and sync cursor                                                                                                                                         |
| `LeadEvent`                            | **Append-only audit trail.** One row per thing that happened, with an optional unique `dedupeKey`. It is the source for the timeline, the metrics and the CRM activity feed, and is never updated (only deleted with the lead on erasure). |
| `Template`, `Sequence`, `SequenceStep` | Message templates and follow-up sequences, stored as data (seeded from `prisma/defaults.ts`)                                                                                                                                               |
| `Enrollment`                           | A lead's progress in a sequence; `nextRunAt` is the persisted schedule                                                                                                                                                                     |
| `ConsentRecord`                        | Consent ledger: purpose, granted or withdrawn, source, evidence                                                                                                                                                                            |
| `Suppression`                          | SHA-256 hashes of addresses that must never be contacted                                                                                                                                                                                   |
| `Erasure`                              | Erasure log without personal data                                                                                                                                                                                                          |

## Reliability model

**Idempotency by construction.** Each stage derives a dedupe key from its input, writes its event under a unique constraint, and enqueues the next job **with the event id as the job id**. This gives:

- **Duplicate webhooks:** the second capture hits the unique key and returns the existing lead (`duplicate: true`). Advisory locks on the email and phone serialize concurrent captures of the same person.
- **Redelivered jobs:** a handler finds its event already written and does nothing. A send checks for `message_sent` _before_ calling the provider.
- **A crash between commit and enqueue:** the retry (or the provider's webhook retry) re-enqueues the same job id. This is a no-op if the job already exists.

**Retries.** BullMQ with exponential backoff:

| Queues                                      | Attempts            | First backoff |
| ------------------------------------------- | ------------------- | ------------- |
| Default (capture, qualification, follow-up) | 5                   | 1 s           |
| `message.send`                              | 6                   | 5 s           |
| `crm.sync`                                  | 8 (~4 h of retries) | 30 s          |

Adapters classify failures: `PermanentSendError` and `CrmPermanentError` skip the remaining attempts, and `CrmRateLimitError` pauses the CRM queue instead of failing. A message that fails for good is recorded as `message_failed`. A CRM sync that fails for good is dead-lettered (`crm.sync.dead` plus `crmSyncFailedAt`), and `npm run crm:requeue` sends it again.

\1 Leads stranded _before_ follow-up (captured but never scored, qualified but never contacted, older than 10 minutes) are found in PostgreSQL by `src/reconcileLeads.ts` and re-enqueued under their original job ids, at startup and every 10 minutes (`test/e2e/reconciliation.test.ts`).

**Worker crashes.** A job interrupted by a crash keeps its BullMQ lock until it expires. Another worker's stalled-job check then hands it back (about 60 s with the default 30 s lock and check interval, as measured). On SIGTERM, workers finish in-flight jobs before exiting, bounded by `SHUTDOWN_TIMEOUT_MS`.

**Known gaps** (documented and tested where possible; see `docs/next-steps.md`):

- **At-least-once provider delivery:** a failure after a provider accepted a message, but before the event is written, makes the retry call the provider again (§2.2).
- **The same window for CRM notes** (§2.5).
- ~~`lead.captured` and `lead.qualified` jobs lost together with Redis are not rebuilt~~: fixed. `src/reconcileLeads.ts` re-enqueues stranded leads at startup and every 10 minutes (see "Schedules survive Redis").

## Integrations

Every external system sits behind an interface: `FormAdapter`, `ReplyAdapter`, `MessageAdapter` and `CrmAdapter`. Real adapters take `fetch` as a parameter (their requests are unit-tested offline). The factories build a real adapter only when its provider is selected explicitly. Every integration has a deterministic dry-run implementation that records each call and can simulate failures, latency and rate limits. `OFFLINE_MODE` makes it impossible to reach a real one. See [DRY_RUN_MODE.md](DRY_RUN_MODE.md).

## Configuration as data

Scoring rules (`config/scoring.json`), the channel plan, quiet hours and sequence per tier (`config/contact.json`), CRM stage mapping (`config/crm.json`), message templates and sequences (database) all change without code changes. Settings come from the environment, validated at startup; see [ENVIRONMENT.md](ENVIRONMENT.md).

## Security and privacy

- **Webhooks:** authenticated by provider signature or shared secret, checked in constant time against the raw body.
- **Admin:** routes need `ADMIN_TOKEN`.
- **Abuse limits:** a per-IP rate limit, and a 1 MiB body limit.
- **Leak prevention:** URLs are logged without query-string values, address fields are censored in logs, 5xx responses are generic, and baseline headers go on every response.
- **Personal data:** consent ledger, suppression list, erasure (LeadFlow and CRM) and opt-in retention.

See [SECURITY_AUDIT.md](SECURITY_AUDIT.md).

## Observability

- **Logs:** structured pino logs (JSON in production).
- **Health:** `/health` (liveness) and `/health/ready` (Postgres and Redis).
- **Admin API:** lead timelines, queue stats, metrics computed from `LeadEvent` (time to first contact, reply rate per step, conversion, send failures) and active alerts.
- **Bull Board** at `/admin/queues`.
- **Alerts** (queue backlog or wait, send failures, parked CRM syncs), evaluated every minute with a Redis-backed cooldown, and posted to a Slack-compatible webhook when one is configured.

## Testing architecture

| Layer                    | Runs                                        | Proves                                                                                                                 |
| ------------------------ | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Unit (`test/*.test.ts`)  | Anywhere, no services                       | Rules, normalization, templates, adapters' requests (injected `fetch`), HTTP routes via `app.inject()`, config, guards |
| Integration (`test/db/`) | Postgres + Redis, guarded `*_test` database | Each stage against the real database and BullMQ                                                                        |
| End-to-end (`test/e2e/`) | Same                                        | The real API and pipeline: the full workflow, duplicates, concurrency, failures, worker crashes                        |

See [TESTING.md](TESTING.md).

## Repository map

```
src/
  server.ts, worker.ts   entry points (config, connections, signals)
  api.ts, pipeline.ts    wiring for the API and the worker
  app.ts                 Fastify app: rate limit, headers, error handler, routes
  config.ts, logger.ts, db.ts, queue.ts, startup.ts
  capture/ qualification/ contact/ followup/ inbound/ crm/ admin/ privacy/   one folder per stage
  dryRun/                failure simulation, call recording, offline guard
  routes/                HTTP routes
config/                  scoring.json · contact.json · crm.json
prisma/                  schema, migrations, default templates/sequences, seed
scripts/                 doctor.ts (setup check) · crm-requeue.ts
test/                    unit · db/ (integration) · e2e/ · setup/ (test guard) · fixtures/
docs/                    deploy.md · next-steps.md · meridian/ (setup, testing, audits, reference)
```
