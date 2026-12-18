# Diagrams and execution examples

How a lead moves through the workflow engine, in diagrams and in the inspection API's real
output. The JSON below was captured on 2026-12-18 from the E2E harness: the real API and worker
in `WORKFLOW_ENGINE=engine` mode, dry-run providers, one synthetic email-only hot lead. It is
trimmed (`…`) but not edited; the ids are the ones that run produced.

## 1. Components

```mermaid
flowchart LR
  subgraph API["API (Fastify)"]
    W[POST /webhooks/forms] --> C[captureLead]
    A[/admin/api/workflows*/]
  end
  subgraph PG["PostgreSQL: source of truth"]
    L[(Lead, LeadEvent)]
    R[(WorkflowRun, WorkflowStep, StepAttempt)]
    O[(OutboxMessage)]
    K[(WorkflowWorker)]
  end
  subgraph Worker
    P[poller: claimDue]
    RP[reaper: expired leases]
    D[outbox dispatcher]
    Q[wake-up consumer]
    E[engine: perform / commit]
  end
  C -- "one transaction: lead + event + run + wake-up" --> L & R & O
  D -- "jobId = outbox-&lt;id&gt;" --> B[(Redis / BullMQ: step ids only)]
  B --> Q --> E
  P --> E
  RP --> R
  E -- "fenced commit" --> R & L
  E -- "perform (outside transactions)" --> X[Email / WhatsApp / HubSpot]
  A --> R & K
```

The poller finds every due step on its own; BullMQ only shortens the wait. Losing Redis costs
latency, never work.

## 2. Run and step states

```mermaid
stateDiagram-v2
  direction LR
  state "Run" as run {
    [*] --> running
    running --> paused : pause
    paused --> running : resume
    running --> completed : last step committed
    running --> failed : step failed (fail_run)
    paused --> failed
    failed --> running : operator retry
    running --> cancelled : cancel
    paused --> cancelled : cancel
  }
```

```mermaid
stateDiagram-v2
  direction LR
  [*] --> pending
  pending --> leased : claim (SKIP LOCKED, leaseVersion+1)
  leased --> completed : commit (fenced)
  leased --> pending : retry / rate limit / release / lease expired
  leased --> failed : no attempts left / permanent
  pending --> cancelled : run cancelled
  leased --> cancelled : lease expired in a cancelled run
  failed --> pending : operator retry
```

Full tables, including what triggers enforce: [state-machine.md](state-machine.md).

## 3. One attempt

```mermaid
sequenceDiagram
  participant W as Worker
  participant DB as PostgreSQL
  participant X as Provider
  W->>DB: claim: pending→leased, leaseVersion=n, attempt row "running"
  W->>DB: renew lease (still ours?)
  par heartbeat
    W->>DB: renew every leaseMs/3 (fenced on n)
  and perform
    W->>X: send (idempotency key = dedupe key)
    X-->>W: externalId
  end
  W->>DB: BEGIN · business writes (commit) · annotations · step completed (WHERE leaseVersion=n) · next steps + outbox · COMMIT
  Note over W,DB: a stale worker's commit matches 0 rows → LeaseLostError → rollback
```

## 4. Crash and recovery

```mermaid
sequenceDiagram
  participant W1 as Worker 1
  participant DB as PostgreSQL
  participant RP as Reaper (any worker)
  participant W2 as Worker 2
  W1->>DB: claim (leaseVersion=1)
  W1->>W1: perform → provider called
  Note over W1: process dies before the commit
  RP->>DB: lease expired? → attempt "lease_expired", outcomeUnknown=true, step pending at now+backoff (retryAt)
  W2->>DB: claim (leaseVersion=2)
  W2->>W2: perform again, same idempotency key
  W2->>DB: commit (fenced on 2) → recorded once
```

If the reaper's failure transaction itself throws (a broken `onFailed` hook), the step is
deferred instead: still `leased`, `lastError` = `recovery failed: …`, retried after 5 minutes
([operations.md §5.3](operations.md#53-poison-steps-poisonsteps--0)).

## 5. A lead's runs

One capture (HTTP request `9639fdeb…`) caused four runs, all with that correlation id. The CRM
sweep started a fifth with its own.

```mermaid
flowchart TD
  cap["POST /webhooks/forms/website<br/>request id 9639fdeb…"] --> I
  subgraph I["lead-intake · captured:a2d5df56…"]
    q[qualify: hot, 80] --> pc[plan-contact]
  end
  pc --> S1["send-message · first-contact:…:email"]
  pc --> S2["send-message · rep-alert:…"]
  S1 -- "enrolled (commit)" --> F["follow-up-step · followup-f9b551a5…-1-… (waits until runAt)"]
  sweep[CRM sweep] --> CRM["crm-sync · own correlation"]
```

### `GET /admin/api/workflows?subjectType=lead&subjectId=afc297ae…`

```json
{
  "runs": [
    {
      "id": "6f5404c3-1c50-46fc-a3e5-84056794d577",
      "type": "crm-sync",
      "state": "completed",
      "idempotencyKey": "crm-sync:afc297ae-9f72-4451-9b57-e192120cfabc:1797605151876",
      "singletonKey": "afc297ae-9f72-4451-9b57-e192120cfabc",
      "subjectType": "lead",
      "subjectId": "afc297ae-9f72-4451-9b57-e192120cfabc",
      "correlationId": "6f5404c3-1c50-46fc-a3e5-84056794d577",
      "createdAt": "2026-12-18T14:45:51.878Z",
      "finishedAt": "2026-12-18T14:45:51.979Z",
      "steps": { "total": 1, "byState": { "completed": 1 }, "attempts": 1, "failures": 0 }
    },
    {
      "id": "f21bf380-4373-48e1-9f56-30e25daa5332",
      "type": "follow-up-step",
      "state": "running",
      "idempotencyKey": "followup-f9b551a5-eb84-4cea-b973-4d7ad5f3ef5f-1-1797608751775",
      "correlationId": "9639fdeb-7080-41ab-aadb-c555b0b1a7f3",
      "steps": { "total": 1, "byState": { "pending": 1 }, "attempts": 0, "failures": 0 }
    },
    "…"
  ],
  "nextCursor": null
}
```

### `GET /admin/api/workflows/:id` (the intake run, trimmed)

```json
{
  "run": {
    "type": "lead-intake",
    "state": "completed",
    "correlationId": "9639fdeb-7080-41ab-aadb-c555b0b1a7f3",
    "idempotencyKey": "captured:a2d5df56-5ef5-4002-8bae-38967e92f4b2"
  },
  "steps": [
    {
      "key": "qualify",
      "state": "completed",
      "output": {
        "tier": "hot",
        "score": 80,
        "scoredEventId": "4548a485-3180-406f-832e-d28422cf49f7"
      },
      "attempts": [
        {
          "number": 1,
          "outcome": "succeeded",
          "durationMs": 55,
          "workerId": "worker-94104ed8-51c4-43fb-9cd8-549c3fc5e631"
        }
      ]
    },
    {
      "key": "plan-contact",
      "state": "completed",
      "output": {
        "skipped": [{ "kind": "first_contact", "reason": "no phone", "channel": "whatsapp" }],
        "scheduled": [
          {
            "kind": "first_contact",
            "channel": "email",
            "delayMs": 0,
            "template": "first_contact_email"
          },
          {
            "kind": "rep_alert",
            "channel": "email",
            "delayMs": 0,
            "template": "rep_alert_hot_lead"
          }
        ]
      },
      "attempts": [
        {
          "number": 1,
          "outcome": "succeeded",
          "durationMs": 46,
          "workerId": "worker-94104ed8-51c4-43fb-9cd8-549c3fc5e631"
        }
      ]
    }
  ],
  "pendingWakeups": [],
  "correlated": [
    { "id": "e4753a9c-31f2-45a6-bb7b-1c503cfbe428", "type": "send-message", "state": "completed" },
    { "id": "b6515d9b-0ccc-4b5f-a933-b1a8e21c6258", "type": "send-message", "state": "completed" },
    { "id": "f21bf380-4373-48e1-9f56-30e25daa5332", "type": "follow-up-step", "state": "running" }
  ]
}
```

### A send attempt and its metadata

```json
{
  "number": 1,
  "workerId": "worker-94104ed8-51c4-43fb-9cd8-549c3fc5e631",
  "leaseVersion": 1,
  "outcome": "succeeded",
  "error": null,
  "outcomeUnknown": false,
  "startedAt": "2026-12-18T14:45:51.747Z",
  "finishedAt": "2026-12-18T14:45:51.799Z",
  "retryAt": null,
  "metadata": {
    "kind": "rep_alert",
    "result": "sent",
    "channel": "email",
    "provider": "dry-run",
    "template": "rep_alert_hot_lead",
    "externalId": "dry-run-8ff6e2301526dc99dceb99bd"
  },
  "durationMs": 52
}
```

Inputs, outputs and metadata hold ids, keys and template names only: the lead's address and the
sales team's never appear (the rep alert's recipient is added from configuration at send time).

### `GET /admin/api/workflows/metrics?windowMinutes=5` (trimmed)

```json
{
  "scheduler": {
    "dueSteps": 0,
    "oldestDueAgeMs": 0,
    "scheduledSteps": 1,
    "leasedSteps": 0,
    "expiredLeases": 0,
    "poisonSteps": 0,
    "outboxPending": 1,
    "oldestOutboxAgeMs": 0
  },
  "workers": { "active": 1, "stale": 3, "list": ["…"] },
  "attempts": {
    "total": 5,
    "byOutcome": { "succeeded": 5 },
    "durationMs": { "p50": 55, "p95": 74, "max": 76 }
  },
  "retries": {
    "retried": 0,
    "rateLimited": 0,
    "leasesReassigned": 0,
    "outcomeUnknown": 0,
    "succeededAfterRetry": 0
  },
  "failures": { "failedRuns": 0, "failedSteps": 0, "byWorkflow": [], "topErrors": [] },
  "runs": [
    { "workflow": "follow-up-step", "running": 1, "completed": 0, "startedInWindow": 1, "…": "…" },
    {
      "workflow": "send-message",
      "running": 0,
      "completed": 2,
      "startedInWindow": 2,
      "completedInWindow": 2,
      "…": "…"
    }
  ]
}
```

`scheduledSteps: 1` and `outboxPending: 1` are the follow-up waiting for its time. The three stale
workers were registry rows of worker processes killed by earlier test runs in the same test
database (the crash tests SIGKILL workers): their leases had been reaped, and the rows age out
after 7 days ([operations.md §5.4](operations.md#54-stale-workers)).

### `GET /admin/api/workflows/recovery`

```json
{
  "expiredLeases": 0,
  "poisonSteps": 0,
  "overdueSteps": 0,
  "outcomeUnknown": 0,
  "outboxBacklog": 0,
  "staleWorkers": 3
}
```

### A correlated log line

**Illustrative, not captured.** The E2E harness runs the pipeline with logging off, so this line
was assembled from the run above to show the shape of a `step.completed` line. The fields are
those the engine emits and `test/db/workflow-observability.test.ts` asserts. The values come from
the captured run, and `durationMs` here is the attempt's; the logged value is measured in the
worker and can differ by a few milliseconds.

```json
{
  "event": "step.completed",
  "workflow": "send-message",
  "runId": "b6515d9b-…",
  "stepKey": "send",
  "handler": "send",
  "attempt": 1,
  "leaseVersion": 1,
  "workerId": "worker-94104ed8-…",
  "correlationId": "9639fdeb-7080-41ab-aadb-c555b0b1a7f3",
  "runState": "completed",
  "durationMs": 52,
  "msg": "step completed"
}
```
