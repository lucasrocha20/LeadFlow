# Meridian Remediation Plan — LeadFlow

You are working on my existing LeadFlow repository.

Your task is to implement the remediation items identified in the previous audit, following the exact priority order below.

The objective is to make the project installable, reproducible, compliant with the Meridian evaluation restrictions, and ready for submission.

Do not blindly rewrite the application. Inspect the existing code and preserve its architecture wherever possible.

## General rules

1. Inspect the repository before making changes.
2. Read the previous audit report and all relevant project documentation.
3. Read `PLAN.md`, if it exists.
4. Do not invent features, test results, or compatibility guarantees.
5. Do not remove working functionality unless it conflicts with evaluation restrictions.
6. Do not introduce new external dependencies unless strictly necessary.
7. Do not use Docker, cloud services, external APIs, or internet access as runtime requirements.
8. Use only synthetic data in development, tests, and demonstrations.
9. Never expose, copy, or reproduce secrets in reports or terminal output.
10. Work incrementally and run relevant tests after each meaningful change.
11. Preserve the existing Git history.
12. Do not claim that the project is ready if any mandatory requirement remains unresolved.

# P0 — Fix installation without Prisma's download server ✅ DONE

> **Status (verified):** `npm ci --offline` with an empty Prisma cache and Prisma's binary host unreachable succeeds. The committed client (`src/generated/prisma` + `stamp.json`) is verified by `scripts/prisma-generate.mjs`, and a stale client fails. Migrations run engine-free (`src/migrations.ts`, `npm run db:migrate:apply`), interchangeable with `prisma migrate` (real CLI: up to date, no drift). `db:setup`, `doctor`, the compiled API and worker (ready, exit 0 on SIGTERM), and 315 unit + 91 integration + 15 E2E tests all pass inside a network-less namespace on Node 22 with native PostgreSQL 18 / Redis 8. Docs: `docs/meridian/OFFLINE_INSTALL.md`. Verification: `scripts/verify-offline-install.sh`. CI checks the committed client. Docker images build.

Prisma installation and generation must work without depending on Prisma's external binary download server.

First inspect:

- Prisma version.
- `package.json` and lockfile.
- Prisma schema and generator configuration.
- Current Prisma installation and generation scripts.
- Generated Prisma Client artifacts.
- Engine type and binary requirements.
- Whether the evaluation desktop already provides compatible Prisma binaries.
- Whether dependencies and binaries are available in the local package cache or configured npm mirror.

Then implement the safest compatible solution.

Requirements:

- Do not assume that Prisma binaries are available.
- Do not depend on internet access.
- Do not silently skip Prisma Client generation.
- Do not replace Prisma with another ORM without proving it is necessary and requesting approval.
- Do not commit machine-specific binaries or incompatible generated artifacts.
- Keep installation reproducible from the existing lockfile.
- Document exactly what must be present in the environment.

If the current Prisma version requires an externally downloaded engine, investigate supported alternatives compatible with the existing project and desktop.

If a fully offline installation cannot be guaranteed, document the exact blocker and provide a verified alternative. Do not falsely mark this item as complete.

Add or update:

- Installation scripts.
- Prisma generation scripts.
- Offline setup documentation.
- A verification procedure for a clean installation.

Acceptance criteria:

- Dependencies install using the available local environment and configured package sources.
- Prisma Client generation succeeds without contacting Prisma's external download server.
- Database migrations work with the local PostgreSQL instance.
- The application starts successfully.
- No installation step silently depends on Docker or cloud services.

# P0 — Commit the previous audit's fixes ✅ DONE

> **Status (verified):** `e37b864` "fix: address Meridian project audit findings" contains exactly the 9 remediation paths: `.env.example`, 4 test files and the Typeform fixture, the screenshot, `SECURITY_AUDIT.md`, and the audit report + remediation log. Before committing: git status and diff reviewed; `.env.example` has no secret values (only the documented local `leadflow:leadflow` URLs); no secret patterns; no `.env`, `node_modules` or build output. The P0 install work went into a separate focused commit, `c5092f6`. Unrelated files left untouched and uncommitted: `.claude/AUDIT_FOR_MERIDIAN.md`, `.claude/NEW_AUDIT_FOR_MERIDIAN.md`, `.claude/FIX_MERIDIAN.md` (your briefs). No history rewritten, nothing pushed.

Inspect the previous audit and identify all fixes that have already been implemented but remain uncommitted.

Before committing:

- Run `git status`.
- Inspect `git diff`.
- Review staged and unstaged changes.
- Identify unrelated user changes.
- Check for secrets, credentials, private data, generated files, and unnecessary artifacts.
- Confirm that `.env` and other sensitive files are not included.
- Ensure `.env.example` contains placeholders only.

Do not overwrite or discard unrelated changes.

Create a focused Git commit containing only the verified remediation changes.

Use a descriptive commit message, such as:

`fix: address Meridian project audit findings`

If there are unrelated changes, leave them untouched and report them.

Never rewrite Git history or force-push.

# P1 — Update PLAN.md and confirm project scope ✅ DONE

> **Status (verified):** `.claude/PLAN.md` opens with "Meridian scope: Reliable Event-Driven Processing Under Failures". It presents LeadFlow as a deterministic, event-driven processing system and states it is not an AI product. It has 8 milestones (ingestion, idempotency, orchestration, retries, DLQ, worker recovery, reconciliation, audit/observability), each separating "implemented today (evidence)" from "planned", with measurable acceptance criteria (passing tests named; planned criteria phrased as tests). The LLM pass and "multiple AI providers" are marked **OUT OF SCOPE FOR MERIDIAN** in PLAN.md, `docs/next-steps.md`, `MILESTONES.md` and `PROJECT_PROPOSAL.md`; no unmarked LLM mention remains (`BASELINE_AUDIT.md` and `MERIDIAN_*` audit records excepted). No AI code exists. Committed as `d3c0497`.

Inspect the existing `PLAN.md`.

The project must be presented as a deterministic, event-driven processing system.

The central engineering challenge is:

**Reliable Event-Driven Processing Under Failures**

The system must process incoming events reliably despite duplicate submissions, worker interruptions, temporary infrastructure failures, retries, and inconsistent processing states.

Explicitly mark the previous LLM/AI-related idea as:

**OUT OF SCOPE FOR MERIDIAN**

Requirements:

- Remove AI/LLM development, inference, testing, and model-related milestones from the Meridian project scope.
- Do not implement AI model functionality.
- Do not describe the project as an AI product.
- Preserve unrelated valid project functionality where possible.
- Ensure the plan describes only functionality that exists or is genuinely planned.
- Separate implemented capabilities from proposed milestones.
- Do not claim that planned features already exist.

Update the project milestones to focus on:

1. Reliable event ingestion.
2. Idempotent event processing.
3. Queue and worker orchestration.
4. Retry and failure management.
5. Dead Letter Queue handling.
6. Worker recovery.
7. Event reconciliation.
8. Audit history and observability.

Include measurable acceptance criteria for each milestone.

# P1 — Prepare Git archive submission ✅ DONE (one file needs your decision)

> **Status (verified):** `leadflow-meridian.zip` (next to the repository folder) was created with `git archive --format=zip HEAD`, first at `89ed6e5` (196 files) and finally rebuilt at **`ad72719`** (200 files, including the milestone work and the final report). Before that,, after confirming every intended change was committed. Only the three untracked briefs were outside git; `git archive` excludes them. The archive has 196 files, identical to the `HEAD` tree, and contains no `.env`, `node_modules`, `dist`, keys, logs, databases or briefs. A secret and local-path scan of its contents finds nothing. It includes sources, the committed Prisma client, the lockfile, migrations, config, docs and 42 test files. The same `HEAD` content installed and passed everything offline (`scripts/verify-offline-install.sh`: 315 unit + 96 integration + 15 E2E, compiled API/worker start and stop) in a network-less namespace on Node 22 with native PostgreSQL 18 / Redis 8.
>
> **Your decision:** `.claude/MERIDIAN_READINESS.md` (tracked, so included) reproduces Meridian's environment and submission text. If that text may not be shared, remove it from git (or rebuild with `git archive … HEAD -- . ':!.claude/MERIDIAN_READINESS.md'`).

Inspect the repository and determine the correct way to create a Git archive for submission.

Requirements:

- Include the intended project source code.
- Include necessary documentation, configuration, lockfiles, migrations, and tests.
- Exclude `.env`, credentials, API keys, tokens, private data, `node_modules`, temporary files, local databases, and unnecessary build artifacts.
- Respect `.gitignore`.
- Do not include employer or client material.
- Do not include files that cannot legally be shared.
- Do not include generated secrets or local machine configuration.

Before creating the archive:

1. Inspect tracked files.
2. Inspect untracked files.
3. Check the Git status.
4. Review the archive file list.
5. Verify that no restricted files are included.

Create a clean archive using Git's archive functionality.

For example:

`git archive --format=zip --output=leadflow-meridian.zip HEAD`

Only use this command after confirming that the intended changes have been committed.

If the archive must include changes that are not yet committed, stop and report the issue rather than silently including an inconsistent working tree.

Verify the archive contents after creation.

# THEN — Engineering milestones ⚠️ PARTIAL (needs your approval to continue)

> **Status:** Milestone 4 (reconciliation) implemented and tested (`6dc5195`). Milestones 1 and 2 were already in place and verified. Milestone 3 (DLQ) covers CRM only, and milestone 5 (observability) is mostly in place. The remaining work changes the schema or architecture: a durable DLQ for all stages, enforced state transitions, exactly-once sends, a metrics endpoint/heartbeat. Per this brief, it awaits your approval. Details: `docs/meridian/MERIDIAN_REMEDIATION_REPORT.md` §4 and §8.

Only after all P0 and P1 requirements have been addressed, continue with the engineering milestones from the previous audit report.

Prioritize the following:

## Milestone 1 — Idempotent event processing

- Prevent duplicate logical processing.
- Define stable event identifiers.
- Handle concurrent duplicate submissions.
- Add database-level guarantees where appropriate.
- Test repeated and concurrent webhook submissions.

## Milestone 2 — Reliable worker execution

- Handle worker interruptions.
- Recover pending jobs.
- Prevent duplicate side effects.
- Define processing states and valid transitions.
- Test worker restart scenarios.

## Milestone 3 — Retry and Dead Letter Queue

- Implement bounded retries.
- Define retry policies.
- Record failure reasons safely.
- Move exhausted jobs to a Dead Letter Queue.
- Support controlled reprocessing.

## Milestone 4 — Reconciliation

- Detect inconsistent event and job states.
- Identify abandoned or incomplete processing.
- Recover eligible events safely.
- Ensure reconciliation is itself idempotent.

## Milestone 5 — Observability

- Expose processing status.
- Display queue and worker health.
- Track retries and failures.
- Provide event history and audit information.
- Use synthetic demonstration data.

All engineering milestones must run locally without Docker, cloud services, production accounts, or external APIs.

# Final verification ✅ DONE

> **Status (verified at `6dc5195`):** all 12 checks pass. Offline in a network namespace, Node 22, native PostgreSQL 18 / Redis 8: install, generation (verified), migrations, doctor, API + worker start/stop, 315 unit + 100 integration + 16 E2E. Duplicates, retries/DLQ and worker recovery are covered by the E2E suites.

After implementing the changes:

1. Run the available test suite.
2. Run linting and type checking.
3. Verify dependency installation.
4. Verify Prisma Client generation.
5. Verify database migrations.
6. Start PostgreSQL and Redis locally using commands supported by the environment.
7. Start the API and workers.
8. Execute synthetic event processing scenarios.
9. Verify duplicate handling.
10. Verify retry and DLQ behavior.
11. Verify worker recovery.
12. Verify that no external service is required at runtime.

Do not fabricate successful test results.

# Final report ✅ DONE

> **Status:** `docs/meridian/MERIDIAN_REMEDIATION_REPORT.md` (commits `4edd155`, `ad72719`). Final status: **NOT READY** until you confirm (1) ownership / no employer rights, (2) that `.claude/MERIDIAN_READINESS.md` may be shared, and (3) Meridian's AI-assistance rules. Then: READY WITH DOCUMENTED LIMITATIONS.

Create `MERIDIAN_REMEDIATION_REPORT.md` containing:

- Each original issue.
- Changes implemented.
- Files modified.
- Commands executed.
- Tests executed and their actual results.
- Git commit hash.
- Archive location and contents.
- Remaining blockers.
- Requirements that could not be verified.
- Final readiness assessment.

Use one of these statuses:

- READY FOR SUBMISSION
- READY WITH DOCUMENTED LIMITATIONS
- NOT READY

Do not mark the project as ready if any mandatory P0 or P1 requirement is unresolved.

Start by inspecting the repository and previous audit. Then execute the work in priority order. If a decision could risk data loss, licensing compliance, project ownership, or major architectural changes, stop and ask for approval before proceeding.