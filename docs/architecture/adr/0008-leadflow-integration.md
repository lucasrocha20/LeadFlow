# ADR 0008 — LeadFlow migration behind a run-start switch; ids-only inputs; erasure by subject

- Status: Accepted (2026-12-18)
- Related: workflow-engine.md §9, state-machine.md §5

## Context

The current pipeline works and is covered by 431 tests. Two orchestrators must never process the
same lead, BullMQ jobs already in flight must drain, and LeadFlow's privacy rules (erasure,
retention) must extend to the new tables.

## Decision

- **Switch**: `WORKFLOW_ENGINE=legacy|engine` (default `legacy` until Phase 6 completes). It is
  read when a process **starts** a lead's processing (capture). A lead captured under `legacy`
  finishes on the BullMQ pipeline; under `engine` it gets a `lead-intake` run and no BullMQ jobs.
  Both consumers keep running until no legacy work remains; the legacy path is removed in a
  later, separate change.
- **Stage by stage**: `lead-intake` first, then `follow-up`, then `crm-sync`. The E2E suite runs
  in both modes.
- **Ids only**: run and step inputs hold ids (lead, event, enrollment) and configuration names,
  never addresses or message bodies. Error texts are truncated and pass through the existing
  redaction before being stored.
- **Erasure**: `eraseLeads` deletes runs with `subjectType = 'lead'` and the erased ids in the
  same transaction; the cascade removes steps, attempts and outbox rows. Retention does the
  same. A privacy test asserts no engine row remains.
- `LeadEvent` stays the business audit trail and source of the CRM sync.

## Alternatives

- **Big-bang replacement**: high risk to a working system.
- **Running both paths for the same lead**: double processing.
- **Foreign key from runs to `Lead`**: automatic cascade, but couples the engine to one domain.

## Consequences

- During the transition the system has two code paths; tests cover both.
- Removing the legacy path (and the reconcile sweeps) is explicit later work.
