# Project proposal

## Project Name

**LeadFlow — Event-Driven Lead Automation Platform**

## Project Description

LeadFlow is an existing, working backend that I designed and built, and that I own. It automates what a small sales team does by hand when a lead arrives: answer quickly, follow up persistently, and keep the CRM current. The project started in September 2026, and every capability below is implemented and covered by automated tests.

What it does today:

- **Capture:**
  - receives leads from website forms (shared secret) and Typeform (HMAC signature over the raw body);
  - normalizes them (E.164 phones, emails, names, UTM parameters, timezone);
  - merges a returning person into their existing lead;
  - records consent, with evidence, in a ledger.
- **Qualification:** scores each lead with a declarative JSON rule engine (8 scoring rules, 4 disqualifiers, nested `any`/`all` conditions) into `hot`, `warm`, `cold` or `disqualified`. Scoring changes need no code.
- **Immediate contact:**
  - sends the first WhatsApp and/or email message per tier, respecting quiet hours in the lead's timezone;
  - alerts a sales rep for hot leads.
- **Follow-up:** enrolls the lead in a sequence (stored as data) and runs each step on schedule. It stops when the lead replies, opts out by keyword or one-click unsubscribe, or the sequence ends (lead marked `unresponsive`).
- **CRM synchronization:** pull-based HubSpot sync of the contact, its lifecycle stage and a timeline note per event. It has rate-limit handling, a dead-letter queue with a requeue command, and a HubSpot → LeadFlow webhook.
- **Operations:**
  - admin API: leads, timelines, pause/resume, queue stats, retries, metrics, alerts;
  - Bull Board queue UI;
  - funnel metrics (time to first contact, reply rate per step, conversion, send failures);
  - alerts with a shared cooldown.
- **Privacy:** consent ledger, hashed suppression list, data-subject export and erasure (including in the CRM), and opt-in data retention.

It's written in TypeScript on Node.js 22, with Fastify 5, PostgreSQL through Prisma 7, and Redis with BullMQ. That's about 6,500 lines of application code and 8,500 lines of tests (421 tests). Before this proposal, I put the project through a structured readiness effort (`docs/meridian/`):

- it now runs without Docker, against locally installed PostgreSQL and Redis;
- every integration has a deterministic offline mode;
- tests run only against guarded test databases;
- the complete workflow was validated, including failures, concurrency and worker crashes;
- a security audit was done and its findings fixed.

The final check ran the whole suite on Node 22 with native services and no network access: 421/421 passed ([FINAL_READINESS_REPORT.md](FINAL_READINESS_REPORT.md)).

## Why This Project Matters

Speed and persistence decide whether an inbound lead turns into a conversation. Leads cool off quickly, and manual follow-up is slow, inconsistent, and usually stops after one or two attempts. Small teams also find compliance hard to get right: consent, opt-outs, quiet hours, erasure requests.

LeadFlow turns that into a reliable, auditable process. Every lead gets an immediate, relevant answer on a channel it agreed to, and persistent follow-up that stops the moment it replies or opts out. Every action is recorded and visible to sales in the CRM.

It's also a meaningful engineering subject. It's a real workflow with external side effects (messages to people), where correctness under retries, duplicates and crashes matters more than raw speed. That makes it a good vehicle for reliability engineering that can actually be measured.

## Technical Complexity

Everything below exists in the code today unless it is marked **(planned)**.

- **Event-driven architecture.** Each stage writes a `LeadEvent` to an append-only audit trail, and that event triggers the next stage through a queue. The audit trail is the single source for the lead timeline, the metrics and the CRM activity feed.
- **Asynchronous processing.** An HTTP API (Fastify) that only validates, persists and enqueues, and a separate worker process. The worker runs six BullMQ queues (capture → qualification → send ⇄ follow-up step, plus CRM sync and its dead-letter queue), and periodic reconcile, CRM sweep, alert and retention tasks.
- **Distributed job execution.** Several API and worker processes can run side by side. Coordination uses PostgreSQL row locks, advisory locks on contact keys, unique constraints, and BullMQ job ids and locks. Two independent worker sets processing 20 concurrent leads exactly once is a tested scenario. Throughput has not been measured yet **(planned: milestone 3)**.
- **Idempotency.** Every stage derives a dedupe key from its input and enqueues the next job with the event id as its job id. Duplicate webhooks, redelivered jobs, and a crash between commit and enqueue are all absorbed; each is covered by tests, including a burst of 10 identical concurrent webhooks. One documented window remains: a crash after a provider accepted a message but before the event was written leads to a second provider call. Closing it is **planned (milestone 1)**.
- **Reliability.**
  - Exponential-backoff retries with separate policies for messages and CRM.
  - Adapters distinguish permanent errors (no retry), retryable errors and rate limits (the whole queue pauses).
  - A dead-letter queue, and follow-up schedules persisted in PostgreSQL and rebuilt into Redis.
  - Graceful shutdown with a time limit, and stalled-job recovery after a worker crash (measured at about 60 s).
  - Startup checks that name the failing service and how to fix it.
- **Integration architecture.**
  - Every external system sits behind an interface (`FormAdapter`, `ReplyAdapter`, `MessageAdapter`, `CrmAdapter`), with real adapters for WhatsApp Cloud API, Resend and HubSpot.
  - Each has a deterministic dry-run twin that records every call and can simulate temporary and permanent failures, rate limits and latency.
  - `OFFLINE_MODE` makes reaching a real provider impossible, both at configuration time and at runtime.
- **Workflow orchestration.**
  - Per-tier channel plans with quiet-hours delays.
  - Sequences stored as data with persisted `nextRunAt` schedules, paused and resumed by operators.
  - Replies and opt-outs stopping sequences atomically; a send-time eligibility re-check, so queued messages respect the latest state.
- **Data consistency.**
  - Multi-step changes happen in single transactions with row locks (scoring, enrollment, replies, opt-out, erasure).
  - The CRM sync is cursor-based and lags slightly behind, so it never reads events that are still being committed.
  - Erasure deletes from the CRM first, so a failure never leaves the two systems inconsistent.
  - Tests inject a database failure in the middle of a transaction (rolled back completely) and a queue failure after commit (recovered by the retry).
- **Auditability.** Every lead has a complete, ordered event history with unique dedupe keys. Consent changes are recorded with evidence, and erasures are logged without personal data.
- **Testing and observability.**
  - Three test layers: unit (315, no services), integration (91, real PostgreSQL and Redis) and end-to-end (15, the real API and worker, including killed worker processes).
  - A guard keeps integration and end-to-end tests away from any non-test database.
  - Structured logs with secrets and personal data redacted, readiness checks, and queue and funnel metrics over the audit trail.
  - Prometheus-style metrics are **planned (milestone 5)**.

## What I Want to Build Next

I want to keep improving LeadFlow in small, verifiable steps, focused on reliability and operability. That's where its remaining weaknesses are, and it's work that can be measured:

1. **Exactly-once message delivery**, from LeadFlow's side, even when a crash lands between the provider's acceptance and the database write.
2. **Self-healing after Redis data loss**, extending the existing reconciliation to the capture and qualification stages, so no lead can be stranded.
3. **A reproducible offline benchmark**, so I can make performance statements backed by numbers instead of none at all.
4. **Delivery visibility**: WhatsApp delivery and read statuses as events, so asynchronous failures appear in the timeline, the CRM and the metrics.
5. **Production-grade observability**: queue and job metrics in Prometheus format, with correlation ids across the API and the worker.

Later, depending on what the first steps show: duplicate-proof CRM notes and a CRM rate limit shared by all workers; per-user admin access with an audit log; template and sequence management through the admin API.

AI or LLM-based features are **OUT OF SCOPE FOR MERIDIAN**. Qualification stays rule-based and explainable.

## Success Criteria

Each criterion can be checked by running a command or reading a committed report.

1. **No regression:** the full suite (unit, integration, end-to-end), lint, type checking and the production build pass on Node 22 against locally running PostgreSQL and Redis, without network access, after every milestone. The baseline is 421 tests.
2. **Exactly-once sends:** for a fault injected after the provider accepted a message, the provider is called exactly once across the retry. The existing characterization test, which today asserts two calls, is changed to assert one, and passes.
3. **Stranded-lead recovery:** after deleting all Redis data in the middle of the pipeline, every affected lead is contacted exactly once, within one reconciliation interval of the worker restarting. This is shown by an end-to-end test.
4. **Measured performance:** a single command runs the offline benchmark and writes a report with throughput and per-stage latency percentiles on a stated machine. The numbers are committed, and any performance statement in the docs cites them.
5. **Delivery statuses:** fixture-driven tests for `sent`/`delivered`/`read`/`failed` statuses produce the right events, CRM notes and metrics; duplicate status webhooks are idempotent.
6. **Observability:** a metrics endpoint exposes queue depth, job durations and failure counts, verified by a test that scrapes it during an end-to-end run.
7. **Safety maintained:** no new high or critical advisories in runtime dependencies, no secrets or personal data in logs (existing regression tests), and documentation updated with each milestone.

## Initial Milestones

The milestones are ordered and independent enough to ship one at a time. Each is at least three hours of engineering. My estimates, based on similar work already done in this codebase, are in parentheses. The project doesn't need to be finished within these milestones; they're the first steps of an ongoing effort.

### Milestone 1 — Exactly-once provider sends (about 6–8 hours)

- **Objective:** close the one remaining duplicate-send window. A crash after a provider accepted a message, but before `message_sent` was written, must not lead to a second provider call.
- **Technical scope:** `src/contact/sendMessage.ts`, a new `message_sending` intent event or marker (with a Prisma migration; enum additions go in their own migration), the metrics and CRM activity rendering of the new outcome, and the dry-run adapter.
- **Expected implementation:**
  - Write a send-intent record, keyed by the message's dedupe key, in its own transaction before calling the provider.
  - On retry, an intent without an outcome means the delivery state is unknown. Record `message_failed` with `reason: unknown_delivery` and alert, instead of sending blindly: a rare lost message is better than double-messaging a lead.
  - Keep Resend's idempotency key as a second line of defense.
- **Validation strategy:**
  - Update the characterization test in `test/e2e/resilience.test.ts` (today: two provider calls) to assert exactly one.
  - Add integration tests for: a crash before the intent, a crash after the intent but before the provider call, and a crash after the provider call.
  - Run the full suite offline.
- **Definition of done:** the new tests pass; the full suite is green; ARCHITECTURE.md's reliability model and END_TO_END_VALIDATION.md are updated; `docs/next-steps.md` §2.2 is closed.

### Milestone 2 — Recover leads stranded by Redis data loss (about 5–7 hours)

- **Objective:** no lead stays uncontacted because its `lead.captured` or `lead.qualified` job disappeared with Redis. Follow-ups and CRM syncs are already rebuilt from PostgreSQL.
- **Technical scope:** `src/pipeline.ts` (a new periodic task), a query module next to `findLeadsToSync`, `src/admin/alerts.ts` (a "stuck leads" alert).
- **Expected implementation:**
  - A `reconcileStuckLeads` task finds `captured` events older than N minutes with no `scored` event, and qualified leads with no first-contact event.
  - It re-enqueues them under their original job ids (event ids), so it's idempotent.
  - It runs at startup and periodically, and an alert reports leads stuck beyond a threshold.
- **Validation strategy:** an end-to-end test that captures leads, deletes the test Redis database mid-pipeline, restarts the worker, and asserts each lead is contacted exactly once. Integration tests cover the stuck-lead query (no false positives for disqualified or already-contacted leads).
- **Definition of done:** the tests pass; the alert appears in `/admin/api/alerts`; docs updated; `docs/next-steps.md` §2.1 closed.

### Milestone 3 — Reproducible offline benchmark (about 5–6 hours)

- **Objective:** replace "not measured" with numbers, without any external service.
- **Technical scope:** a new `scripts/benchmark.ts` and an `npm run benchmark` script, using dry-run providers (optionally with `DRY_RUN_LATENCY_MS`), local PostgreSQL and Redis, and the guarded test database.
- **Expected implementation:**
  - Submit N synthetic leads at a configurable rate through the real API, with one or more worker processes.
  - Derive per-stage latencies from `LeadEvent` timestamps: capture → scored → first contact.
  - Report throughput and p50/p90/p99 latencies, plus the machine description, as Markdown and JSON.
- **Validation strategy:** run it on the Meridian-like setup (Node 22, native services, offline) at two or three load levels and with one vs. two workers. Repeated runs must agree within a stated tolerance.
- **Definition of done:** the command is documented in TESTING.md; a results report is committed in `docs/meridian/`; MILESTONES.md links it; no other doc makes performance claims beyond it.

### Milestone 4 — WhatsApp delivery statuses (about 6–8 hours)

- **Objective:** make asynchronous delivery outcomes visible. Today a message rejected by WhatsApp after acceptance still shows as `message_sent`.
- **Technical scope:**
  - `src/inbound/adapters/whatsapp.ts` (parse `statuses`), `src/inbound/handleInbound.ts`;
  - new `LeadEventType` values in their own migration;
  - `src/crm/activity.ts` (`describeEvent`), `src/admin/metrics.ts`.
- **Expected implementation:**
  - Map each status to `message_delivered`, `message_read` or `message_failed`, matched to the original message by its provider id.
  - Dedupe by provider status id.
  - Count delivery and read rates in the metrics.
- **Validation strategy:** fixture-based unit tests for parsing; integration tests for the event writes and idempotency (the same status twice); an end-to-end test that drives a status webhook through the real API; checks of the CRM note text and the metrics.
- **Definition of done:** all tests pass offline; the README and ARCHITECTURE.md describe the statuses; `docs/next-steps.md` §2.3 is closed.

### Milestone 5 — Metrics endpoint and job correlation (about 5–7 hours)

- **Objective:** operational visibility beyond logs, for both processes.
- **Technical scope:** a metrics registry (one small, well-maintained dependency, or a minimal in-house text exporter), an admin-protected `/metrics` route on the API, a metrics port or route on the worker, and BullMQ worker event hooks.
- **Expected implementation:**
  - Counters and histograms for jobs (completed, failed, retried, duration per queue), queue depth gauges, and HTTP request durations by route.
  - A correlation id carried from the webhook request into the job data and logged by the worker.
- **Validation strategy:** a test scrapes the endpoints during an end-to-end run and asserts the expected series and value changes; a test checks that the correlation id appears in both processes' logs; the endpoint must require authentication.
- **Definition of done:** endpoints documented in ENVIRONMENT.md and ARCHITECTURE.md; tests pass; no personal data in any metric label (checked by a test).

---

This proposal describes an existing, functional, personally owned project and how I intend to keep improving it. It doesn't claim, and shouldn't be read as claiming, any approval or endorsement.
