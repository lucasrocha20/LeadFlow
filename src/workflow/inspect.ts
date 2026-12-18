import type { Db } from '../db.js';
import type { Prisma, WorkflowRunState } from '../generated/prisma/client.js';

// Read-only inspection of workflow runs (ADR 0011): the admin API's view of execution history.

export interface RunFilters {
  type?: string;
  state?: WorkflowRunState[];
  subjectType?: string;
  subjectId?: string;
  correlationId?: string;
  /** Only runs created at or after / before these times. */
  createdFrom?: Date;
  createdTo?: Date;
  limit: number;
  cursor?: string;
}

export class InvalidRunCursorError extends Error {}

// Newest first, keyset-paginated on (createdAt, id): pages stay stable as runs are created.
const encodeCursor = (run: { createdAt: Date; id: string }) =>
  Buffer.from(`${run.createdAt.toISOString()}|${run.id}`).toString('base64url');

function decodeCursor(cursor: string): { createdAt: Date; id: string } | null {
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const createdAt = new Date(at ?? '');
  return id && !Number.isNaN(createdAt.getTime()) ? { createdAt, id } : null;
}

/** Runs matching the filters, with a summary of their steps; no inputs, outputs or attempts. */
export async function listRuns(db: Db, filters: RunFilters) {
  const after = filters.cursor ? decodeCursor(filters.cursor) : undefined;
  if (after === null) throw new InvalidRunCursorError('Invalid cursor');
  const where: Prisma.WorkflowRunWhereInput = {
    ...(filters.type && { type: filters.type }),
    ...(filters.state && { state: { in: filters.state } }),
    ...(filters.subjectType && { subjectType: filters.subjectType }),
    ...(filters.subjectId && { subjectId: filters.subjectId }),
    ...(filters.correlationId && { correlationId: filters.correlationId }),
    ...((filters.createdFrom || filters.createdTo) && {
      createdAt: { gte: filters.createdFrom, lt: filters.createdTo },
    }),
    ...(after && {
      OR: [
        { createdAt: { lt: after.createdAt } },
        { createdAt: after.createdAt, id: { lt: after.id } },
      ],
    }),
  };
  const rows = await db.workflowRun.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: filters.limit + 1,
    select: {
      id: true,
      type: true,
      version: true,
      state: true,
      idempotencyKey: true,
      singletonKey: true,
      subjectType: true,
      subjectId: true,
      correlationId: true,
      error: true,
      createdAt: true,
      updatedAt: true,
      finishedAt: true,
      steps: { select: { state: true, attempts: true, failures: true } },
    },
  });
  const runs = rows.slice(0, filters.limit).map(({ steps, ...run }) => ({
    ...run,
    steps: {
      total: steps.length,
      byState: steps.reduce<Record<string, number>>((acc, step) => {
        acc[step.state] = (acc[step.state] ?? 0) + 1;
        return acc;
      }, {}),
      attempts: steps.reduce((sum, step) => sum + step.attempts, 0),
      failures: steps.reduce((sum, step) => sum + step.failures, 0),
    },
  }));
  const last = runs.at(-1);
  return { runs, nextCursor: rows.length > filters.limit && last ? encodeCursor(last) : null };
}

const MAX_RELATED = 100;

/**
 * One run in full: its steps in order with every attempt (and the attempt's duration), the
 * outbox wake-ups not yet dispatched, and the other runs sharing its correlation id. Null when
 * it doesn't exist.
 */
export async function getRunDetail(db: Db, runId: string) {
  const run = await db.workflowRun.findUnique({
    where: { id: runId },
    include: {
      steps: {
        orderBy: [{ createdAt: 'asc' }, { key: 'asc' }],
        include: { attemptHistory: { orderBy: { number: 'asc' } } },
      },
      outbox: {
        where: { dispatchedAt: null },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          topic: true,
          payload: true,
          availableAt: true,
          attempts: true,
          lastError: true,
        },
      },
    },
  });
  if (!run) return null;
  const related = run.correlationId
    ? await db.workflowRun.findMany({
        where: { correlationId: run.correlationId, id: { not: run.id } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: MAX_RELATED,
        select: { id: true, type: true, state: true, createdAt: true, finishedAt: true },
      })
    : [];
  const { steps, outbox, ...rest } = run;
  return {
    run: rest,
    steps: steps.map(({ attemptHistory, ...step }) => ({
      ...step,
      attempts: attemptHistory.map((attempt) => ({
        ...attempt,
        durationMs: attempt.finishedAt
          ? attempt.finishedAt.getTime() - attempt.startedAt.getTime()
          : null,
      })),
    })),
    pendingWakeups: outbox.map((m) => ({ ...m, id: m.id.toString() })),
    correlated: related,
  };
}

/**
 * Deletes terminal runs (completed, failed, cancelled) that finished before `before`, in
 * batches; steps, attempts and outbox rows cascade (ADR 0011). Returns the number deleted.
 */
export async function pruneFinishedRuns(
  db: Db,
  before: Date,
  { batchSize = 500, runTypes }: { batchSize?: number; runTypes?: readonly string[] } = {},
): Promise<number> {
  const types = runTypes ? [...runTypes] : null;
  let total = 0;
  for (;;) {
    const deleted = await db.$executeRaw`
      DELETE FROM "WorkflowRun" WHERE id IN (
        SELECT id FROM "WorkflowRun"
        WHERE state IN ('completed', 'failed', 'cancelled') AND "finishedAt" < ${before}
          AND (${types}::text[] IS NULL OR type = ANY(${types}::text[]))
        ORDER BY "finishedAt"
        LIMIT ${batchSize})`;
    total += deleted;
    if (deleted < batchSize) return total;
  }
}
