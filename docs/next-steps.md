# Next steps

Phases 0–7 of `.claude/PLAN.md` are built: capture, qualification, first contact, follow-up, CRM sync, operations and hardening. Everything has been verified in `dry-run` mode and in CI. **Nothing has run against real providers or real leads yet.** This document lists what to do next, in priority order, based on a review of the code and the known limits recorded in the plan and in `docs/deploy.md`.

Each item says why it matters, where it lives in the code and roughly how big it is (S = under a day, M = a few days, L = a week or more).

---

## Stage 1: Get the pilot live (blocking)

The software is ready for a pilot. What's missing is decisions and infrastructure, not code.

| #   | Item                                                                                                                                                                                                                                                           | Why                                                                                                                                                                   | Size |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 1.1 | **Close the open decisions** in `PLAN.md`: hosting target, WhatsApp Cloud API vs. Twilio, which form source launches first, whether v1 needs a UI.                                                                                                             | Every item below depends on them.                                                                                                                                     | S    |
| 1.2 | **Provision staging** per `docs/deploy.md`: own Postgres/Redis/secrets, Meta test number, Resend staging domain, HubSpot developer test account.                                                                                                               | The WhatsApp, Resend and HubSpot adapters have only been tested against mocked `fetch`. Payload shapes, scopes and error codes need confirming against the real APIs. | M    |
| 1.3 | **Real-provider smoke tests in staging**: one lead per tier through the whole pipeline, a WhatsApp reply, an email reply, STOP, the unsubscribe link, a HubSpot stage change back into LeadFlow, an erasure with `deleteFromCrm`. Write down what was checked. | This is the "done when" for Phase 3 and Phase 5 that's still open.                                                                                                    | M    |
| 1.4 | **Replace the placeholder templates** created by `db:seed` with reviewed copy, and get the WhatsApp templates approved in Meta with matching `name` + `locale`.                                                                                                | The worker refuses to start on missing templates, but it can't tell whether the copy is good.                                                                         | S    |
| 1.5 | **Review the three config files with sales**: thresholds and rules in `config/scoring.json`, channels and quiet hours in `config/contact.json`, stages and owners in `config/crm.json` (`owners` is empty today, so no HubSpot owner is assigned).             | The scoring is a guess until it's checked against real leads.                                                                                                         | S    |
| 1.6 | **Production deploy and pilot** with one form source and one CRM pipeline, following the checklist in `docs/deploy.md`.                                                                                                                                        | Phase 7, steps 4–5.                                                                                                                                                   | M    |

**Exit criteria:** two weeks of pilot traffic with no lost leads, time to first contact within target, and the alerts channel quiet or acted on.

---

## Stage 2: Close the known reliability gaps

These are the limits already recorded in the plan and the runbook. None blocks a small pilot, but each will cause a support ticket as volume grows.

### 2.1 Recover leads stranded by Redis data loss (M) — ✅ done (`src/reconcileLeads.ts`; alert still open)

`reconcileEnrollments` rebuilds follow-ups and `crmSweep` rebuilds CRM syncs, but `lead.captured` and `lead.qualified` jobs have no Postgres-backed recovery. After Redis loses data, leads stuck in `new` or `qualified` wait forever (`docs/deploy.md`, _Known limitations_).

- Add a periodic `reconcileStuckLeads` to `startPipeline` (`src/pipeline.ts`). It finds a `captured` event with no matching `scored` event older than N minutes, and a `scored` event for a contactable tier whose lead is still `qualified` with no `first-contact:*` event. It re-enqueues them with the same job ids (event ids), so it's idempotent.
- Add a "stuck leads" alert to `alertsFrom` (`src/admin/alerts.ts`) so the gap is visible even before it's fixed.

### 2.2 Duplicate WhatsApp sends on crash (S–M)

If the worker dies after Meta accepts a message but before `message_sent` is written, the retry sends it again. Resend dedupes this with `Idempotency-Key`, but WhatsApp has no equivalent.

- Write a `message_sending` marker (or a Redis key set with a TTL) before calling the adapter. On retry, if the marker exists and has no outcome, record `message_failed` with reason `unknown_delivery` instead of sending blindly. This trades a rare lost message for never double-messaging, which is the better failure for a sales touch.

### 2.3 WhatsApp delivery statuses (M)

`POST /webhooks/replies/whatsapp` ignores `statuses` (sent/delivered/read/failed). That means:

- An async failure (number not on WhatsApp, template paused by Meta) is invisible: the lead shows `message_sent`.
- Metrics can't report delivery or read rates.

Parse `statuses` in `src/inbound/adapters/whatsapp.ts`, record `message_delivered` / `message_read` / `message_failed` events (new enum values go in their own migration, see Gotchas in `CLAUDE.md`), and add a case for each in `describeEvent` (`src/crm/activity.ts`).

### 2.4 Sequence edge cases (S each)

From the Phase 4 notes:

- A lead re-qualified to a **higher tier** stays in its original sequence. Decide whether to switch it (stop the old enrollment, enroll in the new one from step 0 or the matching offset).
- An **`unresponsive` lead that submits a form again** is re-scored but never contacted again. A new submission is a strong buying signal, so it should probably restart contact.
- **Paused enrollments drop** follow-up messages that were waiting out quiet hours instead of delaying them.

### 2.5 CRM sync at-least-once duplicates (S)

A note can be duplicated if the process dies between HubSpot accepting it and the cursor update. Phone-only contacts can be duplicated the same way on creation. Mitigation: put the `LeadEvent.id` in a custom note property and search for it before creating on retry, or accept and document it.

### 2.6 Per-process CRM throttle (S)

The 90 requests / 10 s throttle is per worker process. With several workers, the HubSpot limit can be exceeded. Move it to a BullMQ queue-level limiter (`limiter: { max, duration }` on the `crm.sync` worker), which is shared through Redis.

---

## Stage 3: Product evolution

Ordered by expected value for a sales team.

### 3.1 Template and sequence management (M)

Templates and sequences are data, but the only way to change them is SQL or Prisma Studio. Add admin endpoints (`/admin/api/templates`, `/admin/api/sequences`) with validation (template variables exist, WhatsApp templates have a `locale`, step offsets increase). Template edits should keep a history (versioned rows or an audit event) so a sent message can be traced to the copy it used.

### 3.2 Hot-reloadable rules (S)

`config/*.json` is loaded once when the worker starts. Changing scoring or channel strategy needs a restart, despite the "configuration as data" goal. Options: reload on `SIGHUP`, or move the rules into the database next to the templates (which also enables 3.1-style editing and an audit trail).

### 3.3 Scoring feedback loop (M)

The rules in `config/scoring.json` are hand-tuned. With real data:

- Add a metric for **conversion by matched rule** (the `scored` event already stores matched rules; `converted` comes from the HubSpot webhook).
- Report on tier accuracy: how many `cold` leads converted, how many `hot` leads went `unresponsive`.
- Use this to adjust the weights. A learned model only makes sense once there are hundreds of conversions.

### 3.4 LLM-assisted qualification — OUT OF SCOPE FOR MERIDIAN

> **OUT OF SCOPE FOR MERIDIAN.** The Meridian scope excludes AI model development, testing and inference (see `.claude/PLAN.md`, "Meridian scope"). Not implemented. Kept here only as a record of an earlier product idea.

Phase 2 step 5, not done. Classify free-text answers (intent, urgency, budget mentioned in prose) and feed the result into the rule engine as a fact (e.g. `llm.intent`), so the scoring stays explainable and configurable in JSON. Guardrails:

- Run it as a step in `qualifyLead` with a strict timeout and fall back to rules-only on failure.
- Cache by capture event id (idempotency).
- Send only the free-text fields, not contact data, and record that in the consent/privacy notice.

### 3.5 More providers (S–M each)

The adapter interfaces make these mostly self-contained:

- **Forms:** Meta Lead Ads (high value for paid traffic; needs a Graph API fetch after the webhook), Google Forms (via Apps Script), RD Station or HubSpot Forms.
- **Messaging:** SMS via Twilio (the `sms` channel exists in the schema and quiet hours, but the planner skips it because no provider is implemented).
- **Email:** SendGrid. A provider-specific **inbound email** adapter (Resend inbound, SendGrid Inbound Parse, Postmark) instead of the generic relay format.
- **CRM:** Pipedrive, as the plan's second option.

### 3.6 Long-term re-engagement sequence (S)

Phase 4 step 5, optional and not done. After `unresponsive`, enroll in a slow sequence (e.g. +30 d, +90 d), email only, respecting consent and retention. It needs a status rule so retention doesn't erase leads that are still in it (`findExpiredLeads` already skips leads with follow-up in progress).

### 3.7 Rep routing and SLA (M)

Today there's one `SALES_ALERT_EMAIL` and static HubSpot owners per tier. Next:

- Round-robin or rule-based assignment (by source, region, company size).
- An SLA alert when a hot or engaged lead has no rep activity in X minutes. It needs HubSpot activity webhooks or polling.
- Alerts over Slack or WhatsApp to the rep, not only email.

### 3.8 Two-way conversations (L)

A reply currently stops the sequence and hands off to the rep. A natural next step is an inbox in the admin UI (or relaying replies into HubSpot conversations), so reps reply from one place and the timeline stays complete. This is the biggest scope jump; only take it on if the pilot shows reps struggling with the handoff.

---

## Stage 4: Operations and scale

### 4.1 Admin UI (M–L)

`PLAN.md` leaves "Is a UI needed in v1?" open. The admin API is complete (leads, timeline, pause/resume, metrics, alerts, privacy), so a small UI is mostly presentation. Keep it in the same Fastify app (served under `/admin`, same auth) rather than starting a separate frontend repo, as the plan's "avoid in v1" list says.

### 4.2 Admin auth beyond one shared token (M)

`adminAuth` (`src/admin/auth.ts`) accepts one shared token. Before more than one or two people use it:

- Individual accounts (OIDC/Google Workspace SSO is the least work to operate).
- An audit log of admin actions: erasures, exports, pause/resume, requeues. Erasures are already logged in `Erasure`, but who requested them isn't.
- Separate read-only and destructive permissions (privacy erase should not share a token with the metrics view).

### 4.3 Observability (M)

The plan deliberately left advanced observability out of v1. Once in production:

- Export metrics in Prometheus/OpenTelemetry format (queue depth, job duration, send outcomes per provider, CRM sync lag) instead of only the on-demand SQL in `src/admin/metrics.ts`.
- Correlate logs by `leadId` and job id across API and worker (already partly in the pino fields; make it consistent).
- Error tracking (Sentry or similar) for unexpected exceptions.

### 4.4 Metrics at volume (S–M)

`src/admin/metrics.ts` computes everything with raw SQL over `LeadEvent` on each request. That should be fine at pilot volume (not measured yet; see 4.6), but not for millions of leads. When it slows down, add a daily rollup table or a materialized view refreshed by the worker, and keep the raw queries for short windows.

### 4.5 Event table growth (S)

`LeadEvent` is append-only and only shrinks through erasure and retention. Watch its size and the `(type, createdAt)` index. Partitioning by month is the usual next step if retention is long or `DATA_RETENTION_DAYS` is unset.

### 4.6 Load test (S)

No load test exists. Before a marketing campaign, run a burst test (e.g. 1,000 captures in a minute) against staging to check the rate limit settings (`RATE_LIMIT_PER_MINUTE`, especially when a form backend posts from one IP), queue concurrency in `startPipeline` and Postgres connection usage.

---

## Stage 5: Later, only if needed

These are in the plan's "avoid in v1" list, and nothing in the code needs them yet. Revisit only with a concrete reason.

- **Multi-tenancy** (several client companies on one install). It touches every table and query. If it becomes a business need, decide early between a `tenantId` column with row-level security and one database per tenant.
- **Splitting the worker** into one process per queue. The pipeline already runs one BullMQ worker per queue, so this is a deployment change (a `QUEUES` env var selecting which workers to start), not an architectural one.
- **Multiple LLM providers** (OUT OF SCOPE FOR MERIDIAN), event sourcing, microservices.

---

## Suggested order

1. Stage 1 in full (pilot).
2. During the pilot: 2.1 (stranded leads), 2.3 (WhatsApp statuses) and 2.2 (duplicate sends), because these are the failures a pilot would actually hit.
3. After the pilot, based on what sales asks for: 3.1 + 3.2 (self-service config), 3.3 (scoring feedback), then providers (3.5) as new sources come in.
4. Stage 4 items as the team using the admin surface and the traffic grow.

When an item becomes real work, add it to `.claude/PLAN.md` as a phase with its own "done when", as the earlier phases do.
