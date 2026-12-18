# ADR 0007 — Transitions enforced in code, conditional writes and database triggers

- Status: Accepted (2026-12-18)
- Related: state-machine.md

## Context

`Lead.status` is written in six places with no central list of allowed transitions (gap G2). The
engine's guarantees depend on its states never moving illegally, including under concurrency.

## Decision

1. A pure transition table in `src/workflow/transitions.ts`, consulted by every engine
   operation and tested over every `from × to` pair.
2. Every engine `UPDATE` names the expected from-state (and lease version) and checks the row
   count.
3. `BEFORE UPDATE` triggers on `WorkflowRun` and `WorkflowStep` reject any other transition, and
   finished `StepAttempt` rows are immutable; `CHECK` constraints tie `leased` to an owner and
   expiry and terminal states to `finishedAt`.

## Alternatives

- **Code only**: a bug or manual SQL could still corrupt state.
- **Triggers only**: errors surface late and as database errors.

## Consequences

- The transition table exists twice (TypeScript and SQL); a test compares them.
- Trigger overhead per update is negligible at LeadFlow's volumes.
- Business state machines (`Lead.status`) are not changed by this ADR; Phase 6 routes their
  writes through step commits.
