# ADR 0002 — Durable steps with continuations; no replay

- Status: Accepted (2026-12-18)
- Related: workflow-engine.md §3

## Context

LeadFlow's processes are chains (qualify → plan), fan-outs (one message per channel), delayed
chains (follow-ups days apart) and are stopped by outside events (a reply). Handlers already
exist as idempotent async functions.

## Decision

A run is a set of steps. Each step has a deterministic `key` and a handler with an optional
`perform` (external calls, no transaction) and a required `commit` (inside the fenced completion
transaction) that returns the next steps, each with an optional `availableAt`. A run completes
when no non-terminal step remains.

## Alternatives

- **Deterministic replay** (workflow code re-executed from an event history): powerful, but it
  imposes determinism rules on all code and a much larger engine.
- **Static DAG declared at start**: can't express "how many sends" or "next follow-up date",
  which depend on data at run time.

## Consequences

- Handlers stay ordinary functions; existing stage code is reused.
- Logic that must survive a crash has to sit in a step boundary; nothing between steps is
  durable.
- The `perform`/`commit` split makes the delivery guarantees exact (ADR 0006).
