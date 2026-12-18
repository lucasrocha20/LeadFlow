import type { Db } from '../db.js';

// What crash recovery has left to do, or could not do (docs/architecture/reliability.md §5).
// Read-only: the reaper, poller and dispatcher do the recovering; this tells an operator (and
// the Phase 7 metrics) whether they keep up and where an external outcome is unknown.

export interface RecoveryStatus {
  /** Leased steps past their lease: interrupted executions not yet reaped. */
  expiredLeases: number;
  /**
   * Leased steps the reaper couldn't recover (their failure transaction throws, typically a
   * failure hook) and deferred (ADR 0011). They wait for a code fix.
   */
  poisonSteps: number;
  /** Pending steps of running runs due for longer than `overdueAfterMs`: nobody is claiming. */
  overdueSteps: number;
  /** Attempts in the window that ended without committing after `perform` had started. */
  outcomeUnknown: number;
  /** Outbox messages due for longer than `outboxStaleAfterMs`: the dispatcher is behind or failing. */
  outboxBacklog: number;
  /** Registered workers that stopped heartbeating without a clean stop. */
  staleWorkers: number;
}

export interface RecoveryStatusOptions {
  overdueAfterMs?: number;
  outboxStaleAfterMs?: number;
  /** Window for `outcomeUnknown`. Default 24 h. */
  windowMs?: number;
  staleWorkerAfterMs?: number;
  /** Only runs of these workflow types (default: all). */
  runTypes?: readonly string[];
}

const secs = (ms: number) => ms / 1000;

/** `lastError` prefix written only by the reaper's poison-step deferral (`deferExpiredLease`). */
export const POISON_MARKER = 'recovery failed: ';

export async function recoveryStatus(
  db: Db,
  {
    overdueAfterMs = 60_000,
    outboxStaleAfterMs = 60_000,
    windowMs = 24 * 3_600_000,
    staleWorkerAfterMs = 60_000,
    runTypes,
  }: RecoveryStatusOptions = {},
): Promise<RecoveryStatus> {
  const types = runTypes ? [...runTypes] : null;
  const [row] = await db.$queryRaw<Record<keyof RecoveryStatus, bigint>[]>`
    WITH runs AS (
      SELECT id, state FROM "WorkflowRun"
      WHERE ${types}::text[] IS NULL OR type = ANY(${types}::text[])
    )
    SELECT
      (SELECT count(*) FROM "WorkflowStep" s JOIN runs r ON r.id = s."runId"
        WHERE s.state = 'leased' AND s."leaseExpiresAt" < clock_timestamp()) AS "expiredLeases",
      (SELECT count(*) FROM "WorkflowStep" s JOIN runs r ON r.id = s."runId"
        WHERE s.state = 'leased' AND s."lastError" LIKE ${POISON_MARKER + '%'}) AS "poisonSteps",
      (SELECT count(*) FROM "WorkflowStep" s JOIN runs r ON r.id = s."runId"
        WHERE s.state = 'pending' AND r.state = 'running'
          AND s."availableAt" < clock_timestamp() - make_interval(secs => ${secs(overdueAfterMs)})
      ) AS "overdueSteps",
      (SELECT count(*) FROM "StepAttempt" a JOIN runs r ON r.id = a."runId"
        WHERE a."outcomeUnknown"
          AND a."finishedAt" > clock_timestamp() - make_interval(secs => ${secs(windowMs)})
      ) AS "outcomeUnknown",
      (SELECT count(*) FROM "OutboxMessage" o
        WHERE o."dispatchedAt" IS NULL
          AND (${types}::text[] IS NULL OR o."runId" IN (SELECT id FROM runs))
          AND o."availableAt" < clock_timestamp() - make_interval(secs => ${secs(outboxStaleAfterMs)})
      ) AS "outboxBacklog",
      (SELECT count(*) FROM "WorkflowWorker"
        WHERE "stoppedAt" IS NULL
          AND "heartbeatAt" < clock_timestamp() - make_interval(secs => ${secs(staleWorkerAfterMs)})
      ) AS "staleWorkers"`;
  return Object.fromEntries(
    Object.entries(row!).map(([k, v]) => [k, Number(v)]),
  ) as unknown as RecoveryStatus;
}
