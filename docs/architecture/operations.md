# Operating the workflow engine

An operator's guide to the workflow engine: where to look, what the numbers mean, and what to
do when something is wrong. Design background: [workflow-engine.md](workflow-engine.md),
[reliability.md](reliability.md), [ADR 0011](adr/0011-observability.md). Real output of every
endpoint below: [execution-examples.md](execution-examples.md).

## 1. Where to look

| Question                                       | Where                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Is work being picked up? Are workers alive?    | `GET /admin/api/workflows/metrics` → `scheduler`, `workers`                                 |
| Is anything stuck or unrecoverable?            | `GET /admin/api/workflows/recovery`                                                         |
| How much is retried or failing, and why?       | `GET /admin/api/workflows/metrics` → `retries`, `failures.topErrors`                        |
| What happened to this lead?                    | `GET /admin/api/leads/:id` (business timeline), `GET /admin/api/leads/:id/workflows` (runs) |
| What happened to this run, attempt by attempt? | `GET /admin/api/workflows/:id`                                                              |
| Everything one request or event caused         | `GET /admin/api/workflows?correlationId=<id>`; log lines with that `correlationId`          |
| Failed runs of a type                          | `GET /admin/api/workflows?type=send-message&state=failed`                                   |

All endpoints are under `/admin` and need `ADMIN_TOKEN` (bearer, or Basic auth with the token as
password). They are only served when `ADMIN_TOKEN` is set.

## 2. Endpoints

| Endpoint                                      | Returns                                                                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/workflows`                          | Runs, newest first. Filters: `type`, `state` (comma-separated), `subjectType`, `subjectId`, `correlationId`, `createdFrom`, `createdTo`; `limit` (1–200, default 50), `cursor` (`nextCursor`)    |
| `GET /api/workflows/:id`                      | The run, its steps (input, output, lease, budget, `lastError`) with every attempt (`durationMs`, `retryAt`, `metadata`), wake-ups not yet dispatched, and the runs that share its correlation id |
| `GET /api/workflows/metrics?windowMinutes=60` | §3. Counters cover the window (1 min – 7 days); gauges are current                                                                                                                               |
| `GET /api/workflows/recovery`                 | Counts of what recovery has left: expired leases, poison steps, overdue steps, outcome-unknown attempts (24 h), outbox backlog, stale workers                                                    |
| `POST /api/workflows/:id/cancel`              | Cancels a running or paused run (body `{"reason": "…"}` optional). Pending steps are cancelled; a step in flight finishes and its continuations are dropped                                      |
| `POST /api/workflows/:id/pause` · `/resume`   | Pauses a running run (nothing of it is claimed) · resumes a paused one                                                                                                                           |
| `POST /api/workflows/:id/retry`               | Retries a **failed** run: its failed steps get a fresh budget                                                                                                                                    |
| `GET /api/leads/:id/workflows`                | The lead's runs with steps and attempts (up to 100, newest first)                                                                                                                                |

Run control answers `404` for an unknown run and `409 {error: 'invalid_state', current}` for a
transition the run can't make (e.g. retrying a completed run). Every operator action is logged
with `event: run.operator_action`.

LeadFlow note: retrying a failed `send-message` run sends the message again, but only if the lead
is still eligible (the send re-checks), and `message_failed` stays in the timeline.

## 3. Metrics

Computed on request from the workflow tables (ADR 0011), so they hold across workers and
restarts. Optional `runTypes` filtering exists in code; the endpoint reports every type.

| Field                                                | Meaning                                                                                       | Healthy                                               |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `scheduler.dueSteps`                                 | Pending steps of running runs that are due now                                                | small, drains within seconds                          |
| `scheduler.oldestDueAgeMs`                           | How long the oldest due step has waited: the scheduling lag                                   | below the poll interval (≤ 5 s) when workers are idle |
| `scheduler.scheduledSteps`                           | Steps waiting for a future time (backoff, quiet hours, follow-up delays)                      | any                                                   |
| `scheduler.leasedSteps`                              | Steps being executed                                                                          | ≤ workers × concurrency                               |
| `scheduler.expiredLeases`                            | Leased past their expiry, not reaped yet                                                      | 0 (reaped within the reaper interval, 5 s)            |
| `scheduler.poisonSteps`                              | Steps whose recovery throws, deferred by the reaper                                           | **0** (see §5.3)                                      |
| `scheduler.outboxPending` / `oldestOutboxAgeMs`      | Wake-ups not dispatched yet (future ones included) / age of the oldest due one                | age near 0; latency only, the poller still runs steps |
| `workers.active` / `stale` / `list`                  | Registered workers; stale = no heartbeat for 60 s and no clean stop; `leasedSteps` per worker | `active` ≥ 1; stale ones explained (§5.4)             |
| `attempts.byOutcome`, `durationMs`                   | Attempts that ended in the window by outcome; p50/p95/max duration                            | mostly `succeeded`                                    |
| `retries.retried`                                    | Attempts rescheduled with backoff (budget charged)                                            | low; spikes mean a provider or database problem       |
| `retries.rateLimited`                                | Rescheduled after a rate limit (no budget charged)                                            | occasional                                            |
| `retries.leasesReassigned`                           | Expired leases handed to another attempt (crashes, hangs, lost database)                      | 0 outside deploys and incidents                       |
| `retries.outcomeUnknown`                             | Attempts that may have reached a provider without committing: possible duplicates             | 0; investigate each (§5.5)                            |
| `retries.succeededAfterRetry`                        | Steps that completed after more than one attempt                                              | informational                                         |
| `failures.failedRuns` / `failedSteps` / `byWorkflow` | Terminal failures in the window                                                               | 0 or explained                                        |
| `failures.topErrors`                                 | Most frequent attempt errors in the window (first 200 characters)                             | —                                                     |
| `runs[]`                                             | Per type: current counts by state, and runs started, completed and failed in the window       | `running` doesn't grow without bound                  |

## 4. Logs

Engine log lines are JSON (pino) with a stable `event` field; filter on it rather than the
message. Every step line carries `workflow`, `runId`, `stepId`, `stepKey`, `handler`, `attempt`,
`leaseVersion`, `workerId` and `correlationId`. A capture's runs use the HTTP request id
(`reqId` in the API's request log) as their `correlationId`, so one search follows a lead from
the webhook through every run it caused.

| `event`                      | Level      | Meaning                                                                              |
| ---------------------------- | ---------- | ------------------------------------------------------------------------------------ |
| `workflow.started`           | info       | A run was created (`created: true`)                                                  |
| `workflow.exists`            | info       | A start matched an existing run (`existing`: `idempotency_key` / `singleton_key`)    |
| `step.completed`             | info       | The step committed (`durationMs`, `runState`)                                        |
| `step.attempt_failed`        | warn/error | An attempt threw (`verdict`: retryable / rate_limited / permanent, `outcomeUnknown`) |
| `step.rescheduled`           | info       | Retried later (`delayMs`, `outcome`, `chargeBudget`)                                 |
| `step.failed`                | error      | No attempts left, or an unknown outcome the handler won't repeat                     |
| `step.timed_out`             | warn       | `perform` exceeded the handler's `timeoutMs`                                         |
| `step.lease_lost`            | warn       | Another worker owns the step now; nothing of this attempt committed                  |
| `step.released`              | info       | Given back on graceful shutdown                                                      |
| `step.no_handler`            | error      | A step whose handler no longer exists (a removed handler); it fails permanently      |
| `step.continuations_dropped` | warn       | The run was cancelled while the step ran                                             |
| `lease.expired`              | warn/error | The reaper ended an expired lease (`to`: pending / failed / cancelled, `owner`)      |
| `lease.renewal_failed`       | warn       | A heartbeat couldn't reach the database                                              |
| `lease.reap_failed`          | error      | Recovery of an expired lease threw; the step was deferred (§5.3)                     |
| `run.state_changed`          | info       | A run moved (`from`, `to`): completion, failure, operator action                     |
| `run.operator_action`        | info       | An admin endpoint changed a run                                                      |
| `workflow.pruned`            | info       | Retention deleted finished runs (`deleted`, `cutoff`)                                |

The worker loops also log `workflow poll failed`, `expired workflow leases recovered`,
`outbox dispatch failed; will retry` and the worker's start and stop.

## 5. Runbooks

### 5.1 Work isn't being picked up (`dueSteps` and `oldestDueAgeMs` grow)

1. `workers.active` is 0 → start or restart a worker (`npm run start:worker`). Nothing is lost:
   steps wait in PostgreSQL.
2. Workers are active but busy (`leasedSteps` at their concurrency) → scale workers out; claims
   are safe with any number of workers.
3. Workers are active and idle → check the worker log for `workflow poll failed` (database
   connectivity) and that the worker has the handlers (`workers.list[].workflows`).

### 5.2 Many retries or failures

`failures.topErrors` and `failures.byWorkflow` name the step. For a provider outage, retries back
off on their own (send budget: 6 attempts over about 2.5 min; CRM: 8 attempts over about an hour). Once the
provider is back, retry the failed runs: `GET /api/workflows?type=…&state=failed`, then
`POST /api/workflows/:id/retry` for each. A failed CRM sync is a parked lead: `crm:requeue` or
`POST /admin/api/crm/requeue`.

### 5.3 Poison steps (`poisonSteps` > 0)

A poison step's recovery threw, typically a failure hook (`onFailed`) that crashes. The reaper
left it `leased` and stops retrying it for 5 minutes at a time. Its `lastError` starts with
`recovery failed:` and holds the error, and each pass logs `lease.reap_failed`. Nothing is lost:
the hook, the step and the run are intact. Fix and deploy the code, and the next pass after the
deferral recovers it. Don't edit its row: `failed` without the hook would skip the hook's
business records (`message_failed`, the CRM park).

### 5.4 Stale workers

A worker that was killed (SIGKILL, OOM, host loss) stays `stale` in the registry. Its leases
expire and are reaped, so its work isn't lost. The registry deletes rows older than 7 days when a
worker starts. Stale rows that don't match a known incident mean a worker is dying without a
clean stop: check the host's process supervisor.

### 5.5 Outcome unknown

`retries.outcomeUnknown` counts attempts that may have reached a provider without the result
being recorded (a crash or lost database between the call and the commit). The retry used the
same idempotency key, so providers that honor it (Resend) deduplicated. WhatsApp and HubSpot may
have acted twice. Find them with `GET /api/workflows/:id` (attempts with `outcomeUnknown: true`).
Their `metadata` shows what the attempt recorded before it was lost, if anything.

### 5.6 The database or Redis was down

PostgreSQL: nothing completes while it's down. Afterwards, expired leases are reaped
(`leasesReassigned`, `outcomeUnknown` may rise) and work resumes; no action is needed.
Redis: wake-ups stop, so latency rises to the poll interval (≤ 5 s); `outboxPending` grows and
drains when Redis returns.

## 6. Retention

The worker deletes finished runs (completed, failed, cancelled) older than
`WORKFLOW_RETENTION_DAYS` (default 30; `0` keeps them) every hour, with their steps, attempts
and outbox rows. It logs `workflow.pruned`. The business history (`LeadEvent`) is not affected.
Running and paused runs are never pruned. Erasure deletes a lead's runs immediately, whatever
their age. Dispatched outbox rows are pruned separately, 7 days after dispatch.

## 7. Configuration

| Variable                  | Default  | Effect                                                    |
| ------------------------- | -------- | --------------------------------------------------------- |
| `WORKFLOW_ENGINE`         | `legacy` | Who starts new LeadFlow work (leadflow-integration.md §1) |
| `WORKFLOW_RETENTION_DAYS` | `30`     | Age at which finished runs are pruned; `0` keeps them     |
| `ADMIN_TOKEN`             | unset    | Enables the admin API, including every endpoint above     |

Engine tuning (lease length, poll interval, reaper interval, poison deferral) are options of
`createWorkflowEngine` and `createWorkflowWorker` with production defaults. They aren't
environment variables.
