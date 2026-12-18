# ADR 0006 — Internal effectively-once, external at-least-once

- Status: Accepted (2026-12-18)
- Related: reliability.md §4–§5

## Context

A step that calls a provider and then records the result can crash in between. No design can
make that call exactly-once unless the provider takes part, and the plan forbids claiming it
without a verifiable guarantee.

## Decision

- **Internal**: a step's `commit` writes are committed at most once, exactly once if the step
  completes (fenced commit, immutable `completed`).
- **External**: `perform` runs at least once; it can repeat only after an attempt that ended
  without committing. Every call carries the step's stable business key as idempotency key;
  providers that honor it (Resend, 24 h) dedupe, the others (WhatsApp, HubSpot notes) may
  duplicate in that window.
- An attempt that expired on a step with `perform` is reported as "outcome unknown" (metric and
  history) instead of being silent.
- Documentation and the README state this distinction explicitly.

## Alternatives

- **Record a send intent and never retry after an unknown outcome**: avoids duplicates but loses
  messages; available per handler (`perform` declared non-repeatable), not the default.
- **Query the provider for the outcome before retrying**: not supported by the WhatsApp Cloud
  API for outgoing template messages; possible later for providers that support it.

## Consequences

- Duplicates remain possible in a narrow, now observable, window.
- Tests characterize the window (Phase 5) instead of asserting exactly-once.
