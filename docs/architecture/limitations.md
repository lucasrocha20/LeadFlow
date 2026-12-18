# Known limitations

What the workflow engine and its LeadFlow integration don't do, or do only within bounds. Each
item names where it is decided or measured. Ordered roughly by how likely an operator is to meet
it.

## Delivery and correctness

1. **External delivery is at-least-once, not exactly-once.** A crash, lost database or expired
   lease between a provider call and its commit makes the attempt `outcomeUnknown`; the retry
   calls the provider again with the same idempotency key. Resend deduplicates on it (for 24 h);
   WhatsApp Cloud and HubSpot don't, so a duplicate message or note is possible in that window.
   LeadFlow records the message once either way. ([ADR 0006](adr/0006-delivery-semantics.md),
   [reliability.md §5](reliability.md#5-crash-recovery); counted in `retries.outcomeUnknown`.)
2. **A step in flight when its run is cancelled still finishes.** Its own commit stands, so a
   provider call already made is recorded; its continuations are dropped. Sends re-check
   eligibility first, so the window is the duration of one send.
3. **Duplicate sends across orchestrators.** During the legacy→engine transition, a lead
   processed partly by each could send a message from both if the two raced. Each orchestrator is
   chosen once per piece of work, and the send commit detects an already-recorded message, so this
   needs a mode switch at the exact moment of a send and is logged when it happens.
   ([ADR 0010](adr/0010-leadflow-workflow-mapping.md).)
4. **Poison steps wait for a code fix.** A step whose failure hook throws stays `leased` and is
   retried every 5 minutes; its run stays `running`. That is deliberate (its business records
   aren't skipped), but nothing fixes it automatically. ([ADR 0011](adr/0011-observability.md),
   [operations.md §5.3](operations.md#53-poison-steps-poisonsteps--0).)

## Scale and timing

5. **PostgreSQL is the throughput limit.** Claims, heartbeats, commits and outbox writes all go
   through it. Measured in Phase 8 on a developer machine: about 300 engine steps/s at best (186
   with one worker process, 263–315 with 2–8), bound by WAL flushes (commit durability), not by
   the engine's code or PostgreSQL's CPU. That is two to three orders of magnitude above
   LeadFlow's expected volume, but it hasn't been measured on production hardware
   ([final-report.md §7](final-report.md#7-throughput-and-latency)).
6. **Scheduling precision is the poll interval** (1–5 s) unless a BullMQ wake-up arrives first.
   Steps never run early; they can run up to one poll interval late, or later when every worker is
   at its concurrency.
7. **Workers aren't partitioned.** Every worker on a database claims any due step of the
   workflow types it has handlers for, whatever its BullMQ prefix. Isolation between environments
   is by database, not by prefix. (Tests rely on this: [TESTING.md](../meridian/TESTING.md).)
8. **Metrics are computed per request.** They are a handful of indexed aggregate queries, fine
   for an admin endpoint but not for a high-frequency scraper; there is no time series. Counters
   cover the requested window only; history beyond retention is gone.

## Observability

9. **No distributed tracing or Prometheus export.** Correlation ids, structured log events and
   the SQL metrics cover the same questions without new dependencies. Exporters can be added on
   top; the fields map onto span attributes. ([ADR 0011](adr/0011-observability.md).)
10. **Attempt metadata is lost with the process.** Annotations are written when the attempt ends
    in that process; an attempt that ends by crashing (later reaped) has no metadata.
11. **Correlation stops at the engine's edges.** Captures carry the HTTP request id; runs started
    by the CRM sweep, the admin API or the follow-up reconcile start their own chain. The legacy
    BullMQ path has no correlation id.
12. **Stale workers linger in the registry** for up to 7 days after an unclean stop. Their work
    is recovered by the reaper, but they appear as `stale` until then.

## Data

13. **Execution history is pruned.** Finished runs older than `WORKFLOW_RETENTION_DAYS` (30 by
    default) are deleted with their steps and attempts. The business timeline (`LeadEvent`) is
    kept on its own rules.
14. **Error texts are stored as the provider returned them** (truncated to 2000 characters, and
    grouped by their first 200 in metrics). A provider that echoes an address in an error message
    puts it in `lastError` and attempt errors, which are visible to admins and erased with the
    lead.

## LeadFlow integration

15. **The legacy pipeline still runs alongside.** Both orchestrators run in every worker until
    the legacy path is removed; the reconcile sweeps and BullMQ job ids are still part of the
    system. ([leadflow-integration.md](leadflow-integration.md).)
16. **The rep alert for an inbound reply stays on BullMQ.** It carries the reply text, which runs
    may not store.
17. **Run control is per run.** There is no bulk retry or cancel; an operator lists the runs and
    acts on each.
