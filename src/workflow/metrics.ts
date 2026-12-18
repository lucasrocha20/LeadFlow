import type { Db } from '../db.js';
import { POISON_MARKER } from './recovery.js';

// Workflow metrics (ADR 0011), computed on request from the workflow tables. Those tables are
// the source of truth and shared by every worker, so the numbers hold across processes and
// restarts. Current gauges (backlog, leases, workers) are read now; counters (attempts,
// retries, failures) cover the window [from, to).

export interface WorkflowMetricsOptions {
  /** Window for the counters. Default: the last hour. */
  windowMs?: number;
  /** Only runs of these workflow types (default: all). */
  runTypes?: readonly string[];
  /** A worker whose heartbeat is older than this is stale. Default 60 s. */
  staleWorkerAfterMs?: number;
  /** How many distinct errors to list. Default 10. */
  topErrors?: number;
}

export interface WorkflowMetrics {
  window: { from: Date; to: Date };
  /** Is work being picked up? Gauges, now. */
  scheduler: {
    /** Pending steps of running runs that are due: waiting for a worker. */
    dueSteps: number;
    /** How long the oldest due step has been waiting (ms); 0 when none. The scheduling lag. */
    oldestDueAgeMs: number;
    /** Pending steps scheduled for later (backoff, quiet hours, follow-up delays). */
    scheduledSteps: number;
    leasedSteps: number;
    /** Leased past their expiry, not reaped yet. */
    expiredLeases: number;
    /** Deferred by the reaper: their recovery throws (ADR 0011). */
    poisonSteps: number;
    outboxPending: number;
    oldestOutboxAgeMs: number;
  };
  /** Who is doing the work. Gauges, now. */
  workers: {
    active: number;
    stale: number;
    list: {
      id: string;
      host: string;
      pid: number;
      workflows: string[];
      startedAt: Date;
      heartbeatAt: Date;
      stoppedAt: Date | null;
      status: 'active' | 'stale' | 'stopped';
      leasedSteps: number;
    }[];
  };
  /** Attempts that ended in the window, by outcome, and their duration. */
  attempts: {
    total: number;
    byOutcome: Record<string, number>;
    durationMs: { p50: number | null; p95: number | null; max: number | null };
  };
  /** What the retry machinery did in the window. */
  retries: {
    /** Attempts that failed and were rescheduled with backoff (budget charged). */
    retried: number;
    /** Rescheduled after a rate limit (no budget charged). */
    rateLimited: number;
    /** Leases that expired and were handed to another attempt. */
    leasesReassigned: number;
    /** Attempts that may have reached an external system without committing. */
    outcomeUnknown: number;
    /** Steps that completed in the window after more than one attempt. */
    succeededAfterRetry: number;
  };
  /** What failed in the window. */
  failures: {
    failedRuns: number;
    failedSteps: number;
    byWorkflow: { workflow: string; handler: string; failedSteps: number }[];
    topErrors: { workflow: string; handler: string; error: string; count: number }[];
  };
  /** Runs per type: current states (gauges) and starts/finishes in the window. */
  runs: {
    workflow: string;
    running: number;
    paused: number;
    completed: number;
    failed: number;
    cancelled: number;
    startedInWindow: number;
    completedInWindow: number;
    failedInWindow: number;
  }[];
}

const n = (v: bigint | number | null | undefined) => (v == null ? 0 : Number(v));
const secs = (ms: number) => ms / 1000;
/** Errors are grouped by their first 200 characters (attempt numbers etc. vary at the end). */
const ERROR_PREFIX = 200;

export async function workflowMetrics(
  db: Db,
  {
    windowMs = 3_600_000,
    runTypes,
    staleWorkerAfterMs = 60_000,
    topErrors = 10,
  }: WorkflowMetricsOptions = {},
): Promise<WorkflowMetrics> {
  const types = runTypes ? [...runTypes] : null;
  return db.$transaction(
    async (tx) => {
      // One snapshot, one clock: every query sees the same data and `now()`.
      const [clock] = await tx.$queryRaw<{ to: Date }[]>`SELECT now() AS "to"`;
      const to = clock!.to;
      const from = new Date(to.getTime() - windowMs);

      const [scheduler] = await tx.$queryRaw<Record<string, bigint | number | null>[]>`
        WITH runs AS (
          SELECT id, state FROM "WorkflowRun"
          WHERE ${types}::text[] IS NULL OR type = ANY(${types}::text[]))
        SELECT
          count(*) FILTER (WHERE s.state = 'pending' AND r.state = 'running'
            AND s."availableAt" <= now()) AS "dueSteps",
          COALESCE(EXTRACT(EPOCH FROM now() - min(s."availableAt") FILTER (
            WHERE s.state = 'pending' AND r.state = 'running' AND s."availableAt" <= now()))
            * 1000, 0) AS "oldestDueAgeMs",
          count(*) FILTER (WHERE s.state = 'pending' AND s."availableAt" > now())
            AS "scheduledSteps",
          count(*) FILTER (WHERE s.state = 'leased') AS "leasedSteps",
          count(*) FILTER (WHERE s.state = 'leased' AND s."leaseExpiresAt" < now())
            AS "expiredLeases",
          count(*) FILTER (WHERE s.state = 'leased' AND s."lastError" LIKE ${POISON_MARKER + '%'})
            AS "poisonSteps"
        FROM "WorkflowStep" s JOIN runs r ON r.id = s."runId"
        WHERE s.state IN ('pending', 'leased')`;
      const [outbox] = await tx.$queryRaw<Record<string, bigint | number | null>[]>`
        SELECT count(*) AS "outboxPending",
          COALESCE(EXTRACT(EPOCH FROM now() - min(o."availableAt") FILTER (
            WHERE o."availableAt" <= now())) * 1000, 0) AS "oldestOutboxAgeMs"
        FROM "OutboxMessage" o JOIN "WorkflowRun" r ON r.id = o."runId"
        WHERE o."dispatchedAt" IS NULL
          AND (${types}::text[] IS NULL OR r.type = ANY(${types}::text[]))`;

      const workerRows = await tx.$queryRaw<
        {
          id: string;
          host: string;
          pid: number;
          workflows: string[];
          startedAt: Date;
          heartbeatAt: Date;
          stoppedAt: Date | null;
          stale: boolean;
          leasedSteps: bigint;
        }[]
      >`
        SELECT w.id, w.host, w.pid, w.workflows, w."startedAt", w."heartbeatAt", w."stoppedAt",
          w."heartbeatAt" < now() - make_interval(secs => ${secs(staleWorkerAfterMs)}) AS stale,
          (SELECT count(*) FROM "WorkflowStep" s
            WHERE s.state = 'leased' AND s."leaseOwner" = w.id) AS "leasedSteps"
        FROM "WorkflowWorker" w
        WHERE w."stoppedAt" IS NULL OR w."stoppedAt" > ${from}
        ORDER BY w."startedAt" DESC
        LIMIT 200`;
      const workers = workerRows.map((w) => ({
        id: w.id,
        host: w.host,
        pid: w.pid,
        workflows: w.workflows,
        startedAt: w.startedAt,
        heartbeatAt: w.heartbeatAt,
        stoppedAt: w.stoppedAt,
        status: (w.stoppedAt ? 'stopped' : w.stale ? 'stale' : 'active') as
          'active' | 'stale' | 'stopped',
        leasedSteps: n(w.leasedSteps),
      }));

      const attemptRows = await tx.$queryRaw<{ outcome: string; count: bigint }[]>`
        SELECT a.outcome::text AS outcome, count(*) AS count
        FROM "StepAttempt" a JOIN "WorkflowRun" r ON r.id = a."runId"
        WHERE a."finishedAt" >= ${from} AND a."finishedAt" < ${to}
          AND (${types}::text[] IS NULL OR r.type = ANY(${types}::text[]))
        GROUP BY a.outcome`;
      const [attemptStats] = await tx.$queryRaw<Record<string, bigint | number | null>[]>`
        SELECT
          percentile_cont(0.5) WITHIN GROUP (ORDER BY d) AS p50,
          percentile_cont(0.95) WITHIN GROUP (ORDER BY d) AS p95,
          max(d) AS max,
          count(*) FILTER (WHERE "outcomeUnknown") AS "outcomeUnknown",
          count(*) FILTER (WHERE outcome = 'lease_expired' AND "retryAt" IS NOT NULL)
            AS "leasesReassigned",
          count(*) FILTER (WHERE outcome IN ('retryable_error', 'timed_out')
            AND "retryAt" IS NOT NULL) AS retried,
          count(*) FILTER (WHERE outcome = 'succeeded' AND number > 1) AS "succeededAfterRetry"
        FROM (
          SELECT a.*, EXTRACT(EPOCH FROM a."finishedAt" - a."startedAt") * 1000 AS d
          FROM "StepAttempt" a JOIN "WorkflowRun" r ON r.id = a."runId"
          WHERE a."finishedAt" >= ${from} AND a."finishedAt" < ${to}
            AND (${types}::text[] IS NULL OR r.type = ANY(${types}::text[]))) a`;

      const failedByWorkflow = await tx.$queryRaw<
        { workflow: string; handler: string; failedSteps: bigint }[]
      >`
        SELECT r.type AS workflow, s.handler, count(*) AS "failedSteps"
        FROM "WorkflowStep" s JOIN "WorkflowRun" r ON r.id = s."runId"
        WHERE s.state = 'failed' AND s."finishedAt" >= ${from} AND s."finishedAt" < ${to}
          AND (${types}::text[] IS NULL OR r.type = ANY(${types}::text[]))
        GROUP BY r.type, s.handler
        ORDER BY count(*) DESC, r.type, s.handler`;
      const errorRows = await tx.$queryRaw<
        { workflow: string; handler: string; error: string; count: bigint }[]
      >`
        SELECT r.type AS workflow, s.handler, left(a.error, ${ERROR_PREFIX}) AS error,
          count(*) AS count
        FROM "StepAttempt" a
          JOIN "WorkflowStep" s ON s.id = a."stepId"
          JOIN "WorkflowRun" r ON r.id = a."runId"
        WHERE a.error IS NOT NULL AND a."finishedAt" >= ${from} AND a."finishedAt" < ${to}
          AND (${types}::text[] IS NULL OR r.type = ANY(${types}::text[]))
        GROUP BY 1, 2, 3
        ORDER BY count(*) DESC, 1, 2, 3
        LIMIT ${topErrors}`;

      const runRows = await tx.$queryRaw<Record<string, bigint | string>[]>`
        SELECT type AS workflow,
          count(*) FILTER (WHERE state = 'running') AS running,
          count(*) FILTER (WHERE state = 'paused') AS paused,
          count(*) FILTER (WHERE state = 'completed') AS completed,
          count(*) FILTER (WHERE state = 'failed') AS failed,
          count(*) FILTER (WHERE state = 'cancelled') AS cancelled,
          count(*) FILTER (WHERE "createdAt" >= ${from} AND "createdAt" < ${to})
            AS "startedInWindow",
          count(*) FILTER (WHERE state = 'completed'
            AND "finishedAt" >= ${from} AND "finishedAt" < ${to}) AS "completedInWindow",
          count(*) FILTER (WHERE state = 'failed'
            AND "finishedAt" >= ${from} AND "finishedAt" < ${to}) AS "failedInWindow"
        FROM "WorkflowRun"
        WHERE ${types}::text[] IS NULL OR type = ANY(${types}::text[])
        GROUP BY type
        ORDER BY type`;

      const byOutcome = Object.fromEntries(attemptRows.map((r) => [r.outcome, n(r.count)]));
      const runs = runRows.map((r) => ({
        workflow: String(r['workflow']),
        running: n(r['running'] as bigint),
        paused: n(r['paused'] as bigint),
        completed: n(r['completed'] as bigint),
        failed: n(r['failed'] as bigint),
        cancelled: n(r['cancelled'] as bigint),
        startedInWindow: n(r['startedInWindow'] as bigint),
        completedInWindow: n(r['completedInWindow'] as bigint),
        failedInWindow: n(r['failedInWindow'] as bigint),
      }));
      const round = (v: unknown) => (v == null ? null : Math.round(Number(v)));

      return {
        window: { from, to },
        scheduler: {
          dueSteps: n(scheduler!['dueSteps']),
          oldestDueAgeMs: Math.round(n(scheduler!['oldestDueAgeMs'])),
          scheduledSteps: n(scheduler!['scheduledSteps']),
          leasedSteps: n(scheduler!['leasedSteps']),
          expiredLeases: n(scheduler!['expiredLeases']),
          poisonSteps: n(scheduler!['poisonSteps']),
          outboxPending: n(outbox!['outboxPending']),
          oldestOutboxAgeMs: Math.round(n(outbox!['oldestOutboxAgeMs'])),
        },
        workers: {
          active: workers.filter((w) => w.status === 'active').length,
          stale: workers.filter((w) => w.status === 'stale').length,
          list: workers,
        },
        attempts: {
          total: Object.values(byOutcome).reduce((a, b) => a + b, 0),
          byOutcome,
          durationMs: {
            p50: round(attemptStats!['p50']),
            p95: round(attemptStats!['p95']),
            max: round(attemptStats!['max']),
          },
        },
        retries: {
          retried: n(attemptStats!['retried']),
          rateLimited: byOutcome['rate_limited'] ?? 0,
          leasesReassigned: n(attemptStats!['leasesReassigned']),
          outcomeUnknown: n(attemptStats!['outcomeUnknown']),
          succeededAfterRetry: n(attemptStats!['succeededAfterRetry']),
        },
        failures: {
          failedRuns: runs.reduce((sum, r) => sum + r.failedInWindow, 0),
          failedSteps: failedByWorkflow.reduce((sum, r) => sum + n(r.failedSteps), 0),
          byWorkflow: failedByWorkflow.map((r) => ({
            workflow: r.workflow,
            handler: r.handler,
            failedSteps: n(r.failedSteps),
          })),
          topErrors: errorRows.map((r) => ({
            workflow: r.workflow,
            handler: r.handler,
            error: r.error,
            count: n(r.count),
          })),
        },
        runs,
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
