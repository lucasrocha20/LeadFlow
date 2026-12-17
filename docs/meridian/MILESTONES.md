# Milestones

Where LeadFlow stands, and what comes next. "Done" means implemented **and** verified by the tests or the reports linked; nothing here is a projection.

## Completed

### Product build (`.claude/PLAN.md`, September 2026)

| #   | Milestone                                                                                           | Status                                                                          | Evidence                                                                    |
| --- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 0   | Project setup: TypeScript/ESM, Fastify, Prisma, BullMQ, Zod config, CI                              | ✅ 2026-09-22                                                                   | CI workflow, `test/health.test.ts`, `test/config.test.ts`                   |
| 1   | Automatic capture: website and Typeform webhooks, normalization, dedupe/merge, consent              | ✅ 2026-09-23                                                                   | `test/webhooks.test.ts`, `test/db/capture.test.ts`                          |
| 2   | Qualification: JSON rule engine, tiers, disqualifiers                                               | ✅ 2026-09-23 (the LLM pass: OUT OF SCOPE FOR MERIDIAN, not built)              | `test/scoring-*.test.ts`, `test/db/qualify.test.ts`                         |
| 3   | Immediate contact: channel plan per tier, quiet hours, WhatsApp/Resend/dry-run adapters, rep alerts | ✅ 2026-09-23 (dry-run verified; real providers untested against live accounts) | `test/db/contact.test.ts`, `test/message-adapters.test.ts`                  |
| 4   | Follow-up: sequences as data, enrollments, replies, opt-out, unsubscribe                            | ✅ 2026-09-23                                                                   | `test/db/followup.test.ts`, `test/reply-*.test.ts`                          |
| 5   | CRM: pull-based HubSpot sync, dead letters, HubSpot → LeadFlow webhook                              | ✅ 2026-09-23 (no live HubSpot portal)                                          | `test/db/crm.test.ts`, `test/hubspot.test.ts`                               |
| 6   | Operations: admin API, metrics, alerts, Bull Board                                                  | ✅ 2026-09-23                                                                   | `test/admin-routes.test.ts`, `test/db/admin.test.ts`, `test/alerts.test.ts` |
| 7   | Hardening: rate limiting, consent ledger, erasure, retention, E2E test, Docker                      | ✅ 2026-09-23 (pilot steps pending: needs hosting)                              | `test/db/privacy.test.ts`, `test/e2e/e2e.test.ts`, `docs/deploy.md`         |

### Engineering readiness (`.claude/MERIDIAN_READINESS.md`, December 2026)

| #   | Milestone                                                                                                         | Status        | Evidence                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------- |
| R0  | Baseline audit                                                                                                    | ✅ 2026-12-17 | [BASELINE_AUDIT.md](BASELINE_AUDIT.md)                            |
| R1  | Native PostgreSQL/Redis, no Docker needed; actionable startup errors; bounded graceful shutdown; `npm run doctor` | ✅ 2026-12-17 | [NATIVE_SETUP.md](NATIVE_SETUP.md), `test/startup.test.ts`        |
| R2  | Offline integrations: deterministic dry-run with recording and simulated failures; `OFFLINE_MODE` guard           | ✅ 2026-12-17 | [DRY_RUN_MODE.md](DRY_RUN_MODE.md), `test/dry-run.test.ts`        |
| R3  | Test infrastructure: unit / integration / E2E projects; guarded, self-seeding test databases                      | ✅ 2026-12-17 | [TESTING.md](TESTING.md), `test/test-guard.test.ts`               |
| R4  | End-to-end validation: the 14-step workflow, duplicates, concurrency, failures, worker crashes                    | ✅ 2026-12-17 | [END_TO_END_VALIDATION.md](END_TO_END_VALIDATION.md)              |
| R5  | Security and data-safety audit: log redaction, generic 5xx, headers, dependency fixes, synthetic test data        | ✅ 2026-12-17 | [SECURITY_AUDIT.md](SECURITY_AUDIT.md), `test/log-safety.test.ts` |
| R6  | Documentation and developer experience                                                                            | ✅ 2026-12-17 | README, this folder                                               |

Test suite at the end of R6: 315 unit, 91 integration and 15 E2E tests.

## Planned

The Meridian milestone plan is in `.claude/PLAN.md` ("Meridian scope"). It has eight areas, each with what's implemented, what's planned and measurable acceptance criteria: reliable ingestion, idempotent processing, queue and worker orchestration, retry and failure management, dead-letter handling, worker recovery, reconciliation, and audit history and observability. The items below are the detailed backlog behind it.

The first five are detailed, with scope, validation strategy and definition of done, in [PROJECT_PROPOSAL.md](PROJECT_PROPOSAL.md#initial-milestones).

Ordered by what would bite first in real use. Sizes are rough (S ≈ a day, M ≈ a few days). The item numbers refer to `docs/next-steps.md`, which has the design notes.

| Milestone                                                              | Objective                                                                                                                | Done when                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Exactly-once sends** (2.2, M)                                        | Close the at-least-once window characterized in R4: a provider accepted a message, then the event write failed           | A send-intent marker is written before the provider call, and a retry that finds a marker without an outcome records `message_failed` (`unknown_delivery`) instead of re-sending. The R4 characterization test is updated to expect one provider call.   |
| **Recover stranded leads** (2.1, S–M)                                  | Rebuild `lead.captured`/`lead.qualified` work lost with Redis, as is already done for follow-ups and CRM                 | A periodic `reconcileStuckLeads` re-enqueues captured-but-unscored and qualified-but-uncontacted leads, using the original job ids. An E2E test flushes Redis mid-pipeline and the lead still gets contacted exactly once. A "stuck leads" alert exists. |
| **WhatsApp delivery statuses** (2.3, M)                                | Make asynchronous delivery failures visible                                                                              | `statuses` webhooks are parsed into `message_delivered`/`message_read`/`message_failed` events (enum additions in their own migration) and shown in the CRM feed and metrics. Covered by fixture tests.                                                  |
| **CRM duplicate-proof notes and a shared throttle** (2.5, 2.6, S each) | No duplicate notes after a crash, and the HubSpot limit is respected across worker processes                             | A note carries the `LeadEvent` id and is searched for before creation on retry. The CRM rate limit is a BullMQ queue-level limiter, shared through Redis. Both are integration-tested with the dry-run CRM's simulated rate limit.                       |
| **Sequence edge cases** (2.4, S each)                                  | Re-qualification to a higher tier, re-submission by an `unresponsive` lead, paused enrollments with quiet-hours messages | Each case has a decided behavior and an integration test                                                                                                                                                                                                 |
| **Admin access per user** (4.2, M)                                     | Replace the single shared token                                                                                          | Per-user credentials (or SSO), an audit log of admin actions, and an optional read-only Bull Board (SECURITY_AUDIT.md)                                                                                                                                   |
| **Observability** (4.3, M)                                             | Metrics and traces beyond logs                                                                                           | Prometheus-style metrics (queue depth, job durations, failures) and an export of request/job correlation ids; a dashboard runs locally in development                                                                                                    |
| **Load test** (4.6, S)                                                 | Replace "not measured" with numbers                                                                                      | A reproducible offline load test (dry-run providers, local services) reports throughput and latency per stage on a stated machine, and the results are written down. No performance claims until then.                                                   |
| **Template and sequence management** (3.1, M)                          | Change copy and cadence without SQL                                                                                      | Admin endpoints with validation (variables, channel), and tests                                                                                                                                                                                          |

### Out of scope for this effort

- **LLM-assisted qualification** (`docs/next-steps.md` §3.4): **OUT OF SCOPE FOR MERIDIAN.** Not implemented and not planned; scoring stays rule-based and explainable.
- **Multi-tenancy, splitting the worker, event sourcing, microservices** (§5): only with a concrete need.
