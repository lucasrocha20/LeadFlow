// Observability of the workflow engine (Phase 7, ADR 0011) against the real PostgreSQL test
// database: correlation ids, attempt metadata, structured log events, poison-step deferral,
// SQL metrics, run inspection and retention. Every test uses its own workflow types.
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import pino from 'pino';
import { afterAll, describe, expect, it } from 'vitest';
import { createAdminService } from '../../src/admin/service.js';
import { createDb } from '../../src/db.js';
import { createWorkflowEngine, type WorkflowEngineOptions } from '../../src/workflow/engine.js';
import { getRunDetail, listRuns, pruneFinishedRuns } from '../../src/workflow/inspect.js';
import { workflowMetrics } from '../../src/workflow/metrics.js';
import { POISON_MARKER, recoveryStatus } from '../../src/workflow/recovery.js';
import { PermanentError, RateLimitedError } from '../../src/workflow/retry.js';
import {
  SimulatedCrash,
  defineWorkflow,
  type StepHandler,
  type WorkflowDefinition,
} from '../../src/workflow/types.js';

const db = createDb(process.env['DATABASE_URL']!);
const types: string[] = [];
const workerIds: string[] = [];

afterAll(async () => {
  await db.workflowRun.deleteMany({ where: { type: { in: types } } });
  await db.workflowWorker.deleteMany({ where: { id: { in: workerIds } } });
  await db.$disconnect();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function flow(
  handlers: Record<string, StepHandler>,
  start: WorkflowDefinition['start'] = () => [{ key: 'only', handler: Object.keys(handlers)[0]! }],
) {
  const type = `test-obs-${randomUUID()}`;
  types.push(type);
  return defineWorkflow({ type, version: 1, start, handlers });
}

/** A logger whose JSON lines are kept in memory. */
function memoryLog() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      }
      done();
    },
  });
  return { log: pino({ level: 'debug' }, stream), lines };
}

function engine(defs: WorkflowDefinition[], opts: Partial<WorkflowEngineOptions> = {}) {
  const e = createWorkflowEngine({
    db,
    log: pino({ enabled: false }),
    definitions: defs as never,
    random: () => 0.5,
    ...opts,
  });
  workerIds.push(e.workerId);
  return e;
}

const stepOf = (runId: string, key = 'only') =>
  db.workflowStep.findFirstOrThrow({ where: { runId, key } });
const attemptsOf = (stepId: string) =>
  db.stepAttempt.findMany({ where: { stepId }, orderBy: { number: 'asc' } });

describe('correlation ids', () => {
  it('defaults to the run id; runs started from a step inherit the parent’s', async () => {
    const child = flow({ noop: { commit: async () => {} } });
    const parent = flow({
      spawn: {
        async commit(tx, ctx) {
          await e.start(
            child.type,
            {
              idempotencyKey: `child-of-${ctx.runId}`,
              input: {},
              correlationId: ctx.correlationId,
            },
            tx,
          );
        },
      },
    });
    const e = engine([parent, child]);
    const { runId } = await e.start(parent.type, { idempotencyKey: randomUUID(), input: {} });
    const run = await db.workflowRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.correlationId).toBe(runId);
    await e.executeStep((await stepOf(runId)).id);
    const spawned = await db.workflowRun.findFirstOrThrow({ where: { type: child.type } });
    expect(spawned.correlationId).toBe(runId);

    const given = `req-${randomUUID()}`;
    const other = await e.start(parent.type, {
      idempotencyKey: randomUUID(),
      input: {},
      correlationId: given,
    });
    expect(
      (await db.workflowRun.findUniqueOrThrow({ where: { id: other.runId } })).correlationId,
    ).toBe(given);
  });
});

describe('attempt metadata', () => {
  it('stores annotations with the attempt, and when a retry became due', async () => {
    let calls = 0;
    const def = flow({
      call: {
        retry: { maxAttempts: 3, initialDelayMs: 2_000 },
        async perform(ctx) {
          ctx.annotate({ provider: 'fake', attempt: ctx.attempt });
          if (++calls === 1) throw new Error('503 from provider');
          ctx.annotate({ externalId: 'ext-1' });
          return 'ok';
        },
        commit: async () => ({ output: 'done' }),
      },
    });
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: randomUUID(), input: {} });
    const step = await stepOf(runId);
    expect(await e.executeStep(step.id)).toMatchObject({ status: 'rescheduled' });
    const rescheduled = await stepOf(runId);
    await db.workflowStep.update({ where: { id: step.id }, data: { availableAt: new Date() } });
    expect(await e.executeStep(step.id)).toMatchObject({ status: 'completed' });

    const [first, second] = await attemptsOf(step.id);
    expect(first).toMatchObject({
      outcome: 'retryable_error',
      metadata: { provider: 'fake', attempt: 1 },
    });
    expect(first!.retryAt?.getTime()).toBe(rescheduled.availableAt.getTime());
    expect(second).toMatchObject({
      outcome: 'succeeded',
      retryAt: null,
      metadata: { provider: 'fake', attempt: 2, externalId: 'ext-1' },
    });
  });

  it('replaces oversized metadata with a marker', async () => {
    const def = flow({
      big: {
        async commit(_tx, ctx) {
          ctx.annotate({ blob: 'x'.repeat(10_000) });
        },
      },
    });
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: randomUUID(), input: {} });
    await e.executeStep((await stepOf(runId)).id);
    const [attempt] = await attemptsOf((await stepOf(runId)).id);
    expect(attempt!.metadata).toMatchObject({ truncated: true });
  });
});

describe('structured logs', () => {
  it('names every event and carries the execution context', async () => {
    const { log, lines } = memoryLog();
    let calls = 0;
    const def = flow({
      flaky: {
        retry: { maxAttempts: 3, initialDelayMs: 1 },
        async perform() {
          if (++calls === 1) throw new Error('transient');
        },
        commit: async () => {},
      },
    });
    const e = engine([def], { log });
    const { runId } = await e.start(def.type, {
      idempotencyKey: randomUUID(),
      input: {},
      correlationId: 'corr-1',
    });
    const step = await stepOf(runId);
    await e.executeStep(step.id);
    await sleep(5);
    await e.executeStep(step.id);

    const events = lines.map((l) => l['event']).filter(Boolean);
    expect(events).toEqual([
      'workflow.started',
      'step.attempt_failed',
      'step.rescheduled',
      'step.completed',
      'run.state_changed',
    ]);
    const completed = lines.find((l) => l['event'] === 'step.completed')!;
    expect(completed).toMatchObject({
      workflow: def.type,
      runId,
      stepId: step.id,
      stepKey: 'only',
      handler: 'flaky',
      attempt: 2,
      leaseVersion: 2,
      workerId: e.workerId,
      correlationId: 'corr-1',
      runState: 'completed',
    });
    expect(typeof completed['durationMs']).toBe('number');
    expect(lines.find((l) => l['event'] === 'run.state_changed')).toMatchObject({
      runId,
      from: 'running',
      to: 'completed',
    });
  });
});

describe('poison steps', () => {
  it('defers a step whose failure hook throws, then recovers it once the hook works', async () => {
    let hookBroken = true;
    const hookCalls: string[] = [];
    const def = flow({
      fragile: {
        retry: { maxAttempts: 1 },
        perform: async () => 'done',
        commit: async () => {},
        async onFailed(_tx, ctx) {
          hookCalls.push(ctx.stepId);
          if (hookBroken) throw new TypeError("Cannot read properties of undefined (reading 'x')");
        },
      },
    });
    const e = engine([def], {
      leaseMs: 200,
      heartbeatMs: 50,
      poisonDeferMs: 60_000,
      faults: {
        afterClaim: async () => {
          throw new SimulatedCrash('afterClaim');
        },
      },
    });
    const { runId } = await e.start(def.type, { idempotencyKey: randomUUID(), input: {} });
    const step = await stepOf(runId);
    expect(await e.executeStep(step.id)).toMatchObject({ status: 'crashed' });
    await sleep(300);

    // Out of attempts: failing it runs the hook, which throws. Deferred, not lost.
    expect(await e.reapExpiredLeases()).toMatchObject({ failed: 0, deferred: 1 });
    const deferred = await stepOf(runId);
    expect(deferred.state).toBe('leased');
    expect(deferred.lastError).toMatch(new RegExp(`^${POISON_MARKER}`));
    expect(deferred.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 50_000);
    expect(await recoveryStatus(db, { runTypes: [def.type] })).toMatchObject({
      expiredLeases: 0,
      poisonSteps: 1,
    });
    const metrics = await workflowMetrics(db, { runTypes: [def.type] });
    expect(metrics.scheduler.poisonSteps).toBe(1);

    // Not retried on the next pass.
    const callsBefore = hookCalls.length;
    expect(await e.reapExpiredLeases()).toMatchObject({ deferred: 0, failed: 0 });
    expect(hookCalls).toHaveLength(callsBefore);

    // The fix ships; the deferral runs out: the step fails with its hook, as designed.
    hookBroken = false;
    await db.workflowStep.update({
      where: { id: step.id },
      data: { leaseExpiresAt: new Date(Date.now() - 1_000) },
    });
    expect(await e.reapExpiredLeases()).toMatchObject({ failed: 1 });
    expect(await stepOf(runId)).toMatchObject({ state: 'failed' });
    expect(await db.workflowRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
      state: 'failed',
    });
    expect(await recoveryStatus(db, { runTypes: [def.type] })).toMatchObject({ poisonSteps: 0 });
  });
});

describe('metrics', () => {
  it('reports backlog, workers, attempts, retries and failures from the tables', async () => {
    let flakyCalls = 0;
    const def = flow(
      {
        ok: { commit: async () => {} },
        flaky: {
          retry: { maxAttempts: 3, initialDelayMs: 1 },
          async perform() {
            if (++flakyCalls === 1) throw new Error('flaky failure');
          },
          commit: async () => {},
        },
        limited: {
          async perform() {
            throw new RateLimitedError(60_000, 'slow down');
          },
          commit: async () => {},
        },
        broken: {
          async perform() {
            throw new PermanentError('rejected by provider');
          },
          commit: async () => {},
        },
      },
      (input) => [{ key: 'only', handler: (input as { handler: string }).handler }],
    );
    const e = engine([def]);
    const start = (handler: string) =>
      e.start(def.type, { idempotencyKey: randomUUID(), input: { handler } });
    const run = async (handler: string) => {
      const { runId } = await start(handler);
      const step = await stepOf(runId);
      await e.executeStep(step.id);
      return { runId, step };
    };

    await run('ok');
    const flaky = await run('flaky');
    await sleep(5);
    await e.executeStep(flaky.step.id);
    await run('limited');
    await run('broken');
    // Due, not picked up.
    await start('ok');
    await sleep(20);
    // Leased by a registered worker.
    const leasedRun = await start('ok');
    const lease = await e.claim((await stepOf(leasedRun.runId)).id);
    expect(lease).not.toBeNull();
    await db.workflowWorker.create({
      data: { id: e.workerId, host: 'test-host', pid: process.pid, workflows: [def.type] },
    });

    const m = await workflowMetrics(db, { runTypes: [def.type] });
    expect(m.scheduler).toMatchObject({
      dueSteps: 1,
      scheduledSteps: 1, // the rate-limited step
      leasedSteps: 1,
      expiredLeases: 0,
      poisonSteps: 0,
    });
    expect(m.scheduler.oldestDueAgeMs).toBeGreaterThanOrEqual(15);
    expect(m.workers.list.find((w) => w.id === e.workerId)).toMatchObject({
      status: 'active',
      leasedSteps: 1,
      host: 'test-host',
    });
    expect(m.attempts.byOutcome).toMatchObject({
      succeeded: 2,
      retryable_error: 1,
      rate_limited: 1,
      permanent_error: 1,
    });
    expect(m.attempts.total).toBe(5);
    expect(m.attempts.durationMs.p50).not.toBeNull();
    expect(m.retries).toMatchObject({
      retried: 1,
      rateLimited: 1,
      succeededAfterRetry: 1,
      outcomeUnknown: 0,
    });
    expect(m.failures).toMatchObject({
      failedRuns: 1,
      failedSteps: 1,
      byWorkflow: [{ workflow: def.type, handler: 'broken', failedSteps: 1 }],
    });
    expect(m.failures.topErrors.map((x) => x.error).sort()).toEqual(
      ['flaky failure', 'rejected by provider', 'slow down'].sort(),
    );
    expect(m.runs).toEqual([
      {
        workflow: def.type,
        // ok, flaky, limited, broken, a due one and a leased one; the last three still run.
        running: 3,
        paused: 0,
        completed: 2,
        failed: 1,
        cancelled: 0,
        startedInWindow: 6,
        completedInWindow: 2,
        failedInWindow: 1,
      },
    ]);
  });
});

describe('inspection', () => {
  it('lists runs with filters and stable pages; shows one run in full', async () => {
    const child = flow({ noop: { commit: async () => {} } });
    const def = flow({
      spawn: {
        async commit(tx, ctx) {
          ctx.annotate({ note: 'spawned' });
          await e.start(
            child.type,
            { idempotencyKey: `c-${ctx.runId}`, input: {}, correlationId: ctx.correlationId },
            tx,
          );
        },
      },
    });
    const e = engine([def, child]);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(
        (
          await e.start(def.type, {
            idempotencyKey: randomUUID(),
            input: {},
            subject: { type: 'thing', id: `t-${i}` },
          })
        ).runId,
      );
    }
    const first = await listRuns(db, { type: def.type, limit: 2 });
    expect(first.runs.map((r) => r.id)).toEqual([ids[4], ids[3]]);
    const second = await listRuns(db, { type: def.type, limit: 2, cursor: first.nextCursor! });
    expect(second.runs.map((r) => r.id)).toEqual([ids[2], ids[1]]);
    const third = await listRuns(db, { type: def.type, limit: 2, cursor: second.nextCursor! });
    expect(third.runs.map((r) => r.id)).toEqual([ids[0]]);
    expect(third.nextCursor).toBeNull();
    expect(first.runs[0]!.steps).toEqual({
      total: 1,
      byState: { pending: 1 },
      attempts: 0,
      failures: 0,
    });
    expect(
      (await listRuns(db, { type: def.type, subjectType: 'thing', subjectId: 't-3', limit: 10 }))
        .runs,
    ).toHaveLength(1);

    await e.executeStep((await stepOf(ids[0]!)).id);
    expect(
      (await listRuns(db, { type: def.type, state: ['completed'], limit: 10 })).runs.map(
        (r) => r.id,
      ),
    ).toEqual([ids[0]]);
    expect(
      (await listRuns(db, { correlationId: ids[0]!, limit: 10 })).runs.map((r) => r.type).sort(),
    ).toEqual([def.type, child.type].sort());

    const detail = await getRunDetail(db, ids[0]!);
    expect(detail!.run).toMatchObject({ id: ids[0], state: 'completed', correlationId: ids[0] });
    expect(detail!.steps[0]!.attempts).toMatchObject([
      { number: 1, outcome: 'succeeded', metadata: { note: 'spawned' } },
    ]);
    expect(detail!.steps[0]!.attempts[0]!.durationMs).toBeGreaterThanOrEqual(0);
    expect(detail!.correlated).toMatchObject([{ type: child.type, state: 'running' }]);
    // The child's first step was announced in the outbox and nothing dispatched it.
    const childDetail = await getRunDetail(db, detail!.correlated[0]!.id);
    expect(childDetail!.pendingWakeups).toHaveLength(1);
    expect(await getRunDetail(db, randomUUID())).toBeNull();
  });
});

describe('retention', () => {
  it('deletes finished runs past the cutoff with their steps and attempts; keeps the rest', async () => {
    const def = flow({
      ok: { commit: async () => {} },
    });
    const e = engine([def]);
    // Terminal runs are immutable (trigger), so the cutoff falls between two real finishes.
    const finished = await e.start(def.type, { idempotencyKey: randomUUID(), input: {} });
    await e.executeStep((await stepOf(finished.runId)).id);
    const running = await e.start(def.type, { idempotencyKey: randomUUID(), input: {} });
    const finishedStep = await stepOf(finished.runId);
    await sleep(50);
    const [{ cutoff } = { cutoff: new Date() }] = await db.$queryRaw<
      { cutoff: Date }[]
    >`SELECT now() AS cutoff`;
    await sleep(50);
    const recent = await e.start(def.type, { idempotencyKey: randomUUID(), input: {} });
    await e.executeStep((await stepOf(recent.runId)).id);

    expect(await pruneFinishedRuns(db, cutoff, { runTypes: [def.type], batchSize: 1 })).toBe(1);
    expect(await db.workflowRun.findUnique({ where: { id: finished.runId } })).toBeNull();
    expect(await db.stepAttempt.count({ where: { stepId: finishedStep.id } })).toBe(0);
    expect(await db.workflowRun.findUnique({ where: { id: recent.runId } })).not.toBeNull();
    expect(await db.workflowRun.findUnique({ where: { id: running.runId } })).not.toBeNull();
  });
});

describe('operator run control (admin service)', () => {
  it('maps the engine: ok, not_found, and conflict for a transition the run can’t make', async () => {
    const def = flow({ ok: { commit: async () => {} } });
    const e = engine([def]);
    const service = createAdminService({
      db,
      crm: {} as never,
      defaultCountry: 'BR',
      queue: {} as never,
      monitor: {} as never,
      thresholds: {} as never,
      workflows: { engineMode: true, starters: {} as never, engine: e },
    });
    const { runId } = await e.start(def.type, { idempotencyKey: randomUUID(), input: {} });
    expect(await service.controlWorkflowRun(runId, 'pause')).toEqual({
      status: 'ok',
      changed: true,
      state: 'paused',
    });
    expect(await service.controlWorkflowRun(runId, 'retry')).toEqual({
      status: 'conflict',
      current: 'paused',
    });
    expect(await service.controlWorkflowRun(runId, 'resume')).toMatchObject({
      status: 'ok',
      state: 'running',
    });
    expect(await service.controlWorkflowRun(runId, 'cancel', 'test')).toMatchObject({
      status: 'ok',
      state: 'cancelled',
    });
    expect(await service.controlWorkflowRun(runId, 'resume')).toEqual({
      status: 'conflict',
      current: 'cancelled',
    });
    expect(await service.controlWorkflowRun(randomUUID(), 'cancel')).toEqual({
      status: 'not_found',
    });
  });
});
