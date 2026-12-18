import type { Db } from '../db.js';

// Invariants of the workflow tables that must hold whenever no transaction is in flight
// (docs/architecture/state-machine.md, reliability.md §4). The database enforces some of them
// (CHECKs, triggers, unique indexes); this re-verifies all of them, including the ones that span
// rows, after failures (Phase 5 tests) or on an operator's request. Read-only.

export interface ConsistencyViolation {
  rule: string;
  /** The step, run or outbox message concerned. */
  id: string;
}

export interface ConsistencyOptions {
  /** Only runs of these workflow types (default: all). */
  runTypes?: readonly string[];
}

export const CONSISTENCY_RULES = {
  attempt_count: 'step.attempts equals its number of attempt rows, numbered 1..attempts',
  lease_attempt:
    'a leased step has exactly one running attempt: its latest, under its lease version',
  stray_running_attempt: 'a step that is not leased has no running attempt',
  attempt_finished: 'a finished attempt has finishedAt; a running one does not',
  budget: 'failures never exceed maxAttempts',
  completed_run_open_step: 'a completed run has no pending or leased step',
  cancelled_run_pending_step: 'a cancelled run has no pending step',
  running_run_settled:
    'a running run has a pending or leased step (otherwise it should have settled)',
  terminal_run_finished: 'a completed, failed or cancelled run has finishedAt',
} as const;

export type ConsistencyRule = keyof typeof CONSISTENCY_RULES;

export async function checkConsistency(
  db: Db,
  { runTypes }: ConsistencyOptions = {},
): Promise<ConsistencyViolation[]> {
  const types = runTypes ? [...runTypes] : null;
  return db.$queryRaw<ConsistencyViolation[]>`
    WITH runs AS (
      SELECT * FROM "WorkflowRun"
      WHERE ${types}::text[] IS NULL OR type = ANY(${types}::text[])
    ),
    steps AS (
      SELECT s.* FROM "WorkflowStep" s JOIN runs r ON r.id = s."runId"
    ),
    attempts AS (
      SELECT a.* FROM "StepAttempt" a JOIN steps s ON s.id = a."stepId"
    ),
    per_step AS (
      SELECT s.id, s.state, s.attempts, s."leaseVersion",
        count(a.id) AS n,
        coalesce(max(a.number), 0) AS max_number,
        count(a.id) FILTER (WHERE a.outcome = 'running') AS running,
        count(a.id) FILTER (
          WHERE a.outcome = 'running' AND a.number = s.attempts
            AND a."leaseVersion" = s."leaseVersion"
        ) AS current_running
      FROM steps s LEFT JOIN attempts a ON a."stepId" = s.id
      GROUP BY s.id, s.state, s.attempts, s."leaseVersion"
    )
    SELECT 'attempt_count' AS rule, id FROM per_step
      WHERE n <> attempts OR max_number <> attempts
    UNION ALL
    SELECT 'lease_attempt', id FROM per_step
      WHERE state = 'leased' AND (running <> 1 OR current_running <> 1)
    UNION ALL
    SELECT 'stray_running_attempt', id FROM per_step WHERE state <> 'leased' AND running > 0
    UNION ALL
    SELECT 'attempt_finished', id FROM attempts
      WHERE (outcome = 'running') <> ("finishedAt" IS NULL)
    UNION ALL
    SELECT 'budget', id FROM steps WHERE failures > "maxAttempts"
    UNION ALL
    SELECT 'completed_run_open_step', s.id FROM steps s JOIN runs r ON r.id = s."runId"
      WHERE r.state = 'completed' AND s.state IN ('pending', 'leased')
    UNION ALL
    SELECT 'cancelled_run_pending_step', s.id FROM steps s JOIN runs r ON r.id = s."runId"
      WHERE r.state = 'cancelled' AND s.state = 'pending'
    UNION ALL
    SELECT 'running_run_settled', r.id FROM runs r
      WHERE r.state = 'running'
        AND NOT EXISTS (
          SELECT 1 FROM steps s WHERE s."runId" = r.id AND s.state IN ('pending', 'leased')
        )
    UNION ALL
    SELECT 'terminal_run_finished', id FROM runs
      WHERE state IN ('completed', 'failed', 'cancelled') AND "finishedAt" IS NULL
    ORDER BY rule, id`;
}
