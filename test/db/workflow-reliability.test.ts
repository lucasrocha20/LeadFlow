// Reliability and recovery of the workflow engine (Phase 4) against the real PostgreSQL test
// database: idempotency (runs, incoming events, internal commits), retry policies with backoff
// and classification, the transactional outbox and its dispatcher, and crash recovery at every
// point of an attempt (fault hooks simulate a process dying there).
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../../src/db.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { createWorkflowEngine, type WorkflowEngineOptions } from '../../src/workflow/engine.js';
import { createOutboxDispatcher } from '../../src/workflow/outbox.js';
import { recoveryStatus } from '../../src/workflow/recovery.js';
import { claimOutbox } from '../../src/workflow/repository.js';
import { PermanentError, RateLimitedError } from '../../src/workflow/retry.js';
import {
  SimulatedCrash,
  defineWorkflow,
  type FaultHooks,
  type StepHandler,
  type Wakeup,
  type WakeupTransport,
  type WorkflowDefinition,
} from '../../src/workflow/types.js';
import { createWorkflowWorker } from '../../src/workflow/worker.js';

const db = createDb(process.env['DATABASE_URL']!);
const log = pino({ enabled: false });
const types: string[] = [];
const leadIds: string[] = [];
const workerIds: string[] = [];
const extraDbs: Db[] = [];

afterAll(async () => {
  await db.workflowRun.deleteMany({ where: { type: { in: types } } });
  await db.lead.deleteMany({ where: { id: { in: leadIds } } });
  await db.workflowWorker.deleteMany({ where: { id: { in: workerIds } } });
  await Promise.all(extraDbs.map((d) => d.$disconnect()));
  await db.$disconnect();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function flow(
  handlers: Record<string, StepHandler>,
  start: WorkflowDefinition['start'] = () => [{ key: 'only', handler: Object.keys(handlers)[0]! }],
) {
  const type = `test-rel-${randomUUID()}`;
  types.push(type);
  return defineWorkflow({ type, version: 1, start, handlers });
}

/** Deterministic jitter (random 0.5 → exactly the base delay) unless a test overrides it. */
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
    random: () => 0.5,
    ...opts,
  });
  workerIds.push(e.workerId);
  return e;
}

async function lead() {
  const created = await db.lead.create({
    data: { source: 'workflow-test', rawPayload: {}, email: `wf-${randomUUID()}@example.com` },
  });
  leadIds.push(created.id);
  return created;
}

async function waitFor(what: string, check: () => Promise<boolean>, ms = 10_000) {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

const stepOf = (runId: string, key = 'only') =>
  db.workflowStep.findFirstOrThrow({ where: { runId, key } });
const attemptsOf = async (stepId: string) =>
  (await db.stepAttempt.findMany({ where: { stepId }, orderBy: { number: 'asc' } })).map((a) => [
    a.outcome,
    a.outcomeUnknown,
  ]);
const outboxOf = (runId: string) =>
  db.outboxMessage.findMany({ where: { runId }, orderBy: { id: 'asc' } });
const eventsOf = async (leadId: string) =>
  (await db.leadEvent.findMany({ where: { leadId }, orderBy: { createdAt: 'asc' } })).map(
    (e) => (e.payload as { step: string }).step,
  );

/** A wake-up transport that records what it was asked to publish. */
function recorder(): WakeupTransport & { published: Wakeup[] } {
  const published: Wakeup[] = [];
  return {
    published,
    publish: async (wakeups) => {
      published.push(...wakeups);
    },
  };
}

const noop: StepHandler = { commit: async () => {} };

describe('idempotency', () => {
  it('creates one logical run (and one set of steps and wake-ups) for concurrent duplicate starts', async () => {
    const def = flow({ noop }, () => [
      { key: 'a', handler: 'noop' },
      { key: 'b', handler: 'noop' },
    ]);
    const engines = Array.from({ length: 4 }, () => engine([def], {}, true));
    const results = await Promise.all(
      engines.flatMap((e) =>
        Array.from({ length: 3 }, () => e.start(def.type, { idempotencyKey: 'once', input: {} })),
      ),
    );
    expect(new Set(results.map((r) => r.runId)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    const runId = results[0]!.runId;
    expect(await db.workflowStep.count({ where: { runId } })).toBe(2);
    expect(await db.outboxMessage.count({ where: { runId } })).toBe(2);
  });

  it('handles a repeated incoming event once: one business event, one run, atomically', async () => {
    const def = flow({ noop });
    const e = engine([def]);
    const l = await lead();
    const externalId = `form-${randomUUID()}`;
    /** What a webhook handler does: dedupe the event, start its workflow in the same transaction. */
    const receive = () =>
      db
        .$transaction(async (tx) => {
          const event = await tx.leadEvent.create({
            data: {
              leadId: l.id,
              type: 'captured',
              dedupeKey: `test:${externalId}`,
              payload: { step: 'captured' },
            },
          });
          return e.start(def.type, { idempotencyKey: `captured:${event.id}`, input: {} }, tx);
        })
        .catch((err: unknown) => {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            return 'duplicate' as const;
          }
          throw err;
        });
    const results = await Promise.all(Array.from({ length: 6 }, receive));
    expect(results.filter((r) => r !== 'duplicate')).toHaveLength(1);
    expect(await eventsOf(l.id)).toEqual(['captured']);
    expect(await db.workflowRun.count({ where: { type: def.type } })).toBe(1);
  });

  it('leaves neither the run nor its wake-ups when the business transaction rolls back', async () => {
    const def = flow({ noop });
    const e = engine([def]);
    await expect(
      db.$transaction(async (tx) => {
        await e.start(def.type, { idempotencyKey: 'rolled-back', input: {} }, tx);
        throw new Error('business write failed');
      }),
    ).rejects.toThrow('business write failed');
    expect(await e.findRun(def.type, 'rolled-back')).toBeNull();
    expect(
      await db.outboxMessage.count({
        where: { run: { type: def.type } },
      }),
    ).toBe(0);
  });

  it('never runs a committed step again: repeated execution requests are no-ops', async () => {
    const l = await lead();
    let performs = 0;
    const def = flow({
      write: {
        perform: async () => {
          performs++;
        },
        commit: async (tx) => {
          await tx.leadEvent.create({
            data: { leadId: l.id, type: 'message_sent', payload: { step: 'write' } },
          });
        },
      },
    });
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'commit-once', input: {} });
    const step = await stepOf(runId);
    expect(await e.executeStep(step.id)).toMatchObject({ status: 'completed' });
    const again = await Promise.all(Array.from({ length: 5 }, () => e.executeStep(step.id)));
    expect(again.every((o) => o.status === 'not_claimable')).toBe(true);
    expect(await e.reapExpiredLeases()).toEqual({
      reassigned: 0,
      failed: 0,
      cancelled: 0,
      deferred: 0,
    });
    expect(performs).toBe(1);
    expect(await eventsOf(l.id)).toEqual(['write']);
  });
});

describe('retry policies', () => {
  it('retries a retryable error with exponential backoff, then fails terminally (budget exhausted)', async () => {
    const hook: string[] = [];
    const def = flow({
      flaky: {
        retry: { maxAttempts: 3, initialDelayMs: 200, multiplier: 2 },
        perform: async () => {
          throw new Error('ECONNRESET');
        },
        commit: async () => {},
        onFailed: async (_tx, _ctx, error) => {
          hook.push(`${error.outcome}: ${error.message}`);
        },
      },
    });
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'backoff', input: {} });
    const step = await stepOf(runId);
    expect(step.maxAttempts).toBe(3);

    const first = await e.executeStep(step.id);
    expect(first).toEqual({ status: 'rescheduled', reason: 'retryable_error', delayMs: 200 });
    let row = await stepOf(runId);
    const firstAttempt = await db.stepAttempt.findFirstOrThrow({ where: { stepId: step.id } });
    expect(row).toMatchObject({ state: 'pending', failures: 1, lastError: 'ECONNRESET' });
    expect(row.availableAt.getTime() - firstAttempt.finishedAt!.getTime()).toBeGreaterThan(100);
    // Not claimable before its backoff ends.
    expect(await e.executeStep(step.id)).toEqual({ status: 'not_claimable' });

    await sleep(220);
    expect(await e.executeStep(step.id)).toEqual({
      status: 'rescheduled',
      reason: 'retryable_error',
      delayMs: 400,
    });
    await sleep(420);
    expect(await e.executeStep(step.id)).toEqual({
      status: 'failed',
      runState: 'failed',
      error: 'ECONNRESET (attempt 3 of 3)',
    });
    row = await stepOf(runId);
    expect(row).toMatchObject({ state: 'failed', failures: 3 });
    expect(await attemptsOf(step.id)).toEqual([
      ['retryable_error', false],
      ['retryable_error', false],
      ['retryable_error', false],
    ]);
    expect(hook).toEqual(['retryable_error: ECONNRESET (attempt 3 of 3)']);
  });

  it('fails a permanent error at once, whatever the budget', async () => {
    const def = flow({
      rejects: {
        retry: { maxAttempts: 10 },
        perform: async () => {
          throw new PermanentError('422 invalid recipient');
        },
        commit: async () => {},
      },
    });
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'permanent', input: {} });
    const step = await stepOf(runId);
    expect(await e.executeStep(step.id)).toEqual({
      status: 'failed',
      runState: 'failed',
      error: '422 invalid recipient',
    });
    expect(await attemptsOf(step.id)).toEqual([['permanent_error', false]]);
  });

  it('waits out a rate limit without charging the budget', async () => {
    let calls = 0;
    const def = flow({
      limited: {
        retry: { maxAttempts: 1 },
        perform: async () => {
          if (++calls <= 2) throw new RateLimitedError(100);
        },
        commit: async () => {},
      },
    });
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'rate', input: {} });
    const step = await stepOf(runId);
    for (let i = 0; i < 2; i++) {
      expect(await e.executeStep(step.id)).toEqual({
        status: 'rescheduled',
        reason: 'rate_limited',
        delayMs: 100,
      });
      expect((await stepOf(runId)).failures).toBe(0);
      await sleep(120);
    }
    expect(await e.executeStep(step.id)).toMatchObject({ status: 'completed' });
    expect(await attemptsOf(step.id)).toEqual([
      ['rate_limited', false],
      ['rate_limited', false],
      ['succeeded', false],
    ]);
  });

  it('uses the handler’s own classification', async () => {
    class ProviderError extends Error {
      constructor(readonly status: number) {
        super(`provider answered ${status}`);
      }
    }
    let status = 503;
    const def = flow({
      classified: {
        retry: { initialDelayMs: 0 },
        classify: (err) =>
          err instanceof ProviderError && err.status < 500 ? 'permanent' : 'retryable',
        perform: async () => {
          throw new ProviderError(status);
        },
        commit: async () => {},
      },
    });
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'classify', input: {} });
    const step = await stepOf(runId);
    expect(await e.executeStep(step.id)).toMatchObject({ status: 'rescheduled' });
    status = 400;
    expect(await e.executeStep(step.id)).toMatchObject({
      status: 'failed',
      error: 'provider answered 400',
    });
    expect(await attemptsOf(step.id)).toEqual([
      ['retryable_error', false],
      ['permanent_error', false],
    ]);
  });

  it('marks a failed commit after a completed perform as outcome unknown, and repeats perform', async () => {
    let performs = 0;
    const keys: string[] = [];
    let commits = 0;
    const def = flow({
      send: {
        retry: { initialDelayMs: 0 },
        perform: async (ctx) => {
          performs++;
          keys.push(ctx.idempotencyKey);
        },
        commit: async () => {
          if (++commits === 1) throw new Error('could not serialize access');
        },
      },
    });
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'commit-fails', input: {} });
    const step = await stepOf(runId);
    expect(await e.executeStep(step.id)).toMatchObject({ status: 'rescheduled' });
    expect(await e.executeStep(step.id)).toMatchObject({ status: 'completed' });
    expect(performs).toBe(2); // at least once, externally
    expect(new Set(keys).size).toBe(1); // with the same idempotency key
    expect(await attemptsOf(step.id)).toEqual([
      ['retryable_error', true],
      ['succeeded', false],
    ]);
  });

  it('applies backoff to a reassigned expired lease too', async () => {
    const def = flow({
      slow: { retry: { initialDelayMs: 1_000 }, perform: async () => {}, commit: async () => {} },
    });
    const e = engine([def], { leaseMs: 200, heartbeatMs: 50 });
    const { runId } = await e.start(def.type, { idempotencyKey: 'reap-backoff', input: {} });
    await e.claimDue(1);
    await sleep(260);
    const before = Date.now();
    expect(await e.reapExpiredLeases()).toEqual({
      reassigned: 1,
      failed: 0,
      cancelled: 0,
      deferred: 0,
    });
    const step = await stepOf(runId);
    expect(step.availableAt.getTime() - before).toBeGreaterThan(800);
    expect(await e.executeStep(step.id)).toEqual({ status: 'not_claimable' });
    const messages = await outboxOf(runId);
    expect(messages.at(-1)!.availableAt).toEqual(step.availableAt);
  });

  it('rejects an invalid policy when the engine is created', () => {
    const def = flow({ bad: { retry: { maxAttempts: 0 }, commit: async () => {} } });
    expect(() => engine([def])).toThrow('maxAttempts');
  });
});

describe('transactional outbox', () => {
  it('announces each step whenever it becomes claimable, in the same transaction', async () => {
    let calls = 0;
    const def = flow(
      {
        first: {
          retry: { initialDelayMs: 0 },
          perform: async () => {
            if (++calls === 1) throw new Error('transient');
          },
          commit: async () => ({ next: [{ key: 'second', handler: 'second' }] }),
        },
        second: {
          perform: async () => {
            throw new PermanentError('nope');
          },
          commit: async () => {},
        },
      },
      () => [{ key: 'first', handler: 'first' }],
    );
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'announce', input: {} });
    const first = await stepOf(runId, 'first');
    const keysAfter = async () => (await outboxOf(runId)).map((m) => m.messageKey);

    // start: one wake-up for the first step, at its availableAt.
    expect(await keysAfter()).toEqual([`ready:${first.id}:${first.availableAt.getTime()}`]);
    // retry scheduling: a new availableAt, so a new message.
    await e.executeStep(first.id);
    const retried = await stepOf(runId, 'first');
    expect((await keysAfter()).at(-1)).toBe(`ready:${first.id}:${retried.availableAt.getTime()}`);
    // continuation registered by the commit.
    await e.executeStep(first.id);
    const second = await stepOf(runId, 'second');
    expect((await keysAfter()).at(-1)).toBe(`ready:${second.id}:${second.availableAt.getTime()}`);
    // operator retry of the failed run reopens the step and announces it.
    expect(await e.executeStep(second.id)).toMatchObject({ status: 'failed' });
    const before = (await keysAfter()).length;
    await e.retry(runId);
    const reopened = await stepOf(runId, 'second');
    expect(await keysAfter()).toHaveLength(before + 1);
    expect((await keysAfter()).at(-1)).toBe(`ready:${second.id}:${reopened.availableAt.getTime()}`);
    // pause, then resume: the pending step is announced again.
    await e.pause(runId);
    await e.resume(runId);
    expect(await keysAfter()).toHaveLength(before + 2);
    // Payloads carry ids only.
    const payloads = (await outboxOf(runId)).map((m) => Object.keys(m.payload as object).sort());
    expect(new Set(payloads.map(String))).toEqual(new Set(['availableAt,stepId']));
  });

  it('dispatches due messages once, records attempts, backs off on failure and recovers', async () => {
    const def = flow({ noop }, () => [
      { key: 'now', handler: 'noop' },
      { key: 'later', handler: 'noop', availableAt: new Date(Date.now() + 400) },
    ]);
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'dispatch', input: {} });
    let failing = true;
    const sent = recorder();
    const transport: WakeupTransport = {
      publish: async (w) => {
        if (failing) throw new Error('redis unavailable');
        await sent.publish(w);
      },
    };
    const dispatcher = createOutboxDispatcher({ db, log, transport, runTypes: [def.type] });

    expect(await dispatcher.dispatchOnce()).toEqual({ dispatched: 0, failed: 1 });
    let [now, later] = await outboxOf(runId);
    expect(now).toMatchObject({ attempts: 1, lastError: 'redis unavailable', dispatchedAt: null });
    // Backed off (1 s after the first failure): not retried at once.
    expect(now!.availableAt.getTime()).toBeGreaterThan(Date.now() + 500);
    expect(await dispatcher.dispatchOnce()).toEqual({ dispatched: 0, failed: 0 });

    failing = false;
    await db.outboxMessage.update({ where: { id: now!.id }, data: { availableAt: new Date() } });
    expect(await dispatcher.dispatchOnce()).toEqual({ dispatched: 1, failed: 0 });
    expect(sent.published.map((w) => w.messageId)).toEqual([`outbox-${now!.id}`]);
    // The other one only once it is due.
    expect(later!.dispatchedAt).toBeNull();
    await sleep(450);
    expect(await dispatcher.drain()).toEqual({ dispatched: 1, failed: 0 });
    [now, later] = await outboxOf(runId);
    expect(now).toMatchObject({ attempts: 2 });
    expect(later).toMatchObject({ attempts: 1 });
    expect(now!.dispatchedAt && later!.dispatchedAt).toBeTruthy();
    expect(sent.published).toHaveLength(2);
  });

  it('concurrent dispatchers deliver each message exactly once between them', async () => {
    const def = flow({ noop });
    const e = engine([def], { outbox: true });
    for (let i = 0; i < 40; i++) await e.start(def.type, { idempotencyKey: `d${i}`, input: {} });
    const sent = recorder();
    const dispatchers = Array.from({ length: 3 }, () =>
      createOutboxDispatcher({
        db: (() => {
          const d = createDb(process.env['DATABASE_URL']!);
          extraDbs.push(d);
          return d;
        })(),
        log,
        transport: sent,
        runTypes: [def.type],
        batchSize: 5,
      }),
    );
    const results = await Promise.all(dispatchers.map((d) => d.drain()));
    expect(results.reduce((n, r) => n + r.dispatched, 0)).toBe(40);
    expect(sent.published).toHaveLength(40);
    expect(new Set(sent.published.map((w) => w.messageId)).size).toBe(40);
  });

  it('redelivers a message whose dispatcher died after publishing, under the same message id', async () => {
    const def = flow({ noop });
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'redeliver', input: {} });
    const sent = recorder();
    // A dispatcher locks the row and publishes, then dies before marking it dispatched.
    await expect(
      db.$transaction(async (tx) => {
        const rows = await claimOutbox(tx, 10, [def.type]);
        await sent.publish(
          rows.map((r) => ({
            stepId: (r.payload as { stepId: string }).stepId,
            availableAt: new Date(),
            messageId: `outbox-${r.id}`,
          })),
        );
        throw new SimulatedCrash('dispatcher died');
      }),
    ).rejects.toThrow(SimulatedCrash);
    expect((await outboxOf(runId))[0]!.dispatchedAt).toBeNull();
    // Another dispatcher picks it up: a duplicate delivery the consumer dedupes by message id.
    const other = createOutboxDispatcher({ db, log, transport: sent, runTypes: [def.type] });
    expect(await other.drain()).toEqual({ dispatched: 1, failed: 0 });
    expect(sent.published.map((w) => w.messageId)).toEqual([
      sent.published[0]!.messageId,
      sent.published[0]!.messageId,
    ]);
    // ...and a duplicate wake-up for a step that already ran is a no-op.
    const step = await stepOf(runId);
    expect(await e.executeStep(step.id)).toMatchObject({ status: 'completed' });
    expect(await e.executeStep(step.id)).toEqual({ status: 'not_claimable' });
  });

  it('prunes old dispatched messages only', async () => {
    const def = flow({ noop }, () => [
      { key: 'a', handler: 'noop' },
      { key: 'b', handler: 'noop' },
    ]);
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'prune', input: {} });
    const [a, b] = await outboxOf(runId);
    await db.outboxMessage.update({
      where: { id: a!.id },
      data: { dispatchedAt: new Date(Date.now() - 8 * 24 * 3_600_000) },
    });
    const dispatcher = createOutboxDispatcher({ db, log, transport: recorder(), runTypes: [] });
    expect(await dispatcher.prune()).toBeGreaterThanOrEqual(1);
    expect((await outboxOf(runId)).map((m) => m.id)).toEqual([b!.id]);
  });
});

describe('crash recovery', () => {
  /**
   * A two-step workflow that records every external call and every committed business write,
   * run by a "crashing" engine (fault hook at `point`) and recovered by a fresh one (own pool,
   * as after a restart).
   */
  async function crashAt(point: keyof FaultHooks, handlerOpts: Partial<StepHandler> = {}) {
    const l = await lead();
    const performed: string[] = [];
    const work: StepHandler = {
      retry: { initialDelayMs: 0 },
      ...handlerOpts,
      perform: async (ctx) => {
        performed.push(`${ctx.stepKey}#${ctx.attempt}:${ctx.idempotencyKey}`);
      },
      commit: async (tx, ctx) => {
        await tx.leadEvent.create({
          data: { leadId: l.id, type: 'message_sent', payload: { step: ctx.stepKey } },
        });
        return ctx.stepKey === 'first' ? { next: [{ key: 'second', handler: 'work' }] } : {};
      },
    };
    const def = flow({ work }, () => [{ key: 'first', handler: 'work' }]);
    let crashed = false;
    const crashing = engine([def], {
      leaseMs: 300,
      heartbeatMs: 100,
      faults: {
        [point]: async () => {
          if (!crashed) {
            crashed = true;
            throw new SimulatedCrash(point);
          }
        },
      },
    });
    const recovering = engine([def], {}, true);
    const { runId } = await crashing.start(def.type, { idempotencyKey: point, input: {} });
    const first = await stepOf(runId, 'first');
    const outcome = await crashing.executeStep(first.id);
    return { l, def, runId, first, outcome, performed, crashing, recovering };
  }

  /** Recovery as a restarted worker does it: reap expired leases, then run what is due. */
  async function recover(e: ReturnType<typeof engine>, runId: string) {
    await sleep(350);
    const reaped = await e.reapExpiredLeases();
    for (let i = 0; i < 5; i++) {
      for (const s of await db.workflowStep.findMany({ where: { runId, state: 'pending' } })) {
        await e.executeStep(s.id);
      }
    }
    return reaped;
  }

  it('after the claim, before perform: reaped and run once', async () => {
    const c = await crashAt('afterClaim');
    expect(c.outcome).toEqual({ status: 'crashed' });
    expect(await stepOf(c.runId, 'first')).toMatchObject({ state: 'leased' });
    expect(await recover(c.recovering, c.runId)).toEqual({
      reassigned: 1,
      failed: 0,
      cancelled: 0,
      deferred: 0,
    });
    expect((await c.recovering.getRun(c.runId))!.state).toBe('completed');
    expect(await eventsOf(c.l.id)).toEqual(['first', 'second']);
    expect(c.performed.map((p) => p.split(':')[0])).toEqual(['first#2', 'second#1']);
    // The engine can't tell this crash from one after the call: recorded as unknown.
    expect(await attemptsOf(c.first.id)).toEqual([
      ['lease_expired', true],
      ['succeeded', false],
    ]);
  });

  it('after the external call, before the commit: the call is repeated (same key), the write is not', async () => {
    const c = await crashAt('afterPerform');
    expect(c.outcome).toEqual({ status: 'crashed' });
    await recover(c.recovering, c.runId);
    expect((await c.recovering.getRun(c.runId))!.state).toBe('completed');
    const firstCalls = c.performed.filter((p) => p.startsWith('first'));
    expect(firstCalls.map((p) => p.split(':')[0])).toEqual(['first#1', 'first#2']);
    expect(new Set(firstCalls.map((p) => p.split(':').slice(1).join(':'))).size).toBe(1);
    expect(await eventsOf(c.l.id)).toEqual(['first', 'second']);
  });

  it('inside the commit transaction: everything rolls back atomically, then runs once', async () => {
    const c = await crashAt('beforeCommit');
    expect(c.outcome).toEqual({ status: 'crashed' });
    expect(await eventsOf(c.l.id)).toEqual([]);
    expect(await db.workflowStep.count({ where: { runId: c.runId } })).toBe(1); // no `second`
    expect(await db.outboxMessage.count({ where: { runId: c.runId } })).toBe(1); // start's only
    await recover(c.recovering, c.runId);
    expect((await c.recovering.getRun(c.runId))!.state).toBe('completed');
    expect(await eventsOf(c.l.id)).toEqual(['first', 'second']);
  });

  it('after the commit: nothing is re-executed; the next step runs from persisted state', async () => {
    const c = await crashAt('afterCommit');
    expect(c.outcome).toEqual({ status: 'crashed' });
    expect(await stepOf(c.runId, 'first')).toMatchObject({ state: 'completed' });
    expect(await recover(c.recovering, c.runId)).toEqual({
      reassigned: 0,
      failed: 0,
      cancelled: 0,
      deferred: 0,
    });
    expect((await c.recovering.getRun(c.runId))!.state).toBe('completed');
    expect(c.performed.map((p) => p.split(':')[0])).toEqual(['first#1', 'second#1']);
    expect(await eventsOf(c.l.id)).toEqual(['first', 'second']);
  });

  it('does not repeat an unknown external outcome when the handler says so', async () => {
    const failedHook: string[] = [];
    const c = await crashAt('afterPerform', {
      onUnknownOutcome: 'fail',
      onFailed: async (_tx, _ctx, error) => {
        failedHook.push(error.message);
      },
    });
    expect(await recover(c.recovering, c.runId)).toEqual({
      reassigned: 0,
      failed: 1,
      cancelled: 0,
      deferred: 0,
    });
    expect(c.performed).toHaveLength(1);
    expect((await c.recovering.getRun(c.runId))!.state).toBe('failed');
    expect(failedHook[0]).toContain('external outcome unknown, not repeatable');
    expect(await attemptsOf(c.first.id)).toEqual([['lease_expired', true]]);
  });

  it('reports interrupted work until it is recovered', async () => {
    const c = await crashAt('afterPerform');
    const scope = { runTypes: [c.def.type], overdueAfterMs: 0, outboxStaleAfterMs: 0 };
    await sleep(350);
    expect(await recoveryStatus(db, scope)).toMatchObject({
      expiredLeases: 1,
      overdueSteps: 0,
      outcomeUnknown: 0,
      outboxBacklog: 1, // start's wake-up, never dispatched (no dispatcher here)
    });
    await c.recovering.reapExpiredLeases();
    await sleep(20);
    expect(await recoveryStatus(db, scope)).toMatchObject({
      expiredLeases: 0,
      overdueSteps: 1, // reassigned, waiting for a worker
      outcomeUnknown: 1,
    });
    await recover(c.recovering, c.runId);
    expect(await recoveryStatus(db, scope)).toMatchObject({ expiredLeases: 0, overdueSteps: 0 });
  });

  it('a crashed transition leaves the old state; repeating it is safe', async () => {
    const def = flow({ noop }, () => [
      { key: 'later', handler: 'noop', availableAt: new Date(Date.now() + 60_000) },
    ]);
    const e = engine([def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'transition', input: {} });
    await expect(
      db.$transaction(async (tx) => {
        await e.cancel(runId, 'operator', tx);
        throw new SimulatedCrash('during cancel');
      }),
    ).rejects.toThrow(SimulatedCrash);
    expect(await e.getRun(runId)).toMatchObject({ state: 'running' });
    expect((await stepOf(runId, 'later')).state).toBe('pending');
    expect(await e.cancel(runId, 'operator')).toEqual({ changed: true, state: 'cancelled' });
    expect(await e.cancel(runId, 'operator')).toEqual({ changed: false, state: 'cancelled' });
  });

  it('a whole worker dies mid-flight across many runs; a restarted worker finishes every one exactly once', async () => {
    const l = await lead();
    const points: (keyof FaultHooks)[] = [
      'afterClaim',
      'afterPerform',
      'beforeCommit',
      'afterCommit',
    ];
    let n = 0;
    const work: StepHandler = {
      retry: { initialDelayMs: 0 },
      perform: async () => {},
      commit: async (tx, ctx) => {
        await tx.leadEvent.create({
          data: {
            leadId: l.id,
            type: 'message_sent',
            payload: { step: `${ctx.runId}/${ctx.stepKey}` },
          },
        });
        return ctx.stepKey === 'a' ? { next: [{ key: 'b', handler: 'work' }] } : {};
      },
    };
    const def = flow({ work }, () => [{ key: 'a', handler: 'work' }]);
    // The dying worker crashes every attempt at one of the four points, in turn.
    const faults: FaultHooks = Object.fromEntries(
      points.map((p) => [
        p,
        async () => {
          if (n++ % points.length === points.indexOf(p)) throw new SimulatedCrash(p);
        },
      ]),
    );
    const dying = engine([def], { leaseMs: 300, heartbeatMs: 100, faults });
    const runIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      runIds.push((await dying.start(def.type, { idempotencyKey: `fleet${i}`, input: {} })).runId);
    }
    for (const lease of await dying.claimDue(12)) await dying.runLease(lease);

    // Restart: a new process with its own pool runs the full worker (poller + reaper).
    const fresh = engine([def], { leaseMs: 2_000 }, true);
    const worker = createWorkflowWorker({
      db: extraDbs.at(-1)!,
      engine: fresh,
      log,
      poll: { minMs: 20, maxMs: 50 },
      reaperIntervalMs: 100,
    });
    await worker.start();
    try {
      await waitFor(
        'every run completed',
        async () =>
          (await db.workflowRun.count({ where: { id: { in: runIds }, state: 'completed' } })) ===
          12,
        20_000,
      );
    } finally {
      await worker.stop();
    }
    const writes = await eventsOf(l.id);
    expect(writes).toHaveLength(24);
    expect(new Set(writes).size).toBe(24); // each step's commit exactly once
  });
});
