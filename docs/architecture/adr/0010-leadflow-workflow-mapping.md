# ADR 0010 — LeadFlow on the engine: one run per legacy job, keyed like it

- Status: Accepted (2026-12-18)
- Refines: [0008](0008-leadflow-integration.md); replaces the mapping table in
  workflow-engine.md §9
- Related: reliability.md §2

## Context

The Phase 1 mapping put each lead's whole process in one `lead-intake` run, with the sends as
steps inside it. Reading the pipeline in detail for Phase 6 showed that two behaviors depend on
the **BullMQ job id**. That mapping can't reproduce either one:

1. **Message deduplication.** Two captures of the same lead each plan the same first contact.
   Legacy sends it once because both jobs get the id `first-contact:<lead>:email`. With one run
   per capture, the two runs would race to the same email. A step can't take a reservation
   before `perform` without a lock across runs.
2. **The follow-up schedule.** A step's job id includes the time it was scheduled for
   (`followup-<enrollment>-<step>-<runAt>`). Resume gives the job a new time, and so a new id.
   `runFollowUpStep` detects stale and early jobs by that time. A long-lived run whose steps
   get rescheduled would need all of this rebuilt.

## Decision

Each legacy job type becomes a workflow type. Its run is keyed the way the job was, but it is
**created inside the transaction that decided it**, which removes the dual write. All runs have
subject `lead/<id>` and carry ids only.

| Workflow            | idempotency key / singleton key                                                   | Steps                                                                                                                          | Started in the transaction of                                    |
| ------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `lead-intake` v1    | `captured:<captured event id>`                                                    | `qualify` (commit) → `plan-contact` (commit)                                                                                   | capture                                                          |
| `send-message` v1   | `<dedupe key>/<origin>` / singleton `<dedupe key>`                                | `send` (perform: eligibility checks, rendering, provider call; commit: `message_sent` + first-contact transition + enrollment) | `plan-contact`, `advance`, a resume                              |
| `follow-up-step` v1 | `followup-<enrollment>-<step>-<runAt>` (the legacy job id), `availableAt = runAt` | `advance` (commit)                                                                                                             | the send that enrolls the lead, the previous `advance`, a resume |
| `crm-sync` v1       | `crm-sync:<lead>:<sweep time>` / singleton `<lead>`                               | `sync` (perform)                                                                                                               | the CRM sweep, a requeue                                         |

- **The singleton key is the message's dedupe key.** At most one `send-message` run per logical
  message is active at a time, and a later one finds the `message_sent` event and skips. This is
  stricter than legacy, whose job-id dedupe lapses after the 24 h retention. The origin (the
  scoring event, or the follow-up schedule) keeps a later legitimate attempt possible, for
  example after consent is granted.
- **Failures map onto ADR 0005's classes**:
  - `PermanentSendError` and `CrmPermanentError` are permanent.
  - `CrmRateLimitError` is rate-limited. It waits per lead; legacy paused the whole queue.
  - Everything else is retryable, with legacy's budgets: sends 6 attempts from 5 s with a
    2 min cap; CRM 8 attempts from 30 s with a 1 h cap; database-only steps 12 attempts from
    1 s with a 5 min cap.
  - `onFailed` writes `message_failed` or parks the CRM sync (`crmSyncFailedAt` and
    `crm_sync_failed`), as legacy did on the last attempt.
- **`crm-sync` is a `perform`-only step.** `syncLead` keeps its per-event cursor, which is what
  makes a repeat safe; the singleton prevents concurrent syncs of one lead.
- **The orchestrator is chosen once per piece of work** (ADR 0008):
  - Capture and the CRM sweep follow `WORKFLOW_ENGINE`.
  - A send and its follow-ups stay with whichever orchestrator started them.
  - The legacy reconcile sweeps skip leads that have a `lead-intake` run, and enrollments
    that have a `follow-up-step` run.
  - In engine mode, the CRM sweep skips a lead while a legacy `crm.sync` job for it is still
    pending.
- **The API process starts runs without handlers.** The definitions are built without their
  runtime dependencies, which only the worker supplies.
- **Erasure and retention delete the lead's runs** in the erasure transaction; steps,
  attempts and outbox rows cascade.

## Not moved (stays on BullMQ for now)

- **The rep alert sent on an inbound reply** carries the reply text as a template variable.
  ADR 0008 forbids message bodies in run inputs, and the alert isn't in Phase 6's scope. It keeps
  working on the legacy queue, which keeps running.

## Alternatives

- **One run per lead with a reservation table for sends**: a new table plus cross-run locking,
  only to reproduce what a singleton key gives.
- **Rescheduling one long follow-up run**: the stale and early-job detection would have to be
  rewritten, with no gain.

## Consequences

- A lead's history is its set of runs (subject `lead/<id>`), linked by their keys. The admin API
  lists them per lead.
- Completed runs accumulate (one per message and per follow-up step). Pruning them is Phase 7
  work (observability and retention).
- Until the legacy path is removed, both orchestrators run in the worker, and the tests cover
  both modes.
- Found while implementing it: workflow workers aren't partitioned by BullMQ prefix. Every
  worker on a database claims any due LeadFlow step, so tests that start several pipelines must
  stop them between tests, and the integration and E2E projects must not overlap.
- Found while testing it: a step whose `onFailed` hook throws can't be failed, so the reaper
  retries it on every pass. Handling such poison steps is left to Phase 7.
- Both open items were resolved in Phase 7 ([ADR 0011](0011-observability.md)): finished runs are
  pruned after `WORKFLOW_RETENTION_DAYS`, and the reaper defers poison steps instead of retrying
  them on every pass.
