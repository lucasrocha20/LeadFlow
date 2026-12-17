# LeadFlow — Meridian Eligibility and Project Ambition Audit

You are auditing my existing LeadFlow repository for the Realistic Coding Sessions evaluation.

Your task is to inspect the actual codebase and determine whether it satisfies the two requirements below.

## Requirement 1 — Project ambition

The project must solve a concrete, technically ambitious engineering problem, not simply be a familiar CRUD application.

Evaluate whether LeadFlow can credibly be positioned as:

**A Reliable Event-Driven Lead Processing System**

Its central engineering challenge is ensuring reliable event processing despite duplicate webhooks, worker interruptions, temporary infrastructure failures, retries, and inconsistent processing states.

Inspect the actual implementation and report:

- Event ingestion and persistence.
- Idempotency guarantees.
- Queue and worker architecture.
- Retry and failure handling.
- Dead Letter Queue implementation.
- Worker recovery behavior.
- Reconciliation capabilities.
- Event history and auditability.
- Automated tests and measurable guarantees.

Do not claim that a feature exists unless you verify it in the code.

Identify missing capabilities and propose meaningful engineering milestones.

## Requirement 2 — Evaluation eligibility and desktop compatibility

Audit the repository against these restrictions:

- No employer, client, or third-party work or confidential material.
- No code without permission to share.
- No AI/ML model development, training, testing, inference, serving, or ML infrastructure.
- No security research or offensive cyber functionality.
- No real personal, health, financial, or children's data.
- No real passwords, API keys, tokens, or private credentials.
- No live production systems or real customer accounts.
- No prohibited biology, chemical, explosive, missile, or nuclear functionality.

Also inspect compatibility with the evaluation desktop:

- Linux environment.
- Node.js 22 and npm.
- PostgreSQL and Redis installed locally.
- No Docker.
- No GPU.
- No internet or cloud dependencies.
- Package mirrors may be incomplete.

Inspect Docker Compose files, scripts, dependencies, environment variables, external integrations, database configuration, and startup instructions.

## Important restrictions

1. Do not modify any files.
2. Do not delete dependencies or features.
3. Do not rewrite architecture.
4. Do not invent implementation details.
5. Do not assume that a feature is compliant simply because it is not documented.
6. Clearly distinguish verified facts, risks, and unknowns.
7. Do not expose or reproduce secrets if found. Report their file locations safely.

## Deliverables

Create a report named `MERIDIAN_READINESS_AUDIT.md` containing:

1. Executive assessment.
2. Project ambition assessment.
3. Verified architecture and capabilities.
4. Eligibility risks.
5. External dependencies and prohibited functionality risks.
6. Desktop compatibility assessment.
7. Missing engineering capabilities.
8. Recommended milestones.
9. Prioritized remediation plan.
10. Final status: READY, READY AFTER CHANGES, or NOT ELIGIBLE.

For every finding, include the relevant file path and explain the evidence.

Do not implement any changes. Stop after producing the report.