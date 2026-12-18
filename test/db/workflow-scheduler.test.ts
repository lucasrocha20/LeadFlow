// Scheduling and worker coordination of the workflow engine (Phase 3) against the real
// PostgreSQL test database (and Redis for wake-ups): due-step discovery, concurrent claims,
// leases with heartbeats, expiry and safe reassignment, fencing of stale workers, timeouts,
// the worker registry, graceful shutdown, and BullMQ as a wake-up transport only.
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import pino from 'pino';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../../src/db.js';
import { createBullmqWakeups } from '../../src/workflow/bullmqTransport.js';
import { createOutboxDispatcher } from '../../src/workflow/outbox.js';
import { createWorkflowEngine, type WorkflowEngineOptions } from '../../src/workflow/engine.js';
import { expireLease, findExpiredLeases, renewLease } from '../../src/workflow/repository.js';
import {
  defineWorkflow,
  type StepHandler,
  type WakeupTransport,
  type WorkflowDefinition,
} from '../../src/workflow/types.js';
import { createWorkflowWorker, findStaleWorkers } from '../../src/workflow/worker.js';
import { deleteKeys, testPrefix } from './support.js';

const db = createDb(process.env['DATABASE_URL']!);
const log = pino({ enabled: false });
const types: string[] = [];
const workerIds: string[] = [];
const extraDbs: Db[] = [];

afterAll(async () => {
  await db.workflowRun.deleteMany({ where: { type: { in: types } } });
  await db.workflowWorker.deleteMany({ where: { id: { in: workerIds } } });
  await Promise.all(extraDbs.map((d) => d.$disconnect()));
  await db.$disconnect();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function flow(
  handlers: Record<string, StepHandler>,
  start: WorkflowDefinition['start'] = () => [{ key: 'only', handler: Object.keys(handlers)[0]! }],
) {
  const type = `test-sched-${randomUUID()}`;
  types.push(type);
  return defineWorkflow({ type, version: 1, start, handlers });
}

/**
 * An engine (with its own connection pool when `ownDb`, like a separate worker process). These
 * tests are about coordination, so retries are immediate unless a test sets a policy; backoff
 * is tested in workflow-reliability.test.ts.
 */
function engine(
  defs: WorkflowDefinition[],
  opts: Partial<WorkflowEngineOptions> = {},
  ownDb = false,
) {
  const database = ownDb ? createDb(process.env['DATABASE_URL']!) : db;
  if (ownDb) extraDbs.push(database);
  const e = createWorkflowEngine({
    db: database,
    log,
    definitions: defs as never,
    ...opts,
    retry: { initialDelayMs: 0, ...opts.retry },
  });
  workerIds.push(e.workerId);
  return { engine: e, db: database };
}

async function waitFor<T>(
  what: string,
  check: () => Promise<T | false | null | undefined>,
  ms = 10_000,
) {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

const stepOf = (runId: string, key = 'only') =>
  db.workflowStep.findFirstOrThrow({ where: { runId, key } });
const attemptsOf = async (stepId: string) =>
  (await db.stepAttempt.findMany({ where: { stepId }, orderBy: { number: 'asc' } })).map((a) => [
    a.number,
    a.outcome,
  ]);
const noop: StepHandler = { commit: async () => {} };

describe('due-step discovery and claiming', () => {
  it('claims due pending steps of running runs, oldest first, up to the limit, own handlers only', async () => {
    const def = flow({ noop });
    const other = flow({ noop });
    const { engine: e } = engine([def]);
    const { engine: o } = engine([other]);
    const now = Date.now();
    const runs: string[] = [];
    for (const offset of [-3000, -2000, -1000]) {
      const { runId } = await e.start(def.type, { idempotencyKey: `due${offset}`, input: {} });
      await db.workflowStep.updateMany({
        where: { runId },
        data: { availableAt: new Date(now + offset) },
      });
      runs.push(runId);
    }
    const future = await e.start(def.type, { idempotencyKey: 'future', input: {} });
    await db.workflowStep.updateMany({
      where: { runId: future.runId },
      data: { availableAt: new Date(now + 60_000) },
    });
    const paused = await e.start(def.type, { idempotencyKey: 'paused', input: {} });
    await e.pause(paused.runId);
    await o.start(other.type, { idempotencyKey: 'other', input: {} });

    const first = await e.claimDue(2);
    expect(first.map((l) => l.runId)).toEqual(runs.slice(0, 2));
    expect(
      first.every((l) => l.leaseVersion === 1 && l.attempt === 1 && l.workerId === e.workerId),
    ).toBe(true);
    const second = await e.claimDue(10);
    expect(second.map((l) => l.runId)).toEqual([runs[2]]);
    expect(await e.claimDue(10)).toEqual([]);

    const leased = await db.workflowStep.findMany({ where: { runId: { in: runs } } });
    for (const s of leased) {
      expect(s).toMatchObject({ state: 'leased', leaseOwner: e.workerId, attempts: 1 });
      expect(s.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    }
  });

  it('gives concurrent claimers (separate connection pools) disjoint steps', async () => {
    const def = flow({ noop });
    const { engine: starter } = engine([def]);
    for (let i = 0; i < 60; i++)
      await starter.start(def.type, { idempotencyKey: `c${i}`, input: {} });
    const claimers = Array.from({ length: 4 }, () => engine([def], {}, true).engine);
    const claimed = await Promise.all(
      claimers.map(async (c) => {
        const mine: string[] = [];
        for (;;) {
          const batch = await c.claimDue(5);
          if (batch.length === 0) return mine;
          mine.push(...batch.map((l) => l.stepId));
        }
      }),
    );
    const all = claimed.flat();
    expect(all).toHaveLength(60);
    expect(new Set(all).size).toBe(60);
    expect(claimed.filter((c) => c.length > 0).length).toBeGreaterThan(1);
    const attempts = await db.stepAttempt.groupBy({
      by: ['stepId'],
      where: { stepId: { in: all } },
      _count: true,
    });
    expect(attempts.every((a) => a._count === 1)).toBe(true);
  });
});

describe('workers running concurrently', () => {
  it('three workers complete 40 two-step runs; no step is ever executed by two at once', async () => {
    const running = new Set<string>();
    const violations: string[] = [];
    const executions = new Map<string, number>();
    const work: StepHandler = {
      perform: async (ctx) => {
        if (running.has(ctx.stepId)) violations.push(ctx.stepId);
        running.add(ctx.stepId);
        executions.set(ctx.stepId, (executions.get(ctx.stepId) ?? 0) + 1);
        await sleep(5 + Math.random() * 20);
        running.delete(ctx.stepId);
      },
      commit: async (_tx, ctx) =>
        ctx.stepKey === 'first' ? { next: [{ key: 'second', handler: 'work' }] } : {},
    };
    const def = flow({ work }, () => [{ key: 'first', handler: 'work' }]);
    const workers = Array.from({ length: 3 }, () => {
      const { engine: e, db: d } = engine([def], {}, true);
      return createWorkflowWorker({
        db: d,
        engine: e,
        log,
        concurrency: 4,
        poll: { minMs: 20, maxMs: 100 },
      });
    });
    const { engine: starter } = engine([def]);
    const runIds: string[] = [];
    for (let i = 0; i < 40; i++) {
      runIds.push((await starter.start(def.type, { idempotencyKey: `w${i}`, input: {} })).runId);
    }
    await Promise.all(workers.map((w) => w.start()));
    try {
      await waitFor(
        'all runs completed',
        async () =>
          (await db.workflowRun.count({ where: { id: { in: runIds }, state: 'completed' } })) ===
          40,
        30_000,
      );
    } finally {
      await Promise.all(workers.map((w) => w.stop()));
    }
    expect(violations).toEqual([]);
    expect(executions.size).toBe(80);
    expect([...executions.values()].every((n) => n === 1)).toBe(true);
    const attempts = await db.stepAttempt.findMany({ where: { runId: { in: runIds } } });
    expect(attempts).toHaveLength(80);
    expect(attempts.every((a) => a.outcome === 'succeeded')).toBe(true);
    expect(new Set(attempts.map((a) => a.workerId)).size).toBeGreaterThan(1);
  });
});

describe('leases', () => {
  it('heartbeats keep a long step leased; a concurrent reaper leaves it alone', async () => {
    let performed = 0;
    const def = flow({
      slow: {
        perform: async () => {
          performed++;
          await sleep(1500);
        },
        commit: async () => {},
      },
    });
    const { engine: worker } = engine([def], { leaseMs: 600, heartbeatMs: 150 });
    const { engine: reaper } = engine([def], {}, true);
    const { runId } = await worker.start(def.type, { idempotencyKey: 'hb', input: {} });
    const step = await stepOf(runId);
    let reaping = true;
    const reaps: number[] = [];
    const reaperLoop = (async () => {
      while (reaping) {
        const r = await reaper.reapExpiredLeases();
        reaps.push(r.reassigned + r.failed + r.cancelled);
        await sleep(100);
      }
    })();
    const outcome = await worker.executeStep(step.id);
    reaping = false;
    await reaperLoop;
    expect(outcome).toEqual({ status: 'completed', runState: 'completed' });
    expect(performed).toBe(1);
    expect(await attemptsOf(step.id)).toEqual([[1, 'succeeded']]);
    expect(reaps.length).toBeGreaterThan(5);
    expect(reaps.every((n) => n === 0)).toBe(true);
  });

  it('reassigns an expired lease; the stalled worker is fenced out and never performs', async () => {
    const performedBy: string[] = [];
    const def = flow({
      work: {
        perform: async (ctx) => {
          performedBy.push(String(ctx.attempt));
        },
        commit: async () => ({ output: { ok: true } }),
      },
    });
    const { engine: stalled } = engine([def], { leaseMs: 300, heartbeatMs: 100 });
    const { engine: healthy } = engine([def], {}, true);
    const { runId } = await stalled.start(def.type, { idempotencyKey: 'stall', input: {} });
    const [lease] = await stalled.claimDue(1);
    expect(lease).toBeDefined();
    // The worker stalls (GC pause, partition…) past its lease.
    await sleep(450);

    expect(await healthy.reapExpiredLeases()).toEqual({
      reassigned: 1,
      failed: 0,
      cancelled: 0,
      deferred: 0,
    });
    const step = await stepOf(runId);
    expect(step).toMatchObject({ state: 'pending', failures: 1, leaseOwner: null });
    expect(step.lastError).toContain('lease expired');
    expect(await healthy.executeStep(step.id)).toEqual({
      status: 'completed',
      runState: 'completed',
    });
    expect((await stepOf(runId)).leaseVersion).toBe(2);

    // The stalled worker wakes up and tries to run its old lease.
    expect(await stalled.runLease(lease!)).toEqual({ status: 'lease_lost' });
    expect(performedBy).toEqual(['2']);
    expect(await attemptsOf(step.id)).toEqual([
      [1, 'lease_expired'],
      [2, 'succeeded'],
    ]);
  });

  it('a heartbeat that finds the lease gone aborts the attempt without waiting for perform', async () => {
    let signalAborted = false;
    const def = flow({
      hang: {
        perform: async (ctx) => {
          // Another worker takes the step over (as a reaper + claim would).
          await db.workflowStep.update({
            where: { id: ctx.stepId },
            data: { leaseVersion: { increment: 1 } },
          });
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener('abort', () => {
              signalAborted = true;
              resolve();
            });
            setTimeout(resolve, 10_000);
          });
        },
        commit: async () => {
          throw new Error('must not commit');
        },
      },
    });
    const { engine: e } = engine([def], { leaseMs: 600, heartbeatMs: 100 });
    const { runId } = await e.start(def.type, { idempotencyKey: 'gone', input: {} });
    const started = Date.now();
    expect(await e.executeStep((await stepOf(runId)).id)).toEqual({ status: 'lease_lost' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(signalAborted).toBe(true);
    expect((await stepOf(runId)).state).toBe('leased');
  });

  it('never takes away a lease renewed after the reaper read it as expired', async () => {
    const def = flow({ noop });
    const { engine: e } = engine([def], { leaseMs: 200, heartbeatMs: 50 });
    const { runId } = await e.start(def.type, { idempotencyKey: 'late-renewal', input: {} });
    const [lease] = await e.claimDue(1);
    await sleep(300);
    // The reaper reads the expired lease...
    const expired = await db.$transaction((tx) => findExpiredLeases(tx, 100, e.handlerKeys));
    const row = expired.find((r) => r.stepId === lease!.stepId)!;
    expect(row).toBeDefined();
    // ...the worker's late heartbeat lands first...
    expect(await db.$transaction((tx) => renewLease(tx, lease!, 30_000))).toBe(true);
    // ...so the reaper's fenced update must not match.
    expect(await db.$transaction((tx) => expireLease(tx, row, 'pending'))).toBeNull();
    expect(await stepOf(runId)).toMatchObject({ state: 'leased', failures: 0, leaseVersion: 1 });
    expect(await attemptsOf(lease!.stepId)).toEqual([[1, 'running']]);
  });

  it('fails the step (and runs onFailed) when an expiry exhausts the budget', async () => {
    const failures: string[] = [];
    const def = flow({
      fragile: {
        retry: { maxAttempts: 1 },
        commit: async () => {},
        onFailed: async (_tx, _ctx, error) => {
          failures.push(error.outcome);
        },
      },
    });
    const { engine: e } = engine([def], { leaseMs: 200, heartbeatMs: 50 });
    const { runId } = await e.start(def.type, { idempotencyKey: 'exhaust', input: {} });
    await e.claimDue(1);
    await sleep(300);
    expect(await e.reapExpiredLeases()).toEqual({
      reassigned: 0,
      failed: 1,
      cancelled: 0,
      deferred: 0,
    });
    expect(failures).toEqual(['lease_expired']);
    const run = await e.getRun(runId);
    expect(run!.state).toBe('failed');
    expect(run!.steps[0]).toMatchObject({ state: 'failed', failures: 1 });
    expect(run!.steps[0]!.attemptHistory.map((a) => a.outcome)).toEqual(['lease_expired']);
  });

  it('cancels a step whose lease expired after its run was cancelled', async () => {
    const def = flow({ noop });
    const { engine: e } = engine([def], { leaseMs: 200, heartbeatMs: 50 });
    const { runId } = await e.start(def.type, { idempotencyKey: 'cancelled-run', input: {} });
    await e.claimDue(1);
    await e.cancel(runId, 'test');
    await sleep(300);
    expect(await e.reapExpiredLeases()).toEqual({
      reassigned: 0,
      failed: 0,
      cancelled: 1,
      deferred: 0,
    });
    expect((await stepOf(runId)).state).toBe('cancelled');
  });

  it('concurrent reapers recover each expired lease exactly once', async () => {
    const def = flow({ noop });
    const { engine: e } = engine([def], { leaseMs: 200, heartbeatMs: 50 });
    const runIds: string[] = [];
    for (let i = 0; i < 10; i++)
      runIds.push((await e.start(def.type, { idempotencyKey: `r${i}`, input: {} })).runId);
    expect(await e.claimDue(10)).toHaveLength(10);
    await sleep(300);
    const reapers = Array.from({ length: 3 }, () => engine([def], {}, true).engine);
    const results = await Promise.all(reapers.map((r) => r.reapExpiredLeases()));
    expect(results.reduce((n, r) => n + r.reassigned, 0)).toBe(10);
    const steps = await db.workflowStep.findMany({ where: { runId: { in: runIds } } });
    expect(steps.every((s) => s.state === 'pending' && s.failures === 1)).toBe(true);
    const outcomes = await db.stepAttempt.findMany({ where: { runId: { in: runIds } } });
    expect(outcomes.map((a) => a.outcome)).toEqual(Array(10).fill('lease_expired'));
  });
});

describe('execution timeouts', () => {
  it('retries a timed-out attempt within the budget, then completes', async () => {
    let calls = 0;
    const def = flow({
      sometimesHangs: {
        timeoutMs: 200,
        retry: { maxAttempts: 2 },
        perform: async () => {
          calls++;
          if (calls === 1) await sleep(3_000);
        },
        commit: async () => {},
      },
    });
    const { engine: e } = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'timeout', input: {} });
    const step = await stepOf(runId);
    const started = Date.now();
    expect(await e.executeStep(step.id)).toMatchObject({
      status: 'rescheduled',
      reason: 'timed_out',
    });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(await e.executeStep(step.id)).toEqual({ status: 'completed', runState: 'completed' });
    expect(await attemptsOf(step.id)).toEqual([
      [1, 'timed_out'],
      [2, 'succeeded'],
    ]);
  });

  it('fails the step and the run when the last attempt times out', async () => {
    const def = flow({
      hangs: {
        timeoutMs: 100,
        retry: { maxAttempts: 1 },
        perform: () => sleep(3_000),
        commit: async () => {},
      },
    });
    const { engine: e } = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'timeout-last', input: {} });
    expect(await e.executeStep((await stepOf(runId)).id)).toMatchObject({
      status: 'failed',
      runState: 'failed',
      error: 'step timed out after 100 ms (attempt 1 of 1)',
    });
    expect(await attemptsOf((await stepOf(runId)).id)).toEqual([[1, 'timed_out']]);
  });
});

describe('worker lifecycle', () => {
  it('registers itself, heartbeats, and marks itself stopped; stale workers are detected', async () => {
    const def = flow({ noop });
    const { engine: e } = engine([def]);
    const worker = createWorkflowWorker({ db, engine: e, log, registryHeartbeatMs: 50 });
    await worker.start();
    const row = await db.workflowWorker.findUniqueOrThrow({ where: { id: e.workerId } });
    expect(row).toMatchObject({ pid: process.pid, workflows: [def.type], stoppedAt: null });
    await waitFor('a heartbeat', async () => {
      const now = await db.workflowWorker.findUniqueOrThrow({ where: { id: e.workerId } });
      return now.heartbeatAt.getTime() > row.heartbeatAt.getTime();
    });

    const crashedId = `crashed-${randomUUID()}`;
    workerIds.push(crashedId);
    await db.workflowWorker.create({
      data: {
        id: crashedId,
        host: 'h',
        pid: 1,
        workflows: [],
        heartbeatAt: new Date(Date.now() - 120_000),
      },
    });
    const stale = (await findStaleWorkers(db, 60_000)).map((w) => w.id);
    expect(stale).toContain(crashedId);
    expect(stale).not.toContain(e.workerId);

    await worker.stop();
    expect(
      (await db.workflowWorker.findUniqueOrThrow({ where: { id: e.workerId } })).stoppedAt,
    ).not.toBeNull();
  });

  it('on stop, lets in-flight steps finish within the shutdown timeout', async () => {
    const def = flow({ slow: { perform: () => sleep(300), commit: async () => {} } });
    const { engine: e } = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'drain', input: {} });
    const worker = createWorkflowWorker({
      db,
      engine: e,
      log,
      poll: { minMs: 20, maxMs: 50 },
      shutdownTimeoutMs: 5_000,
    });
    await worker.start();
    await waitFor('the step in flight', async () => worker.inFlight() > 0);
    await worker.stop();
    expect((await e.getRun(runId))!.state).toBe('completed');
  });

  it('on stop past the timeout, releases in-flight steps (budget kept) for another worker', async () => {
    let calls = 0;
    const def = flow({
      long: {
        perform: async (ctx) => {
          calls++;
          if (calls === 1) await new Promise((r) => ctx.signal.addEventListener('abort', r));
        },
        commit: async () => {},
      },
    });
    const { engine: e } = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'release', input: {} });
    const first = createWorkflowWorker({
      db,
      engine: e,
      log,
      poll: { minMs: 20, maxMs: 50 },
      shutdownTimeoutMs: 100,
    });
    await first.start();
    await waitFor('the step in flight', async () => first.inFlight() > 0);
    await first.stop();
    const step = await stepOf(runId);
    expect(step).toMatchObject({ state: 'pending', failures: 0, leaseOwner: null });
    expect(await attemptsOf(step.id)).toEqual([[1, 'released']]);

    const { engine: e2 } = engine([def], {}, true);
    expect(await e2.executeStep(step.id)).toEqual({ status: 'completed', runState: 'completed' });
  });
});

describe('BullMQ wake-ups (transport only)', () => {
  it('runs steps named by wake-ups while the poller sleeps; duplicates are harmless', async () => {
    const prefix = testPrefix('wf-wakeups');
    const producer = new Redis(process.env['REDIS_URL']!, {
      enableOfflineQueue: false,
      lazyConnect: false,
    });
    const consumer = new Redis(process.env['REDIS_URL']!, { maxRetriesPerRequest: null });
    const wakeups = createBullmqWakeups(producer, { prefix, workerConnection: consumer });
    const performed: string[] = [];
    const def = flow(
      {
        step: {
          perform: async (ctx) => {
            performed.push(ctx.stepKey);
          },
          commit: async (_tx, ctx) =>
            ctx.stepKey === 'a' ? { next: [{ key: 'b', handler: 'step' }] } : {},
        },
      },
      () => [{ key: 'a', handler: 'step' }],
    );
    const dispatcher = createOutboxDispatcher({
      db,
      log,
      transport: wakeups,
      runTypes: [def.type],
      intervalMs: 60_000,
    });
    // Only nudges (after commits that wrote outbox messages) make the dispatcher run.
    const { engine: e } = engine([def], { notify: dispatcher.nudge });
    // The poller runs once at start, then sleeps for a minute: only wake-ups can run steps.
    const worker = createWorkflowWorker({
      db,
      engine: e,
      log,
      poll: { minMs: 60_000, maxMs: 60_000 },
      wakeups,
      dispatcher,
    });
    try {
      await waitFor('producer ready', async () => producer.status === 'ready');
      await worker.start();
      const { runId } = await e.start(def.type, { idempotencyKey: 'wake', input: {} });
      await waitFor(
        'run completed via wake-ups',
        async () => (await e.getRun(runId))!.state === 'completed',
        5_000,
      );
      expect(performed).toEqual(['a', 'b']);

      // Every outbox message was dispatched, once.
      const messages = await db.outboxMessage.findMany({ where: { runId } });
      expect(messages).toHaveLength(2);
      expect(messages.every((m) => m.dispatchedAt && m.attempts === 1)).toBe(true);

      // A duplicate wake-up for a completed step does nothing (a republished message is also
      // deduped by BullMQ on its job id).
      const a = await stepOf(runId, 'a');
      await wakeups.publish([
        { stepId: a.id, availableAt: new Date(), messageId: `outbox-${messages[0]!.id}` },
        { stepId: a.id, availableAt: new Date(), messageId: `duplicate-${randomUUID()}` },
      ]);
      await sleep(300);
      expect(performed).toEqual(['a', 'b']);
      expect(await attemptsOf(a.id)).toEqual([[1, 'succeeded']]);
    } finally {
      await worker.stop();
      await wakeups.close();
      await deleteKeys(producer, prefix);
      producer.disconnect();
      consumer.disconnect();
    }
  });

  it('without a working transport, the poller still runs everything', async () => {
    const broken: WakeupTransport = {
      publish: async () => {
        throw new Error('redis is down');
      },
    };
    const def = flow({ noop }, () => [{ key: 'only', handler: 'noop' }]);
    const dispatcher = createOutboxDispatcher({
      db,
      log,
      transport: broken,
      runTypes: [def.type],
      intervalMs: 20,
    });
    const { engine: e } = engine([def], { notify: dispatcher.nudge });
    const worker = createWorkflowWorker({
      db,
      engine: e,
      log,
      poll: { minMs: 20, maxMs: 50 },
      dispatcher,
    });
    await worker.start();
    try {
      const { runId } = await e.start(def.type, { idempotencyKey: 'no-redis', input: {} });
      await waitFor(
        'run completed by the poller',
        async () => (await e.getRun(runId))!.state === 'completed',
      );
      // The failed delivery is recorded and backed off, not given up.
      const [message] = await db.outboxMessage.findMany({ where: { runId } });
      expect(message).toMatchObject({ dispatchedAt: null, lastError: 'redis is down' });
      expect(message!.attempts).toBeGreaterThanOrEqual(1);
      expect(message!.availableAt.getTime()).toBeGreaterThan(message!.createdAt.getTime());
    } finally {
      await worker.stop();
    }
  });
});
