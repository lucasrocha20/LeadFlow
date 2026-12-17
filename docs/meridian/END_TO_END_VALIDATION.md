# End-to-end workflow validation

This document records how LeadFlow was validated as a complete system, and what was observed. Everything here was **executed on 2026-12-17**, using only synthetic data, local PostgreSQL 17 and Redis 7, dry-run providers and `OFFLINE_MODE=true`. No request left the machine.

- **How to reproduce:** `npm run test:e2e` (needs `TEST_DATABASE_URL` and `TEST_REDIS_URL`; see [TESTING.md](TESTING.md)).
- **What runs:** every scenario uses the real `createApi()` and `startPipeline()` (or `src/worker.ts` as a separate process), with real BullMQ queues and workers, against the test database. The harness is `test/e2e/support.ts`.

## Results at a glance

| Suite                                                                           | Tests  | Result        | Time  |
| ------------------------------------------------------------------------------- | ------ | ------------- | ----- |
| `test/e2e/workflow.test.ts`: the 14-step workflow                               | 1      | ✅ passed     | 0.6 s |
| `test/e2e/resilience.test.ts`: duplicates, concurrency, invalid input, failures | 9      | ✅ passed     | 4.0 s |
| `test/e2e/crash-recovery.test.ts`: worker processes interrupted                 | 2      | ✅ passed     | 66 s  |
| `test/e2e/e2e.test.ts`: lifecycle incl. CRM sync, erasure, re-submission        | 1      | ✅ passed     | 1.8 s |
| `test/e2e/dry-run.test.ts`: no network, simulated provider failures             | 2      | ✅ passed     | 5.8 s |
| **E2E total**                                                                   | **15** | **15 passed** | ~83 s |

Stability: the workflow and resilience suites each passed 3 consecutive runs on their own. The complete integration + E2E run (`npm run test:db`, 106 tests) passed in 2 consecutive runs. After each run, the test database and test Redis database were checked empty: no leftover leads or keys (see [Findings](#findings)).

The other categories passed at the same time: 303 unit tests and 91 integration tests. Lint, format check, typecheck and build also passed.

## 1. The complete workflow (`workflow.test.ts`)

One synthetic hot lead (business email, phone, budget, company size, consent) goes through every stage. Each step below is an assertion in the test.

| #   | Step                                 | How it was verified                                                                                                                                                                                                                                                                                                                                                                                                                                     | Result |
| --- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1   | Submit through an ingestion endpoint | `POST /webhooks/forms/website` with the shared secret → `200 {leadId, eventId}`                                                                                                                                                                                                                                                                                                                                                                         | ✅     |
| 2   | Validate the payload                 | Submitted with an upper-cased email and a formatted phone. Stored normalized (lower-case email, E.164 phone). Invalid payloads are covered in §2.4.                                                                                                                                                                                                                                                                                                     | ✅     |
| 3   | Persist the lead                     | `Lead` row (normalized, `source: website`), consent records for `email` and `messaging`, and a `captured` event                                                                                                                                                                                                                                                                                                                                         | ✅     |
| 4–5 | Score and apply the rules            | `scored` event with `tier: hot` and score ≥ 60, from `config/scoring.json`                                                                                                                                                                                                                                                                                                                                                                              | ✅     |
| 6–7 | Enqueue and process with BullMQ      | The `lead.captured` job's id is the `captured` event id, and it completed. The `lead.qualified` job's id is the `scored` event id, and it completed.                                                                                                                                                                                                                                                                                                    | ✅     |
| 8   | Dry-run communication provider       | First contact on email and WhatsApp, plus the rep alert, all through the dry-run adapters built from configuration                                                                                                                                                                                                                                                                                                                                      | ✅     |
| 9   | Record the operation                 | Every `message_sent`/`rep_notified` event has `provider: dry-run`, and its `externalId` equals the record with the same dedupe key in the JSONL file                                                                                                                                                                                                                                                                                                    | ✅     |
| 10  | Schedule follow-ups                  | Enrollment in `hot_follow_up` is `active`, with `currentStep` = the first step and `nextRunAt` = enrollment + the step's offset (± 5 s). The `followup.step` job for exactly that `runAt` is `delayed` in BullMQ.                                                                                                                                                                                                                                       | ✅     |
| 11  | Simulate the lead's reply            | `POST /webhooks/replies/email` → 200                                                                                                                                                                                                                                                                                                                                                                                                                    | ✅     |
| 12  | Pending follow-ups are interrupted   | Enrollment `stopped` (`nextRunAt` cleared) and lead `engaged` right away. The delayed step job was then _promoted_ to run now: it completed **without** sending anything (no `follow_up` event, no provider record).                                                                                                                                                                                                                                    | ✅     |
| 13  | Audit history                        | Exact order: `captured`, `scored`; then first contact (`enrolled`, 2 × `message_sent`, `rep_notified`, sent concurrently in any order); then `reply_received`, `sequence_stopped`, `rep_notified`. Every keyed event has a unique dedupe key (`website:`, `scored:`, `first-contact:`, `rep-alert:`, `reply:`, `rep-reply:`). Only `enrolled` and `sequence_stopped` have none, because they're written in the transaction that makes the state change. | ✅     |
| 14  | Consistent state                     | Lead `engaged`, tier `hot`, one enrollment, `stopped`                                                                                                                                                                                                                                                                                                                                                                                                   | ✅     |

Observed audit trail of one run:

```
captured          website:e2e-e43143af-…
scored            scored:6bc3abb8-…
enrolled          —
message_sent      first-contact:a53104d7-…:whatsapp
rep_notified      rep-alert:a53104d7-…
message_sent      first-contact:a53104d7-…:email
reply_received    reply:email:<6af44227-…@mail.example.com>
sequence_stopped  —
rep_notified      rep-reply:94bdc3c0-…
```

The existing `e2e.test.ts` continues the lifecycle past this point. It checks CRM sync of the whole timeline (engaged stage), erasure from LeadFlow and the CRM with suppression, and a re-submission by the erased person, which is captured but never contacted.

## 2. Failure and concurrency scenarios (`resilience.test.ts`)

### 2.1 Duplicate webhook delivery

**10 identical submissions sent concurrently.**

- All 10 responses were 200. Exactly one had `duplicate: false`, and all 10 named the same lead.
- One `Lead`, one `captured` event, one `scored` event.
- First contact happened once: 3 provider records with 3 distinct keys (email, WhatsApp, rep alert).

Mechanism: a unique `captured` dedupe key, plus advisory locks on the email/phone during capture.

### 2.2 Duplicate job delivery (idempotency)

After a lead was fully contacted, its `lead.captured` job and its email `message.send` job were added again under **new job ids** with the same data. That is what Redis would do if it redelivered work after the original job record was gone.

- Both jobs completed.
- The lead's event list was identical before and after (same ids).
- The provider record count stayed at 3: the duplicate send was recognized from the `message_sent` dedupe key **before** calling the provider.

### 2.3 Concurrent job processing

**Two independent pipelines** (two full sets of BullMQ workers) consumed the same queues while **20 leads** were submitted concurrently.

- Every lead was scored exactly once, enrolled exactly once (one `Enrollment` row each) and contacted exactly once.
- 60 provider records, 60 distinct keys, all `success` on attempt 1.

### 2.4 Invalid payloads

Each request was rejected with a specific status, and nothing was persisted or enqueued (no lead with that email, an empty `lead.captured` queue):

| Request                                                                                          | Status                                          |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| Wrong secret / no secret                                                                         | 401 / 401                                       |
| Unknown form provider (`/webhooks/forms/nope`)                                                   | 404                                             |
| Malformed JSON                                                                                   | 400                                             |
| Wrong types (`consentEmail: "yes please"`, `fields: "not an object"`, `consent.at: "yesterday"`) | 400, with `{error: "invalid_payload", details}` |
| Body over the 1 MiB limit                                                                        | 413                                             |
| Reply webhook with a wrong secret                                                                | 401                                             |

The same submission sent correctly afterwards was accepted.

**Submissions without usable contact data** (an email that isn't an email, a phone that isn't a phone) are **accepted on purpose**. Normalization drops invalid values instead of rejecting the submission, which the form provider would never resend (`test/normalize.test.ts`, capture policy in `.claude/PLAN.md`). The test shows such a lead ends in a consistent state: stored with `email`/`phone` null, **disqualified** by the `no-valid-contact` rule in `config/scoring.json` (status `disqualified`), and **never contacted**, with no send, no failure event, no enrollment and no provider call. See [Findings](#findings).

### 2.5 Provider failures

- **Messages:** `dry-run.test.ts` covers both cases through BullMQ.
  - A temporary email failure (`DRY_RUN_EMAIL_FAILURE=temporary:1`) is retried after the 5 s backoff and delivered on attempt 2, with no failure event.
  - A permanent WhatsApp failure is not retried and is recorded as `message_failed` with `permanent: true`.
  - A temporary failure that lasts through all attempts ends as `message_failed` (`permanent: false`). That is covered by `test/db/contact.test.ts`, because the production backoff would take about 2.5 minutes.
- **CRM** (`DRY_RUN_CRM_FAILURE=permanent`):
  1. The sync is dead-lettered (`crmSyncFailedAt` and `crmSyncError` set, an entry in `crm.sync.dead`), and later sweeps skip the lead.
  2. After "recovery" (a system without the failure), `requeueDeadLetters` (what `npm run crm:requeue` runs) clears the lead's dead letter.
  3. The next sync succeeds: `crmId` is set, and the upsert is recorded as a success.
- **CRM rate limits** are covered by `test/db/crm.test.ts` (a 429 pauses the queue and is retried without being dead-lettered) and by the unit tests for the simulated `rate_limit`.

### 2.6 Database and queue failures during processing

| Scenario                                           | Injected failure                                                                            | Observed                                                                                                                                                                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Capture: database failure mid-transaction          | `leadEvent.create` throws inside the capture transaction, after the `Lead` row was inserted | API 500. The lead row and its consent records were **rolled back** (none exist). The provider's retry then captured the lead once, and it was contacted normally.                                                                                                    |
| Capture: queue failure after commit                | Enqueueing `lead.captured` throws once, after the transaction committed                     | API 500. The lead and its `captured` event exist, and nothing is queued. The retry is recognized as `duplicate: true` and **enqueues the same job**, and the lead is contacted. One lead, one `captured` event: nothing lost or doubled.                             |
| Send: database failure after the provider accepted | `rep_notified` can't be written once, after the dry-run provider returned success           | The job fails, and on retry the provider is called **a second time** with the same idempotency key. The audit trail ends with exactly one event, and a third delivery is stopped before reaching the provider. This is the known at-least-once window; see Findings. |

## 3. Worker interruption and job recovery (`crash-recovery.test.ts`)

`src/worker.ts` was started as a **separate process** (offline mode, dry-run providers with simulated latency) and interrupted while sends were in flight:

| Interruption                  | Setup                                                                         | Observed                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **SIGTERM** (deploy, Ctrl+C)  | 4 s provider latency; the signal is sent while a `message.send` job is active | The worker logged `shutting down`, **finished both in-flight sends**, then exited with code 0. After exit: `message_sent` and `rep_notified` exist, and no job is active.                                                                                                                                                                                                                                                         |
| **SIGKILL** (crash, OOM kill) | 60 s provider latency; the signal is sent while both sends are active         | The process died (no exit code). Nothing was sent, and both jobs stayed `active` under the dead worker's lock. A new worker was started. BullMQ's stalled-job check handed the jobs back once their locks expired, and both messages were sent **exactly once**: one event and one successful provider call each. Recovery took **60 s** after the crash (30 s lock duration + 30 s stalled-check interval, the BullMQ defaults). |

A Redis outage and recovery while both processes run was validated in Phase 1 (see [NATIVE_SETUP.md](NATIVE_SETUP.md)): the processes keep running and reconnect, and they log the outage once.

## Findings

**No application bug was found in this phase**, and the application code was not changed. The only change under `src/` is a new dry-run option, `DRY_RUN_LATENCY_MS`, which the interruption tests need to keep a send in flight. Several problems in the _new tests themselves_ were found and fixed while writing them, and are not counted as findings:

- wrong assumptions about `currentStep`, the capture dedupe-key format, and which events carry dedupe keys;
- an assertion that didn't account for the sweep covering the whole test database;
- cleanup gaps: a lead without addresses, and the alert keys of the child worker.

Behaviors worth a decision (not changed here):

1. **At-least-once delivery to providers** (§2.6, third row). If the database fails _after_ a provider accepted a message, the retry calls the provider again. For email, Resend drops the repeat (same `Idempotency-Key`); WhatsApp has no equivalent, so the lead could receive the message twice. This is already planned in `docs/next-steps.md` §2.2, where the fix trades a rare lost message for never double-messaging. The new test pins down today's behavior, so the change will be visible when it's made.
2. **Uncontactable submissions are kept** (§2.4). A submission whose only email and phone are invalid is stored and immediately disqualified by the `no-valid-contact` rule, so it's never contacted. It's still personal data (a name, the raw payload) with little use. Options: keep it (today: never lose a submission; retention eventually erases it if enabled), or reject it with 400.
3. **Crash recovery takes up to about 60 s** with BullMQ's default lock settings (§3). That's fine for lead follow-up. A shorter `lockDuration` would recover faster, at the cost of more Redis traffic and a higher risk of a slow job being declared stalled while still running.
4. **Leads stranded by Redis data loss** (`docs/next-steps.md` §2.1) were not re-tested here. Follow-ups and CRM syncs are rebuilt from Postgres, but `lead.captured`/`lead.qualified` jobs lost with Redis are not. This is a documented limitation.

## Not covered

- Real provider APIs (WhatsApp, Resend, HubSpot): offline only; their request shapes are unit-tested with an injected `fetch`.
- Quiet hours in the E2E runs: turned off for determinism, and covered by unit and integration tests.
- Load and throughput: the concurrency test checks correctness with 2 workers and 20 leads, not performance.
