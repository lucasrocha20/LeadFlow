# Security and data-safety audit

- **Date:** 2026-12-17
- **Scope:** the LeadFlow repository (all 10 commits of history), its runtime configuration, HTTP surface, logging, data handling, test data and dependencies.
- **Method:** source inspection, a pattern scan of the full git history, probes run against the code (marked _verified_), `npm audit`, and the automated test suites.
- **Secrets policy for this report:** no secret value is reproduced. Locations only.

## Summary

| Area                                                                     | Status                                                                             |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Credentials in the repository or its history                             | ✅ None found                                                                      |
| Real customer or personal data                                           | ✅ None found; test addresses moved to reserved domains (remediated)               |
| Real accounts or external services needed                                | ✅ None (dry-run defaults, `OFFLINE_MODE`; see [DRY_RUN_MODE.md](DRY_RUN_MODE.md)) |
| Secrets or personal data in logs                                         | ⚠️ **Found and fixed** (F1, F2)                                                    |
| Internal details in error responses                                      | ⚠️ **Found and fixed** (F3)                                                        |
| Response hardening headers                                               | ⚠️ Partly missing, **fixed** (F4)                                                  |
| Dependency advisories                                                    | ⚠️ 26 → **5 remaining**, none exploitable as used (F5)                             |
| Authentication, webhook signatures, rate limiting, input validation, SQL | ✅ Sound (details below)                                                           |
| Consent, retention, deletion                                             | ✅ Implemented and tested                                                          |
| Destructive operations                                                   | ✅ Gated; test runs are guarded against non-test databases                         |

## Findings and remediation

### F1. Secrets and personal data in request logs (high, fixed)

**Verified.** Fastify's default request log records the full URL, including the query string. Two URLs carry secrets there:

- every unsubscribe link (`/unsubscribe?lead=…&token=…`), which is an HMAC credential that unsubscribes a lead;
- Meta's webhook verification call (`/webhooks/replies/whatsapp?hub.verify_token=…`).

The admin lead search (`/admin/api/leads?q=…`) puts email addresses into the URL too. The admin-rejection warning also logged the raw URL.

**Fix** (`src/logger.ts`):

- A request serializer logs URLs with every query-string value replaced: `/unsubscribe?lead=[redacted]&token=[redacted]`. The admin-rejection log uses the same `redactUrl()`.
- As a safety net, the logger censors `to`, `email`, `phone` and `contact` fields (top level and one level deep), should any reach a log line.

**Regression tests:** `test/log-safety.test.ts`. It runs the production logger options and asserts that neither token reaches the output and that address fields are censored.

### F2. Personal data in dry-run log lines (medium, fixed)

The dry-run message adapter logged the recipient and the full rendered message. The dry-run CRM adapter logged the whole contact (name, email, phone, company).

**Fix:** the log lines now carry ids, channel, template and a masked recipient (`a***@example.com`). The full content stays in the dry-run record file (`DRY_RUN_RECORD_PATH`, gitignored), which exists for exactly that purpose.

**Tests:** `test/message-adapters.test.ts` asserts that the address and the text are absent from the log call.

### F3. Internal error messages returned to callers (medium, fixed)

**Verified.** An unhandled error returned `500 {"message": "<error message>"}` to the caller. Database errors can name tables, constraints and the offending values (for example an email address), and webhook callers are third parties.

**Fix** (`src/app.ts`): server errors are logged in full and answered as `{"error": "internal_error", "requestId": "…"}`. The request id correlates the response with the log line. Client errors (4xx: malformed JSON, oversized body, rate limited) keep Fastify's usual shape and message, which describe the request, not the server.

**Tests:** `test/log-safety.test.ts`. A 500 must not contain the email or the word "constraint", and a 400 keeps its shape. The Phase 4 resilience tests still see the 500 status.

### F4. Baseline security headers (low, fixed)

The unsubscribe pages already sent a strict CSP, `no-referrer`, `no-store` and `nosniff`. My Phase 0 note that HTML had no headers was wrong for them. Bull Board's HTML and the JSON API sent none.

**Fix:** every response now carries `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'` and `Referrer-Policy: no-referrer`, unless the route set its own (the unsubscribe page keeps its stricter CSP).

**Verified** on `/health` from the built Docker image. **Tests:** `test/log-safety.test.ts` and `test/http-hardening.test.ts`.

### F5. Dependency advisories (mixed, mostly fixed)

At the start of this phase `npm audit` reported 26 advisories: 2 critical, 7 high, 16 moderate, 1 low. Changes, all within the current major versions:

- `zod` 4.6.5 → **4.6.7**: memory exhaustion while validating oversized collections. Zod validates every webhook payload.
- `fastify` 5.12.5 → **5.12.10**: header validation bypass.
- `bullmq` 6.3.8 → **6.7.15**: the `semver` ReDoS.
- `prisma`, `@prisma/client`, `@prisma/adapter-pg` 7.10.0 → **7.10.1** (stays on 7.x per project policy; the `allowScripts` approvals moved to 7.10.1).
- `npm audit fix`, without `--force`, for transitive packages (`fast-uri`, `cross-spawn`, `semver`, `ip-address` and others).

**5 remain (3 high, 2 moderate):**

| Package                              | Severity | Path                                                                             | Ships at runtime?                                                                                                                 | Assessment                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | -------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prisma`, `@prisma/config`, `effect` | high     | Prisma **CLI** → `@prisma/config` → `effect` (ReDoS in `Schema.TemplateLiteral`) | **No.** The runtime image installs with `--omit=optional`, which leaves out the CLI (verified: absent from a production install). | Build- and dev-time only, and never fed untrusted input. npm's only "fix" is a downgrade to Prisma 6.12 (major), which is rejected. Revisit with the next Prisma 7.x patch.                                                                                                                                                                                                                                                                                        |
| `glob`, `minimatch`                  | moderate | `@bull-board/fastify` → `@fastify/static` 10 → `glob` 13                         | Yes                                                                                                                               | `@fastify/static` runs `glob('**/**')` only over Bull Board's own bundled UI directory, with fixed options and no user input, so none of the advisories (ignore-pattern brace expansion, absolute ignore with braces in the root, AbortSignal bypass) is reachable. The latest Bull Board (9.14) still pins `@fastify/static` ^10. Forcing `glob` 14 underneath would be an untested combination. Accepted; revisit when Bull Board moves to `@fastify/static` 11. |

**Verified after the upgrade:**

- lint, typecheck and build pass;
- 315 unit and 106 integration + E2E tests pass;
- both Docker images build;
- the runtime image starts and reports ready.

### F6. Real-looking addresses in test data (low, remediated)

All test data was synthetic, and it is never contacted: tests use fakes or dry-run, and `OFFLINE_MODE` is on in the E2E harness. But fixtures and tests used real, registrable domains, and some person-like addresses:

- `acme.com`, `bigcorp.com`, `acme-industries.com`;
- person-like addresses (a full name at a free-mail provider, a first name at a registrable Brazilian business domain);
- the README walkthrough used `acme-demo.com`.

**Fix:**

- Business addresses now use the reserved `.example` TLD (RFC 2606), which can never be a real mailbox. That's 34 lines in 17 files, including the README.
- Addresses that must stay on real free-mail or disposable domains, because the scoring rules match on them (`gmail.com`, `hotmail.com`, `yahoo.com.br`, `mailinator.com`), now have unmistakably synthetic local parts (`lead-fixture-NN`).
- A later submission audit ([MERIDIAN_AUDIT_REPORT.md](MERIDIAN_AUDIT_REPORT.md)) found a few addresses this pass had missed (`.env.example` comment, `a@b.co`, a consent `pageUrl`, two short free-mail addresses) and moved them to reserved domains or `lead-fixture-NN@` local parts.

Phone numbers in tests are random Brazilian mobile numbers, or a few fixed ones assembled at runtime in `test/fixtures/synthetic.ts` (no phone-shaped literal in the source). They're never dialed: no real messaging provider runs in any test, and offline mode blocks it. Accepted and documented.

The README screenshots (`docs/screenshots/`) were inspected: synthetic names, the webhook secret shown as `****`, the admin token as `$ADMIN_TOKEN`. They're left as they are.

## Areas reviewed without findings

**Secrets and environment.**

- `.env` is gitignored (`.env`, `.env.*`, except `.env.example`), was **never committed** (checked across all 10 commits), and is excluded from Docker images (`.dockerignore`).
- `.env.example` contains only empty placeholders and local-development defaults (`localhost` URLs without credentials; Compose trusts local connections on `127.0.0.1`).
- The git-history scan looked for AWS keys, private keys, Slack tokens and webhooks, GitHub tokens, HubSpot private-app tokens, Resend keys, Meta tokens, Stripe keys, and generic `secret/token/password = <long value>` assignments. It found 4 hits, all placeholders: test secrets (`e2e-…`), README examples (`my-admin-token-…`), a computed test token, and a Typeform sample `responseToken` (a response id, not a credential).
- Config validation errors name the setting but never echo its value (_verified_ with deliberately invalid secrets).
- The local developer `.env` (untracked) contains values for several webhook and app secrets. Not assessed and not reproduced. They are local-only and must not be reused in shared environments.

**Authentication and authorization.**

- The admin API and Bull Board exist only when `ADMIN_TOKEN` (24 characters minimum) is set.
- Every `/admin` route, including Bull Board's assets and API, goes through one `onRequest` hook. It accepts a bearer token or Basic auth and compares SHA-256 digests with `timingSafeEqual`, so length doesn't leak.
- One shared token, with no per-user identity. Acceptable for the current single-operator scope, and listed in `docs/next-steps.md` §4.2.
- Bull Board runs in full mode, so the token also allows retrying or deleting jobs. That's intended for operators; see [Destructive operations](#destructive-operations).

**Webhook authenticity.** Every comparison goes through `safeEqual` (constant time).

| Endpoint                    | Check                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------------------------- |
| Website form, email replies | Shared secret header                                                                                |
| Typeform                    | HMAC-SHA256 of the raw body                                                                         |
| WhatsApp                    | `X-Hub-Signature-256` over the raw body, and the verify token on GET                                |
| HubSpot                     | v3 signature over method + URL + body + timestamp, with a maximum timestamp age (replay protection) |
| Unsubscribe                 | HMAC(`unsubscribe:<leadId>`). Deliberately non-expiring, as unsubscribe links must keep working.    |

Each provider's endpoint exists only when its secret is configured. Signatures are checked against the exact raw bytes.

**Replay and duplicates.** Replays of valid requests are absorbed by the dedupe keys (submission id, provider message id, HubSpot event id). This was tested in Phase 4.

**Rate limiting.**

- Per-IP limit (`RATE_LIMIT_PER_MINUTE`, default 300) on everything but `/health*`, with counters in Redis.
- It fails open if Redis is down. That's a deliberate trade-off, so webhooks aren't rejected during an outage.
- The client IP comes from `X-Forwarded-For` only when `TRUST_PROXY` is set.

**Input validation.**

- Every webhook and admin input is parsed with Zod (now 4.6.7). The unsubscribe query is the exception: it's checked by its HMAC instead. Invalid input gets 400 with Zod's issue tree, which describes the problem without echoing values.
- Bodies are limited to 1 MiB (413). Malformed JSON gets 400. All of this was tested in Phase 4.

**SQL injection.**

- All queries go through Prisma's query builder or tagged-template `$queryRaw`/`$executeRaw`, which bind parameters.
- No `$queryRawUnsafe`, `$executeRawUnsafe` or `Prisma.raw` anywhere in `src/`, `scripts/` or `prisma/`.

**CORS.** No CORS plugin is registered, so browsers can't read cross-origin responses. That is correct for a server-to-server API with no browser front end.

**Consent, retention, deletion.**

- Every capture writes `ConsentRecord`s with evidence.
- Opt-outs (keyword, unsubscribe link, suppression list) withdraw consent and stop sequences through `optOutInTx`.
- Erasure (`POST /admin/api/privacy/erase`, which requires `confirm: true`) deletes the lead and its events, enrollments and consents. It deletes the CRM contact first and suppresses the addresses (hashed). It writes an `Erasure` log without personal data.
- Retention (`DATA_RETENTION_DAYS`, minimum 30, off by default) erases inactive leads hourly.
- The E2E test covers erasure end to end, including that an erased person re-submitting is never contacted.
- Caveat: the dry-run record file is outside erasure and retention (documented in DRY_RUN_MODE.md).

**Seed data.** Templates and sequences only. Generic copy ("The Sales Team") and no personal data.

**Containers.** The runtime image runs as the unprivileged `node` user, contains no dev tooling or Prisma CLI, and copies no `.env`. Compose binds Postgres and Redis to `127.0.0.1` only.

## Destructive operations

| Operation                                               | Gate                                                                                                                                                                              |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Erasure via the admin API                               | Admin token + `confirm: true`; the CRM is deleted first, so a failure erases nothing                                                                                              |
| Retention                                               | Opt-in (`DATA_RETENTION_DAYS`, minimum 30 days)                                                                                                                                   |
| Bull Board "clean"/"remove" jobs                        | Admin token. Handlers are idempotent and the schedule is rebuilt from Postgres, but job history can be lost. A read-only board is an option if operators shouldn't modify queues. |
| `npm run crm:requeue`                                   | Clears dead letters only; data is re-synced, not deleted                                                                                                                          |
| `prisma migrate reset` / `db:migrate`                   | Development commands; never run by the app, CI or the release image                                                                                                               |
| Integration/E2E tests (they delete rows and Redis keys) | **Guarded** (Phase 3): they refuse any database not named `*_test`, the app's own database, or the app's Redis database                                                           |

## Remaining risks

1. **Provider error text in logs.** A failed provider call logs the error, whose message includes up to 500 characters of the provider's response. Some providers echo the recipient in error bodies. It can't be redacted reliably without losing the diagnostic value. Ship logs only to access-controlled storage.
2. **Single shared admin token** (see above).
3. **The two accepted dependency advisories** (F5).
4. **Personal data at rest** in Postgres (leads, events with raw webhook payloads) and in the optional dry-run record file. It's protected by the database's access control. There's no application-level encryption, which is common for this kind of system and out of scope here.
5. **At-least-once provider delivery** in one failure window (see END_TO_END_VALIDATION.md, Findings). A reliability issue with a privacy angle: a message could reach a lead twice.

## Validation performed

| Command or check                                                  | Result                                                                                           |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Git history scan (10 commits, 10 secret patterns)                 | 4 hits, all placeholders; `.env` never committed                                                 |
| Probe: Fastify request log with a tokenized URL (before the fix)  | Token present in the log; **after:** redacted (test)                                             |
| Probe: 500 response body (before the fix)                         | Error message echoed; **after:** generic (test)                                                  |
| Probe: config error with invalid secrets                          | No value echoed                                                                                  |
| `npm audit` before / after                                        | 26 → 5 (none in runtime code paths that take user input)                                         |
| `npm run lint`, `typecheck`, `format:check`, `build`, `doctor`    | Pass                                                                                             |
| `npm test` (unit)                                                 | 315 passed (11 new in `test/log-safety.test.ts`)                                                 |
| `npm run test:db` (integration + E2E)                             | 106 passed                                                                                       |
| `docker build` (runtime, release) + runtime smoke test            | Built; `/health/ready` ok; headers present                                                       |
| Case-insensitive scan for real business domains in tests and docs | 0 remaining at the time (a later audit found and fixed a few more; see MERIDIAN_AUDIT_REPORT.md) |
