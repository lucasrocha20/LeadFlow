# LeadFlow on the workflow engine

How LeadFlow's lead processes run on the custom workflow engine (`src/workflow/`), and how
they coexist with the BullMQ pipeline they replace. The decisions behind it are in
[ADR 0008](adr/0008-leadflow-integration.md) and [ADR 0010](adr/0010-leadflow-workflow-mapping.md).
This document describes the result as implemented in Phase 6.

## 1. Switching it on

`WORKFLOW_ENGINE` (`src/config.ts`) chooses who **starts** new work:

| Value              | New captures                                                  | CRM sweep                                                         |
| ------------------ | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| `legacy` (default) | enqueue `lead.captured` after the capture commits (as before) | enqueues `crm.sync` jobs                                          |
| `engine`           | start a `lead-intake` run **inside** the capture transaction  | starts `crm-sync` runs (skipping leads with a pending legacy job) |

The setting doesn't choose who **finishes** work. Every worker (`startPipeline`) runs both the
BullMQ consumers and the workflow worker, so whatever was started in either mode completes after
a switch, in either direction, and during a rolling deploy with mixed settings. Set the same value
on the API and the worker. A mismatch is safe but confusing: capture follows the API's setting,
the CRM sweep follows the worker's.

`crm:requeue` and the admin CRM requeue follow the setting of the process that runs them.
Resuming a paused enrollment follows the enrollment, whatever the setting: an engine enrollment
resumes as a run, a legacy one as a BullMQ job.

## 2. The workflows

Module: `src/flows/` (`leadflow.ts` definitions and starters, `names.ts` type names,
`ownership.ts`). Every run has subject `lead/<lead id>`. Inputs and outputs hold ids, keys,
channels and template names, never addresses or message bodies (tested).

| Type             | Idempotency key / singleton                        | Steps                                                                                                                                      | Started by                                                      |
| ---------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `lead-intake`    | `captured:<captured event id>`                     | `qualify` (commit: score, `scored` event) → `plan-contact` (commit: plan first contact, start one `send-message` run per message)          | capture, in its transaction                                     |
| `send-message`   | `<dedupe key>/<origin>`; singleton `<dedupe key>`  | `send` (perform: eligibility, render, provider call; commit: `message_sent`/`rep_notified`, enrollment). `availableAt` = quiet-hours delay | `plan-contact` and `advance`, in their transactions             |
| `follow-up-step` | `followup-<enrollment>-<step>-<runAt>`             | `advance` (commit: the legacy step logic; start the step's `send-message` and the next `follow-up-step`). `availableAt` = `runAt`          | the first-contact send's commit (enrollment), `advance`, resume |
| `crm-sync`       | `crm-sync:<lead>:<sweep time>`; singleton `<lead>` | `sync` (perform: `syncLead`, which advances the cursor as it goes)                                                                         | the CRM sweep, admin/CLI requeue                                |

The step bodies are the legacy handlers' bodies, split where the engine needs them split
(`scoreInTx`, `planFirstContactMessages`, `prepareSend`/`deliverMessage`/`recordSentInTx`,
`advanceFollowUpInTx`). The legacy handlers call the same functions, so both paths share one
implementation of the business rules.

### Keys and deduplication

- The `LeadEvent` dedupe keys stay the business idempotency keys and the audit trail
  (`scored:<id>`, `first-contact:<lead>:<channel>`, `follow-up:<enrollment>:<step>`, …).
- The `send-message` singleton (the dedupe key) gives what the BullMQ job id gave: two captures
  of the same person plan the same first contact once. A second plan while the first send is
  running is a no-op; after it completed, the send's commit finds the event and records nothing.
- The provider sees `idempotencyKey` = the dedupe key on every attempt, including a retry after
  a crash between the provider call and the commit (an `outcomeUnknown` attempt). Providers that
  honor it deduplicate; LeadFlow records the message once either way. It does **not** guarantee
  exactly-once delivery by providers that ignore the key ([ADR 0006](adr/0006-delivery-semantics.md)).
- `follow-up-step` keys include `runAt`, as the legacy job ids did, so a resume (new `runAt`)
  starts a new run while a stale run from before the pause finds the enrollment moved on.

## 3. Failure handling

| Failure                                               | Behavior                                                                                                                          |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `PermanentSendError` (rejected template, bad number)  | step fails at once; `onFailed` writes `message_failed` (`permanent: true`); the run fails; other messages are unaffected          |
| any other send error                                  | retried: 6 attempts, 5 s initial backoff, ×2, capped at 2 min; then `message_failed` (`permanent: false`)                         |
| crash after the provider call, before the commit      | lease expires; the reaper marks the attempt `outcomeUnknown` and retries; same idempotency key; recorded once                     |
| `CrmRateLimitError`                                   | rescheduled after the provider's delay, without charging the budget (per lead; the legacy path paused the whole queue)            |
| `CrmPermanentError` or 8 failed attempts              | `onFailed` parks the lead (`crmSyncFailedAt`, `crmSyncError`, `crm_sync_failed` event): the dead letter; requeue starts a new run |
| database steps (`qualify`, `plan-contact`, `advance`) | 12 attempts from 1 s, capped at 5 min                                                                                             |
| PostgreSQL unavailable                                | no step completes; bookkeeping retries, then the step's lease expires and it is reaped (Phase 5 failure tests)                    |
| Redis unavailable                                     | wake-ups are lost; the poller still claims every due step (latency only)                                                          |

Capture and the intake run commit together. A failed capture starts nothing, and a committed
capture always has its run (tested). This removes the dual write that the stranded-lead sweep
existed to repair.

## 4. Boundaries with the legacy pipeline

- **Reconcile sweeps** (`findStuckLeads`, `reconcileEnrollments`) skip leads with a
  `lead-intake` run and enrollments with a `follow-up-step` run. Engine runs don't need them.
- **CRM sweep** in engine mode skips leads whose legacy `crm-sync-<lead>` job is still waiting
  or running (`JobQueue.crmSyncPending`), so a lead is never synced by both at once.
- **Replays** go back to the original orchestrator. A replayed webhook whose capture has an
  intake run does nothing more; one captured in legacy mode re-enqueues its job, as before.
- **Not moved:** the rep alert for an inbound reply carries the reply text, so it stays a BullMQ
  job (ADR 0010).

## 5. Execution history

`GET /admin/api/leads/:id/workflows` (admin token) returns the lead's runs, newest first (up to
100, then `truncated: true`), each with its steps and every attempt: worker, lease version,
outcome, error, `outcomeUnknown`, timings. The lead timeline (`GET /admin/api/leads/:id`) is
unchanged and still the business view.

## 6. Privacy

Erasure (`eraseLeads`, both requests and retention) deletes the lead's runs in the erasure
transaction. Steps, attempts and outbox rows cascade (tested). A step still running for an erased
lead loses its run and is fenced out at commit.

## 7. Operating it

- **Workers are not partitioned by BullMQ prefix.** Every workflow worker on a database claims
  any due LeadFlow step. BullMQ prefixes isolate only the legacy queues and the wake-up queue.
  The tests account for it: E2E systems are closed at the end of each test, and the integration
  and E2E projects run one after the other (`sequence.groupOrder`).
- **Completed runs are pruned** after `WORKFLOW_RETENTION_DAYS` (Phase 7; [operations.md §6](operations.md#6-retention)).
- **A failure hook that throws** (`onFailed`) used to make the reaper retry its step on every
  pass. Since Phase 7 the reaper defers such a poison step for 5 minutes and reports it
  (`poisonSteps`); see [operations.md §5.3](operations.md#53-poison-steps-poisonsteps--0).
- **Inspection:** besides the per-lead history, `GET /admin/api/workflows?correlationId=<request
id>` lists everything one capture caused ([operations.md](operations.md)).

## 8. Tests

| File                           | Covers                                                                                                                                                                                                                                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/db/flows.test.ts`        | full process on the engine; replay; duplicate-capture race (one send); capture rollback; permanent and retried send failures; crash after the provider call; CRM rate limit, dead letter and requeue; reconcile exclusions; pause/resume (engine and legacy enrollments); execution history; erasure |
| `test/e2e/engine-mode.test.ts` | real API + pipeline in engine mode: capture to CRM with dry-run providers; a reply stops the scheduled follow-up; a legacy-mode capture finishing on an engine-mode worker, and the reverse                                                                                                          |
| all existing E2E files         | unchanged, in legacy mode (backward compatibility), with the workflow worker running alongside                                                                                                                                                                                                       |
| `test/admin-routes.test.ts`    | the history route (200/404/400/401)                                                                                                                                                                                                                                                                  |
