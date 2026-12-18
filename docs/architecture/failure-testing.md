# Workflow Engine — Failure Injection Results (Phase 5)

What was tested, how the failures were produced, what happened, and what the tests revealed.
The guarantees are R1–R7 in [reliability.md §4](reliability.md#4-guarantees), and the
crash points are C1–C12 in §5.

All results below come from runs on 2026-12-18 (Node 24, PostgreSQL 17.11 and Redis 7.4.11 in Docker
Compose, on one host).

## How failures are produced

| Technique                                                                                                                                                                       | Simulates                                                              | Where                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------ |
| TCP proxy in front of PostgreSQL (`test/db/pgProxy.ts`): `down()` resets connections and refuses new ones; `hang()` holds bytes in both directions; `reset()` drops connections | database unreachable, network partition or stall, network blip         | `workflow-failures.test.ts`                                  |
| `pg_terminate_backend` on every server connection of one client (selected by `application_name`)                                                                                | PostgreSQL restart, as clients see it (FATAL 57P01, then dead sockets) | same                                                         |
| Worker in a child process killed with `SIGKILL` (`test/db/fixtures/workflowChildWorker.ts`)                                                                                     | machine or process crash: no shutdown hook, no release                 | same                                                         |
| Engine fault hooks + `SimulatedCrash` (`afterClaim`, `afterPerform`, `beforeCommit`, `afterCommit`)                                                                             | process death at an exact point of an attempt                          | `workflow-reliability.test.ts`, chaos test                   |
| Failing wake-up transport, dispatcher killed after publishing                                                                                                                   | Redis down, dispatcher crash                                           | `workflow-scheduler.test.ts`, `workflow-reliability.test.ts` |
| Chaos run: 2 workers behind proxies, 20 random resets, outages and stalls, random crashes in one worker, 30 runs; the seed is logged (`WF_CHAOS_SEED` replays it)               | all of the above at once                                               | `workflow-failures.test.ts`                                  |

After each scenario the test calls `checkConsistency()` (`src/workflow/consistency.ts`). It
checks nine invariants across runs, steps and attempts. A separate test corrupts rows and
confirms the checker reports them. The tests also count committed business writes (one
`LeadEvent` per step commit), and every step must have exactly one.

## Results by scenario

| Plan task                                     | Scenario                                                                      | Result                                                                                                                                                                               |
| --------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Duplicate event delivery                      | 6 concurrent deliveries of one webhook event                                  | 1 event, 1 run (`workflow-reliability`)                                                                                                                                              |
| Repeated workflow creation                    | 12 concurrent `start()`s across 4 pools                                       | 1 run, 2 steps, 2 outbox rows (`workflow-reliability`)                                                                                                                               |
| Concurrent worker execution                   | 3 workers × 40 runs; 4 claimers × 60 steps                                    | no overlap, each step once (`workflow-scheduler`)                                                                                                                                    |
| Worker termination during execution           | `SIGKILL` of a worker holding leases, with commits done                       | all 6 runs completed by another worker; 12/12 steps committed once; committed steps never ran again                                                                                  |
| Expired worker leases                         | stalled worker, concurrent reapers, a lease renewed after the reaper read it  | reassigned once; stale worker fenced (`workflow-scheduler`)                                                                                                                          |
| Database unavailability                       | outage during `perform`; outage at commit; outage under a running worker      | attempt aborted within one lease (< 1.5 s with a 600 ms lease, without waiting for `perform`); nothing half-written; the worker resumed claiming afterwards; all runs completed once |
| Database restart                              | connections killed inside the commit; killed 10 times under a running worker  | commit rolled back atomically; pools reconnected; 15/15 runs completed, each commit once                                                                                             |
| Application restart                           | whole worker dies across 12 runs (fault hooks); `SIGKILL`                     | a fresh engine and pool completed everything from PostgreSQL state                                                                                                                   |
| Failure during state transition               | crash inside a cancel; crash inside the commit                                | old state kept; repeat safe (`workflow-reliability`)                                                                                                                                 |
| Failure after outbox persistence              | dispatcher dies after publishing; Redis down                                  | redelivered under the same message id; the poller ran the steps (`workflow-reliability`, `workflow-scheduler`)                                                                       |
| Failure after external request                | crash `afterPerform`; outage at commit; stall past the lease                  | the call is repeated with the same idempotency key; the commit happens once; the repeat is recorded (`outcomeUnknown`)                                                               |
| Retry exhaustion                              | 3 retryable failures; timeout on the last attempt; expiry with no budget left | step and run failed, `onFailed` once (`workflow-reliability`, `workflow-scheduler`)                                                                                                  |
| Workflow and scheduler recovery after restart | poller, reaper and registry heartbeat through an outage                       | all loops survived and resumed; registry marked the clean stop                                                                                                                       |
| Database consistency after failures           | every scenario above, plus the chaos run                                      | `checkConsistency()` empty every time                                                                                                                                                |
| No duplicate logical executions               | every scenario                                                                | each step's business commit exactly once                                                                                                                                             |

Stability: the five workflow test files (122 tests) passed **5 times in a row**. The chaos test
ran with a different seed each time.

## Issues found and fixed

1. **Dead pooled connections after a database restart.** Recording the attempt's failure picked
   a dead connection and threw. The step then stayed `leased` until its lease expired (30 s by
   default) instead of being retried at once. Now the engine's bookkeeping transactions (record
   failure, reschedule, release) are retried up to 4 times with a short backoff. They are fenced,
   so a repeat is safe. Without the fix the restart test failed in 5 of 6 runs; with it, 5 of 5
   passed. Whether the test catches a regression depends on timing: removing the fix made it
   fail in 3 of 5 runs.
2. Found by the Phase 4 tests: outbox rows ignored the step's `availableAt`, and resume didn't
   re-announce overdue steps. Both are fixed; see ADR 0009.

## Limitations (known, documented, not fixed)

- **External calls are at least once (R7).** The tests show repeats after `afterPerform`
  crashes, commit outages, network stalls and `SIGKILL`. Each repeat used the same idempotency
  key and was recorded as an unknown outcome. Only providers that dedupe on that key make the
  repeat harmless.
- **Unknown outcomes are over-reported.** A kill between the claim and the call is flagged
  too (ADR 0009 §2). In the `SIGKILL` test, some flagged steps had no repeated call.
- **A stall doesn't abort `perform`.** A heartbeat aborts the attempt when a renewal _fails_.
  A renewal that _hangs_ (network stall) doesn't, so `perform` may finish while another worker
  has taken over. The late commit is fenced out, and the call happened twice. Seen in the
  stall test.
- **Recovery time after a crash** is bounded by `leaseMs` + `reaperIntervalMs` (30 s + 5 s by
  default). The tests use short leases; production should tune these against
  how long steps run.
- **Analysis, not tested:** a stalled transaction that already holds a run's row lock blocks
  other commits _for that run_ until the stall ends or Prisma's interactive-transaction
  timeout (5 s) fires. In the stall test the stall starts before the commit transaction, so
  this never happened.
- **What these tests don't cover:** a real PostgreSQL crash (`pg_terminate_backend` doesn't
  test the server's own durability: WAL, fsync), disk-full, clock jumps on the database server,
  and the LeadFlow pipeline on the engine (Phase 6).
