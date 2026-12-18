// The workflow engine core (src/workflow/) against the real PostgreSQL test database:
// creation, retrieval, step execution through fenced transactions, completion, failure,
// cancellation, pause/resume, operator retry, and state that survives a restart.
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../../src/db.js';
import { createWorkflowEngine, type WorkflowEngine } from '../../src/workflow/engine.js';
import { leaseStep, rescheduleStep } from '../../src/workflow/repository.js';
import { PermanentError } from '../../src/workflow/retry.js';
import { InvalidTransitionError } from '../../src/workflow/transitions.js';
import {
  defineWorkflow,
  type StepHandler,
  type WorkflowDefinition,
} from '../../src/workflow/types.js';

const db = createDb(process.env['DATABASE_URL']!);
const log = pino({ enabled: false });
const types: string[] = [];
const leadIds: string[] = [];

afterAll(async () => {
  await db.workflowRun.deleteMany({ where: { type: { in: types } } });
  await db.lead.deleteMany({ where: { id: { in: leadIds } } });
  await db.$disconnect();
});

/** A workflow type of this test's own. */
function flow<Input>(
  definition: Omit<WorkflowDefinition<Input>, 'type' | 'version'>,
): WorkflowDefinition<Input> {
  const type = `test-core-${randomUUID()}`;
  types.push(type);
  return defineWorkflow<Input>({ type, version: 1, ...definition });
}

function engineFor(definitions: WorkflowDefinition<never>[], database: Db = db) {
  return createWorkflowEngine({ db: database, log, definitions });
}

async function lead() {
  const created = await db.lead.create({
    data: { source: 'workflow-test', rawPayload: {}, email: `wf-${randomUUID()}@example.com` },
  });
  leadIds.push(created.id);
  return created;
}

/** Executes the run's due steps until none is claimable (the worker's poller does this). */
async function drain(engine: WorkflowEngine, runId: string) {
  for (let round = 0; round < 20; round++) {
    const due = await db.workflowStep.findMany({
      where: { runId, state: 'pending', availableAt: { lte: new Date() } },
      orderBy: { createdAt: 'asc' },
    });
    const outcomes = await Promise.all(due.map((s) => engine.executeStep(s.id)));
    if (!outcomes.some((o) => o.status === 'completed' || o.status === 'failed')) return;
  }
  throw new Error('drain did not settle');
}

const stepStates = async (runId: string) =>
  Object.fromEntries(
    (await db.workflowStep.findMany({ where: { runId } })).map((s) => [s.key, s.state]),
  );

const noop: StepHandler = { commit: async () => {} };

describe('creation and retrieval', () => {
  const def = flow<{ leadId: string }>({
    start: (input) => [
      { key: 'first', handler: 'noop', input: { leadId: input.leadId } },
      { key: 'second', handler: 'noop' },
    ],
    handlers: { noop },
  });

  it('persists the run and its first steps, and returns them', async () => {
    const engine = engineFor([def as never]);
    const { runId, created } = await engine.start(def.type, {
      idempotencyKey: 'k1',
      input: { leadId: 'lead-1' },
      subject: { type: 'lead', id: 'lead-1' },
      correlationId: 'req-1',
    });
    expect(created).toBe(true);
    const run = await engine.getRun(runId);
    expect(run).toMatchObject({
      type: def.type,
      version: 1,
      state: 'running',
      subjectType: 'lead',
      subjectId: 'lead-1',
      correlationId: 'req-1',
      input: { leadId: 'lead-1' },
      finishedAt: null,
    });
    expect(run!.steps.map((s) => [s.key, s.state, s.attempts])).toEqual([
      ['first', 'pending', 0],
      ['second', 'pending', 0],
    ]);
    expect((await engine.findRun(def.type, 'k1'))?.id).toBe(runId);
  });

  it('returns the existing run for a repeated idempotency key, even under concurrency', async () => {
    const engine = engineFor([def as never]);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        engine.start(def.type, { idempotencyKey: 'burst', input: { leadId: 'x' } }),
      ),
    );
    expect(new Set(results.map((r) => r.runId)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(results.filter((r) => r.existing === 'idempotency_key')).toHaveLength(9);
    const runId = results[0]!.runId;
    expect(await db.workflowStep.count({ where: { runId } })).toBe(2);
  });

  it('returns the active run for a singleton key, and allows a new one after it finishes', async () => {
    const engine = engineFor([def as never]);
    const a = await engine.start(def.type, {
      idempotencyKey: 's-1',
      singletonKey: 'lead-9',
      input: { leadId: '9' },
    });
    const b = await engine.start(def.type, {
      idempotencyKey: 's-2',
      singletonKey: 'lead-9',
      input: { leadId: '9' },
    });
    expect(b).toEqual({ runId: a.runId, created: false, existing: 'singleton_key' });
    await engine.cancel(a.runId, 'test');
    const c = await engine.start(def.type, {
      idempotencyKey: 's-3',
      singletonKey: 'lead-9',
      input: { leadId: '9' },
    });
    expect(c.created).toBe(true);
  });

  it('starts atomically with the caller’s transaction: a rollback leaves no run', async () => {
    const engine = engineFor([def as never]);
    await expect(
      db.$transaction(async (tx) => {
        await engine.start(def.type, { idempotencyKey: 'rolled-back', input: { leadId: 'r' } }, tx);
        throw new Error('business write failed');
      }),
    ).rejects.toThrow('business write failed');
    expect(await engine.findRun(def.type, 'rolled-back')).toBeNull();
  });
});

describe('execution', () => {
  it('runs a chain through commit and continuations, then completes the run', async () => {
    const l = await lead();
    const def = flow<{ leadId: string }>({
      start: (input) => [{ key: 'score', handler: 'score', input }],
      handlers: {
        score: {
          commit: async (tx, ctx) => {
            const { leadId } = ctx.input as { leadId: string };
            await tx.lead.update({ where: { id: leadId }, data: { score: 42 } });
            return {
              output: { score: 42 },
              next: [{ key: 'notify', handler: 'notify', input: { leadId } }],
            };
          },
        },
        notify: {
          commit: async () => ({ output: { notified: true }, result: { done: true } }),
        },
      },
    });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, {
      idempotencyKey: l.id,
      input: { leadId: l.id },
    });
    await drain(engine, runId);

    const run = await engine.getRun(runId);
    expect(run).toMatchObject({ state: 'completed', result: { done: true } });
    expect(run!.finishedAt).not.toBeNull();
    expect(run!.steps.map((s) => [s.key, s.state, s.output])).toEqual([
      ['score', 'completed', { score: 42 }],
      ['notify', 'completed', { notified: true }],
    ]);
    for (const step of run!.steps) {
      expect(step.attemptHistory.map((a) => [a.number, a.outcome, a.workerId])).toEqual([
        [1, 'succeeded', engine.workerId],
      ]);
      expect(step).toMatchObject({ leaseOwner: null, leaseExpiresAt: null, attempts: 1 });
    }
    expect((await db.lead.findUniqueOrThrow({ where: { id: l.id } })).score).toBe(42);
  });

  it('runs a step at most once when two executors race for it', async () => {
    let performed = 0;
    const def = flow({
      start: () => [{ key: 'only', handler: 'slow' }],
      handlers: {
        slow: {
          perform: async () => {
            performed++;
            await new Promise((r) => setTimeout(r, 100));
          },
          commit: async () => {},
        },
      },
    });
    const a = engineFor([def as never]);
    const b = engineFor([def as never]);
    const { runId } = await a.start(def.type, { idempotencyKey: 'race', input: {} });
    const step = await db.workflowStep.findFirstOrThrow({ where: { runId } });
    const outcomes = await Promise.all([a.executeStep(step.id), b.executeStep(step.id)]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(['completed', 'not_claimable']);
    expect(performed).toBe(1);
    expect(await db.stepAttempt.count({ where: { stepId: step.id } })).toBe(1);
  });

  it('does not claim a step before its availableAt', async () => {
    const def = flow({
      start: () => [{ key: 'later', handler: 'noop', availableAt: new Date(Date.now() + 60_000) }],
      handlers: { noop },
    });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, { idempotencyKey: 'later', input: {} });
    const step = await db.workflowStep.findFirstOrThrow({ where: { runId } });
    expect(await engine.executeStep(step.id)).toEqual({ status: 'not_claimable' });
    expect(await engine.executeStep(randomUUID())).toEqual({ status: 'not_claimable' });
  });

  it('registers a continuation once even if the commit returns it twice over two steps', async () => {
    const def = flow({
      start: () => [
        { key: 'a', handler: 'fanIn' },
        { key: 'b', handler: 'fanIn' },
      ],
      handlers: {
        fanIn: { commit: async () => ({ next: [{ key: 'join', handler: 'noop' }] }) },
        noop,
      },
    });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, { idempotencyKey: 'fan', input: {} });
    await drain(engine, runId);
    expect(await stepStates(runId)).toEqual({ a: 'completed', b: 'completed', join: 'completed' });
    expect((await engine.getRun(runId))!.state).toBe('completed');
  });
});

describe('fencing', () => {
  it('rolls back every write of an attempt whose lease was taken over', async () => {
    const l = await lead();
    const def = flow<{ leadId: string }>({
      start: (input) => [{ key: 'write', handler: 'write', input }],
      handlers: {
        write: {
          // Simulates another worker claiming the step while this one works (Phase 3's reaper
          // and claims do this for real): the lease version moves on.
          perform: async (ctx) => {
            await db.workflowStep.update({
              where: { id: ctx.stepId },
              data: { leaseVersion: { increment: 1 } },
            });
          },
          commit: async (tx, ctx) => {
            const { leadId } = ctx.input as { leadId: string };
            await tx.lead.update({ where: { id: leadId }, data: { company: 'written' } });
            return { next: [{ key: 'after', handler: 'noop' }] };
          },
        },
        noop,
      },
    });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, {
      idempotencyKey: l.id,
      input: { leadId: l.id },
    });
    const step = await db.workflowStep.findFirstOrThrow({ where: { runId } });

    expect(await engine.executeStep(step.id)).toEqual({ status: 'lease_lost' });
    expect((await db.lead.findUniqueOrThrow({ where: { id: l.id } })).company).toBeNull();
    expect(await stepStates(runId)).toEqual({ write: 'leased' });
    const attempts = await db.stepAttempt.findMany({ where: { stepId: step.id } });
    expect(attempts.map((a) => a.outcome)).toEqual(['running']);
    expect((await engine.getRun(runId))!.state).toBe('running');
  });
});

describe('rescheduling (used by retries)', () => {
  it('moves a leased step back to pending, fenced, charging the budget only when asked', async () => {
    const def = flow({ start: () => [{ key: 'r', handler: 'noop' }], handlers: { noop } });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, { idempotencyKey: 'reschedule', input: {} });
    const step = await db.workflowStep.findFirstOrThrow({ where: { runId } });
    const lease = (await db.$transaction((tx) => leaseStep(tx, step.id, 'w1', 30_000)))!;
    expect(lease).toMatchObject({ stepId: step.id, leaseVersion: 1, attempt: 1 });

    const stale = { ...lease, leaseVersion: 0 };
    expect(
      await db.$transaction((tx) =>
        rescheduleStep(tx, stale, {
          delayMs: 60_000,
          outcome: 'retryable_error',
          chargeBudget: true,
        }),
      ),
    ).toBeNull();
    const rescheduled = await db.$transaction((tx) =>
      rescheduleStep(tx, lease, {
        delayMs: 60_000,
        outcome: 'rate_limited',
        chargeBudget: false,
        error: '429',
      }),
    );
    let row = await db.workflowStep.findUniqueOrThrow({ where: { id: step.id } });
    // It returns the new availableAt (announced in the outbox by the engine).
    expect(rescheduled).toEqual({ availableAt: row.availableAt });
    expect(row).toMatchObject({
      state: 'pending',
      failures: 0,
      lastError: '429',
      leaseOwner: null,
    });
    // 60 s from now by the database clock (same host here, so within a few seconds of ours).
    expect(Math.abs(row.availableAt.getTime() - (Date.now() + 60_000))).toBeLessThan(5_000);
    expect(await engine.executeStep(step.id)).toEqual({ status: 'not_claimable' });

    await db.workflowStep.update({ where: { id: step.id }, data: { availableAt: new Date(0) } });
    const second = (await db.$transaction((tx) => leaseStep(tx, step.id, 'w2', 30_000)))!;
    expect(second).toMatchObject({ leaseVersion: 2, attempt: 2 });
    await db.$transaction((tx) =>
      rescheduleStep(tx, second, {
        delayMs: 0,
        outcome: 'retryable_error',
        chargeBudget: true,
      }),
    );
    row = await db.workflowStep.findUniqueOrThrow({ where: { id: step.id } });
    expect(row).toMatchObject({ state: 'pending', failures: 1, attempts: 2 });
    const history = await db.stepAttempt.findMany({
      where: { stepId: step.id },
      orderBy: { number: 'asc' },
    });
    expect(history.map((a) => [a.number, a.workerId, a.outcome])).toEqual([
      [1, 'w1', 'rate_limited'],
      [2, 'w2', 'retryable_error'],
    ]);
  });
});

describe('failure handling', () => {
  it('fails the step and the run (fail_run); the hook writes in the same transaction', async () => {
    const l = await lead();
    const def = flow<{ leadId: string }>({
      start: (input) => [
        { key: 'boom', handler: 'boom', input },
        { key: 'sibling', handler: 'noop', availableAt: new Date(Date.now() + 60_000) },
      ],
      handlers: {
        boom: {
          commit: async (tx, ctx) => {
            const { leadId } = ctx.input as { leadId: string };
            await tx.lead.update({ where: { id: leadId }, data: { company: 'half-written' } });
            throw new PermanentError('provider said no');
          },
          onFailed: async (tx, ctx, error) => {
            const { leadId } = ctx.input as { leadId: string };
            await tx.leadEvent.create({
              data: { leadId, type: 'message_failed', payload: { error: error.message } },
            });
          },
        },
        noop,
      },
    });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, {
      idempotencyKey: l.id,
      input: { leadId: l.id },
    });
    const boom = await db.workflowStep.findFirstOrThrow({ where: { runId, key: 'boom' } });

    expect(await engine.executeStep(boom.id)).toEqual({
      status: 'failed',
      runState: 'failed',
      error: 'provider said no',
    });
    const run = await engine.getRun(runId);
    expect(run).toMatchObject({ state: 'failed', error: 'provider said no' });
    expect(run!.steps.find((s) => s.key === 'boom')).toMatchObject({
      state: 'failed',
      failures: 1,
      lastError: 'provider said no',
    });
    // The sibling stays pending (dormant) so a retry can resume it.
    expect(run!.steps.find((s) => s.key === 'sibling')!.state).toBe('pending');
    expect(run!.steps.find((s) => s.key === 'boom')!.attemptHistory.map((a) => a.outcome)).toEqual([
      'permanent_error',
    ]);
    // The failed commit's write rolled back; the hook's event committed.
    expect((await db.lead.findUniqueOrThrow({ where: { id: l.id } })).company).toBeNull();
    const events = await db.leadEvent.findMany({ where: { leadId: l.id } });
    expect(events.map((e) => [e.type, e.payload])).toEqual([
      ['message_failed', { error: 'provider said no' }],
    ]);
  });

  it('lets the other steps go on when the failed step says continue', async () => {
    const def = flow({
      start: () => [
        { key: 'optional', handler: 'flaky' },
        { key: 'main', handler: 'noop' },
      ],
      handlers: {
        flaky: {
          onFailure: 'continue',
          perform: async () => {
            throw new PermanentError('whatsapp down');
          },
          commit: async () => {},
        },
        noop,
      },
    });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, { idempotencyKey: 'continue', input: {} });
    await drain(engine, runId);
    expect(await stepStates(runId)).toEqual({ optional: 'failed', main: 'completed' });
    expect((await engine.getRun(runId))!.state).toBe('completed');
  });

  it('does not claim a step whose handler it lacks; one leased anyway fails', async () => {
    const def = flow({ start: () => [{ key: 'x', handler: 'noop' }], handlers: { noop } });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, { idempotencyKey: 'orphan', input: {} });
    await db.workflowStep.updateMany({
      where: { runId },
      data: { handler: 'removedInNewVersion' },
    });
    const step = await db.workflowStep.findFirstOrThrow({ where: { runId } });
    // Claims are limited to the handlers this engine has (safe rolling deploys).
    expect(await engine.executeStep(step.id)).toEqual({ status: 'not_claimable' });
    expect(await engine.claimDue(10)).toEqual([]);
    // Leased by a claim without that filter, it fails instead of hanging.
    const lease = (await db.$transaction((tx) => leaseStep(tx, step.id, 'w', 30_000)))!;
    expect(await engine.runLease(lease)).toMatchObject({
      status: 'failed',
      error: `no handler "removedInNewVersion" for workflow "${def.type}"`,
    });
  });

  it('retries a failed run: failed and dormant steps run, history keeps every attempt', async () => {
    let calls = 0;
    const def = flow({
      start: () => [
        { key: 'once-broken', handler: 'brokenOnce' },
        { key: 'later', handler: 'noop', availableAt: new Date(Date.now() + 500) },
      ],
      handlers: {
        brokenOnce: {
          commit: async () => {
            calls++;
            if (calls === 1) throw new PermanentError('first time fails');
          },
        },
        noop,
      },
    });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, { idempotencyKey: 'retry', input: {} });
    await drain(engine, runId);
    expect((await engine.getRun(runId))!.state).toBe('failed');

    expect(await engine.retry(runId)).toEqual({ changed: true, state: 'running' });
    await new Promise((r) => setTimeout(r, 600));
    await drain(engine, runId);
    const run = await engine.getRun(runId);
    expect(run).toMatchObject({ state: 'completed', error: null });
    const broken = run!.steps.find((s) => s.key === 'once-broken')!;
    expect(broken.attemptHistory.map((a) => [a.number, a.outcome])).toEqual([
      [1, 'permanent_error'],
      [2, 'succeeded'],
    ]);
    expect(broken).toMatchObject({ state: 'completed', failures: 0, attempts: 2 });
  });
});

describe('cancellation, pause and resume', () => {
  it('cancels pending steps; a step in flight finishes but its continuations are dropped', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const inFlight = new Promise<void>((r) => (started = r));
    const def = flow({
      start: () => [
        { key: 'sending', handler: 'send' },
        { key: 'queued', handler: 'noop', availableAt: new Date(Date.now() + 60_000) },
      ],
      handlers: {
        send: {
          perform: async () => {
            started();
            await gate;
            return { externalId: 'msg-1' };
          },
          commit: async (_tx, _ctx, performed) => ({
            output: performed as { externalId: string },
            next: [{ key: 'follow-up', handler: 'noop' }],
          }),
        },
        noop,
      },
    });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, { idempotencyKey: 'cancel', input: {} });
    const sending = await db.workflowStep.findFirstOrThrow({ where: { runId, key: 'sending' } });
    const execution = engine.executeStep(sending.id);
    await inFlight;

    expect(await engine.cancel(runId, 'lead replied')).toEqual({
      changed: true,
      state: 'cancelled',
    });
    release();
    expect(await execution).toEqual({ status: 'completed', runState: 'cancelled' });

    const run = await engine.getRun(runId);
    expect(run).toMatchObject({ state: 'cancelled', error: 'lead replied' });
    // The send's record is kept; nothing new was registered.
    expect(await stepStates(runId)).toEqual({ sending: 'completed', queued: 'cancelled' });
    expect(run!.steps.find((s) => s.key === 'sending')!.output).toEqual({ externalId: 'msg-1' });
    // Cancelling again is a no-op; a cancelled run can't be resumed or retried.
    expect(await engine.cancel(runId, 'again')).toEqual({ changed: false, state: 'cancelled' });
    await expect(engine.resume(runId)).rejects.toThrow(InvalidTransitionError);
    await expect(engine.retry(runId)).rejects.toThrow(InvalidTransitionError);
  });

  it('pauses: nothing is claimed; resume makes the steps claimable again', async () => {
    const def = flow({ start: () => [{ key: 'step', handler: 'noop' }], handlers: { noop } });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, { idempotencyKey: 'pause', input: {} });
    const step = await db.workflowStep.findFirstOrThrow({ where: { runId } });

    expect(await engine.pause(runId)).toEqual({ changed: true, state: 'paused' });
    expect(await engine.pause(runId)).toEqual({ changed: false, state: 'paused' });
    expect(await engine.executeStep(step.id)).toEqual({ status: 'not_claimable' });
    expect(await engine.resume(runId)).toEqual({ changed: true, state: 'running' });
    expect(await engine.executeStep(step.id)).toEqual({
      status: 'completed',
      runState: 'completed',
    });
    await expect(engine.pause(runId)).rejects.toThrow(
      `invalid workflow run transition completed -> paused (run ${runId})`,
    );
  });

  it('keeps continuations of a step that finished while the run was paused', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const inFlight = new Promise<void>((r) => (started = r));
    const def = flow({
      start: () => [{ key: 'first', handler: 'slow' }],
      handlers: {
        slow: {
          perform: async () => {
            started();
            await gate;
          },
          commit: async () => ({ next: [{ key: 'second', handler: 'noop' }] }),
        },
        noop,
      },
    });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, { idempotencyKey: 'pause-mid', input: {} });
    const first = await db.workflowStep.findFirstOrThrow({ where: { runId } });
    const execution = engine.executeStep(first.id);
    await inFlight;
    await engine.pause(runId);
    release();
    expect(await execution).toEqual({ status: 'completed', runState: 'paused' });
    expect(await stepStates(runId)).toEqual({ first: 'completed', second: 'pending' });

    await engine.resume(runId);
    await drain(engine, runId);
    expect((await engine.getRun(runId))!.state).toBe('completed');
  });

  it('fails a paused run when its in-flight step fails (no false completion on resume)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const inFlight = new Promise<void>((r) => (started = r));
    const def = flow({
      start: () => [{ key: 'only', handler: 'slowFail' }],
      handlers: {
        slowFail: {
          perform: async () => {
            started();
            await gate;
            throw new PermanentError('failed while paused');
          },
          commit: async () => {},
        },
      },
    });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, { idempotencyKey: 'pause-fail', input: {} });
    const only = await db.workflowStep.findFirstOrThrow({ where: { runId } });
    const execution = engine.executeStep(only.id);
    await inFlight;
    await engine.pause(runId);
    release();
    expect(await execution).toMatchObject({ status: 'failed', runState: 'failed' });
    await expect(engine.resume(runId)).rejects.toThrow(InvalidTransitionError);
  });
});

describe('restart', () => {
  it('a new process (new connection, new engine) sees the persisted state and finishes the run', async () => {
    const def = flow({
      start: () => [{ key: 'one', handler: 'next' }],
      handlers: {
        next: { commit: async () => ({ next: [{ key: 'two', handler: 'noop' }] }) },
        noop,
      },
    });
    const firstDb = createDb(process.env['DATABASE_URL']!);
    const first = engineFor([def as never], firstDb);
    const { runId } = await first.start(def.type, { idempotencyKey: 'restart', input: {} });
    const one = await firstDb.workflowStep.findFirstOrThrow({ where: { runId, key: 'one' } });
    await first.executeStep(one.id);
    await firstDb.$disconnect();

    const secondDb = createDb(process.env['DATABASE_URL']!);
    try {
      const second = engineFor([def as never], secondDb);
      const before = await second.getRun(runId);
      expect(before!.state).toBe('running');
      expect(before!.steps.map((s) => [s.key, s.state])).toEqual([
        ['one', 'completed'],
        ['two', 'pending'],
      ]);
      const two = before!.steps.find((s) => s.key === 'two')!;
      expect(await second.executeStep(two.id)).toEqual({
        status: 'completed',
        runState: 'completed',
      });
      const after = await second.getRun(runId);
      expect(after!.steps.find((s) => s.key === 'two')!.attemptHistory[0]!.workerId).toBe(
        second.workerId,
      );
      expect(second.workerId).not.toBe(first.workerId);
    } finally {
      await secondDb.$disconnect();
    }
  });
});

describe('deletion', () => {
  it('deleting a run removes its steps and attempts (used by erasure)', async () => {
    const def = flow({ start: () => [{ key: 'a', handler: 'noop' }], handlers: { noop } });
    const engine = engineFor([def as never]);
    const { runId } = await engine.start(def.type, { idempotencyKey: 'delete', input: {} });
    await drain(engine, runId);
    await db.workflowRun.delete({ where: { id: runId } });
    expect(await db.workflowStep.count({ where: { runId } })).toBe(0);
    expect(await db.stepAttempt.count({ where: { runId } })).toBe(0);
  });
});
