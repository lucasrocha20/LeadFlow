# Dry-run mode and offline operation

LeadFlow talks to four outside services. Each can run in **dry-run** mode, where the call is simulated locally, recorded and logged, and never leaves the machine. Dry-run is the default for all of them, so LeadFlow runs end to end with no internet access, no accounts and no credentials.

## Integrations and how to select them

| Integration        | Setting              | Real provider (needs network and credentials)                                        | Dry-run (default)             |
| ------------------ | -------------------- | ------------------------------------------------------------------------------------ | ----------------------------- |
| WhatsApp messages  | `MESSAGING_PROVIDER` | `whatsapp`: WhatsApp Cloud API (`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`) | `dry-run`                     |
| Email              | `EMAIL_PROVIDER`     | `resend`: Resend (`RESEND_API_KEY`, `EMAIL_FROM`)                                    | `dry-run`                     |
| CRM                | `CRM_PROVIDER`       | `hubspot`: HubSpot CRM v3 (`HUBSPOT_ACCESS_TOKEN`)                                   | `dry-run`                     |
| Operational alerts | `ALERT_WEBHOOK_URL`  | any Slack-compatible incoming webhook URL                                            | unset: alerts are only logged |

Each integration is configured on its own: you can, for example, keep the CRM in dry-run while testing real email. A real adapter is built only when its provider value is selected explicitly (`src/contact/adapters/index.ts`, `src/crm/adapters/index.ts`). Any other value is rejected at startup by `src/config.ts`, so a typo can't fall through to a real provider.

**Inbound** integrations (form webhooks, WhatsApp and email replies, the HubSpot webhook, unsubscribe links) are HTTP endpoints that LeadFlow _receives_. They never call out, and you test them offline by posting synthetic, signed payloads to the local API. The README walkthrough and `test/fixtures/` show how.

**SMS** is a channel in the data model with no provider. A message planned on it fails permanently with "No provider for sms".

## Offline mode: the guarantee

Set `OFFLINE_MODE=true` (the value in `.env.example`) for local development and for any environment without internet access. It adds two layers on top of the dry-run defaults:

1. **Startup validation** (`src/config.ts`): the process refuses to start when `MESSAGING_PROVIDER`, `EMAIL_PROVIDER` or `CRM_PROVIDER` is not `dry-run`, or when `ALERT_WEBHOOK_URL` points anywhere other than a loopback address. The error names the setting.
2. **Runtime guard** (`src/dryRun/offline.ts`): the API and the worker replace the global `fetch` with one that throws `OfflineNetworkError` for any host other than `localhost`, `127.x.x.x` or `::1`. That covers code paths added later, too.

`fetch` is the only HTTP client in the application. Every real adapter and the alert sender use it, and none of the runtime dependencies makes HTTP calls on its own. (Tooling does: `npm ci`, and the Prisma CLI's update check, which `CHECKPOINT_DISABLE=1` turns off.) PostgreSQL and Redis use their own TCP protocols and are reached only through `DATABASE_URL` and `REDIS_URL`, which point at local services.

`npm run doctor` shows the provider selection, offline mode, simulated failures and the record file.

The default stays `OFFLINE_MODE=false` when the variable is unset, so deployed environments that use real providers are unaffected.

## Recording

Every simulated call is logged at `info` level, with ids, channel, template and a masked recipient, but never the address or the message. With `DRY_RUN_RECORD_PATH` set (`var/dry-run.jsonl` in `.env.example`), it is also appended to that file as one JSON object per line. The API (erasure requests delete CRM contacts) and the worker (messages, CRM sync) can share the file.

```bash
tail -f var/dry-run.jsonl
```

One line, pretty-printed:

```json
{
  "at": "2026-12-17T16:15:02.114Z",
  "integration": "email",
  "operation": "send",
  "key": "first-contact:32c69138-…:email",
  "attempt": 1,
  "outcome": "success",
  "externalId": "dry-run-d41458f8c4732c273c2b8871",
  "request": {
    "channel": "email",
    "to": "lead@example.com",
    "template": "first_contact_email",
    "subject": "Thanks for reaching out, Ana",
    "body": "Hi Ana, …"
  }
}
```

| Field         | Meaning                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------- |
| `integration` | `email`, `whatsapp` or `crm`                                                                                          |
| `operation`   | `send` for messages; `upsertContact`, `updateStage`, `assignOwner`, `logActivity` or `deleteContact` for the CRM      |
| `key`         | Messages: the message's dedupe key (the same key as its `LeadEvent`). CRM: the contact id. Retries share it.          |
| `attempt`     | The call's number for that key in this process (1, 2, …)                                                              |
| `outcome`     | `success`, `temporary_failure`, `permanent_failure` or `rate_limited`                                                 |
| `externalId`  | The simulated provider id, on success. It is the same id stored in the `message_sent` event or as the lead's `crmId`. |
| `request`     | What the real provider would have received                                                                            |
| `error`       | The simulated error, on failure                                                                                       |

**Deterministic results.** A message's id is derived from its dedupe key (`dry-run-<sha256 prefix>`), and a CRM contact's id from its email (or phone), like an upsert by email. The same input always gives the same output, and the ids in the audit trail can be matched to the record file.

**Data in the file.** Records contain the recipient and the rendered message, exactly what a real provider would receive. Use synthetic data only. `var/` is gitignored. Erasure and retention delete leads from the database but do **not** rewrite this file, so delete it yourself when you're done.

## Simulated failures

Each dry-run integration can be told to fail, so retries, failure events, dead letters and rate limiting can be exercised without a real outage:

| Setting                    | Values                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------- |
| `DRY_RUN_EMAIL_FAILURE`    | `none` (default), `temporary`, `temporary:N`, `permanent`                               |
| `DRY_RUN_WHATSAPP_FAILURE` | `none` (default), `temporary`, `temporary:N`, `permanent`                               |
| `DRY_RUN_CRM_FAILURE`      | `none` (default), `temporary`, `temporary:N`, `permanent`, `rate_limit`, `rate_limit:N` |

- `temporary` fails every call with a retryable error. `temporary:N` fails the first N calls for each key (each message, or each CRM contact), then succeeds.
- `permanent` fails every call with the provider's non-retryable error.
- `rate_limit` (CRM only) throws the CRM rate-limit error with a 1-second retry-after. `rate_limit:N` does that for the first N calls per contact.

The simulated errors are the same classes the real adapters throw, so the pipeline handles them with its production code:

| Simulated           | Error                | What the pipeline does                                                                                                                                 |
| ------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| message `temporary` | `Error`              | `message.send` retries with exponential backoff (6 attempts, from 5 s). If the last attempt fails, a `message_failed` event is recorded.               |
| message `permanent` | `PermanentSendError` | No retry. `message_failed` is recorded with `permanent: true`.                                                                                         |
| CRM `temporary`     | `Error`              | `crm.sync` retries (8 attempts, from 30 s). After the last one, the lead is dead-lettered (`crmSyncFailedAt`, `crm.sync.dead`, `npm run crm:requeue`). |
| CRM `permanent`     | `CrmPermanentError`  | Dead-lettered right away.                                                                                                                              |
| CRM `rate_limit`    | `CrmRateLimitError`  | The CRM queue pauses for the retry-after, and the job goes back to waiting (BullMQ's manual rate limit).                                               |

`DRY_RUN_LATENCY_MS` (default 0) makes every dry-run call, message or CRM, take that long before answering. Use it to see the pipeline with slow providers, or to interrupt a worker while a send is in flight (`test/e2e/crash-recovery.test.ts`).

A failure setting is accepted only while that integration is in dry-run. Combined with a real provider, it is a startup error, so it can't be mistaken for a setting of the real provider.

Counters live in the process that makes the call (the worker, or the API for erasure), and reset when it restarts.

### Recipes

```bash
# Show an email retry: the first attempt of every email fails, the retry 5 s later succeeds.
DRY_RUN_EMAIL_FAILURE=temporary:1 npm run dev:worker

# WhatsApp numbers are rejected: every WhatsApp message ends as message_failed (permanent).
DRY_RUN_WHATSAPP_FAILURE=permanent npm run dev:worker

# CRM outage: every sync fails and leads end up dead-lettered (after ~4 h of retries;
# use `permanent` to dead-letter immediately), then `npm run crm:requeue` after restarting
# the worker without the setting.
DRY_RUN_CRM_FAILURE=permanent npm run dev:worker
```

## How this is tested

| Test                                                                           | What it proves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/dry-run.test.ts`                                                         | Failure specs and counters; deterministic ids; every attempt is recorded with its outcome; each simulated failure uses the real error class; CRM failures drive `runCrmSyncJob` into retry, dead letter or rate limit; the JSONL file format; the factories make **no `fetch` call** with the default configuration or while failing (global `fetch` replaced by a trap); config rejects malformed specs, failures for real providers, and real providers or remote alert URLs in offline mode; the offline guard blocks every provider host (string, `URL` and `Request` inputs) and lets loopback through. |
| `test/e2e/dry-run.test.ts`                                                     | The real API and pipeline, with adapters built from configuration, take a synthetic hot lead from webhook to first contact, rep alert and CRM sync with a trapped `fetch` that is **never called**. The records match the `message_sent` events. With `DRY_RUN_EMAIL_FAILURE=temporary:1` and `DRY_RUN_WHATSAPP_FAILURE=permanent`, the email is delivered by BullMQ's real retry (records show attempt 1 failed, attempt 2 succeeded, and no failure event), while WhatsApp fails once and permanently (`message_failed`, `permanent: true`).                                                               |
| `test/message-adapters.test.ts`, `test/hubspot.test.ts`, `test/alerts.test.ts` | The **real** adapters' requests and error mapping, with an injected `fetch`, so they are also covered offline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## Limitations

- Simulated failure counters are per process and in memory. They are not shared between API and worker, and they reset on restart.
- The alert webhook has no simulated mode. Without `ALERT_WEBHOOK_URL`, alerts are logged, which is the offline behavior. A local receiver on a loopback URL is allowed in offline mode.
- The offline guard covers `fetch`, the application's only HTTP client. It doesn't intercept raw sockets, which only the Postgres and Redis drivers open, to the configured URLs.
- The record file is not covered by erasure or retention (see above).
- Real providers are exercised only through request-shape tests with an injected `fetch`. Their behavior against the live APIs is outside what can be verified offline.
