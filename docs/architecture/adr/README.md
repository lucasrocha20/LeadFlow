# Architecture Decision Records

Decisions for the Durable Workflow Engine (`.claude/PLAN.md`). Format: context, decision,
alternatives, consequences. A superseded record stays and links to its replacement.

| #                                              | Decision                                                                                             | Status   |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------- |
| [0001](0001-custom-postgres-engine.md)         | Custom engine with PostgreSQL as the source of truth                                                 | Accepted |
| [0002](0002-execution-model.md)                | Durable steps with continuations; no replay                                                          | Accepted |
| [0003](0003-leases-and-claiming.md)            | `SKIP LOCKED` claims, leases, fencing tokens, database clock                                         | Accepted |
| [0004](0004-outbox-and-transport.md)           | Transactional outbox; BullMQ for wake-ups only; polling is authoritative                             | Accepted |
| [0005](0005-retry-policy.md)                   | Engine-owned retries with exponential backoff and error classes                                      | Accepted |
| [0006](0006-delivery-semantics.md)             | Internal effectively-once, external at-least-once                                                    | Accepted |
| [0007](0007-state-machine-enforcement.md)      | Transitions enforced in code, conditional writes and database triggers                               | Accepted |
| [0008](0008-leadflow-integration.md)           | LeadFlow migration behind a run-start switch; ids-only inputs; erasure by subject                    | Accepted |
| [0009](0009-phase4-reliability-refinements.md) | Phase 4 refinements: error classes, outcome unknown, outbox scope, dispatcher scope, resume schedule | Accepted |
| [0010](0010-leadflow-workflow-mapping.md)      | LeadFlow on the engine: one run per legacy job, keyed like it; created in the deciding transaction   | Accepted |
| [0011](0011-observability.md)                  | Observability: correlation ids, attempt metadata, SQL metrics, poison-step deferral, run retention   | Accepted |

0001–0008 were accepted on 2026-12-18 at the end of Phase 1; 0009 during Phase 4; 0010 at the start of Phase 6; 0011 at the start of Phase 7. The owner can
reopen any of them before a later phase builds on it.
