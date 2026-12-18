// Failure injection for the workflow engine (Phase 5) against the real PostgreSQL test
// database: outages, stalls and restarts of the database seen through a TCP proxy or
// pg_terminate_backend, worker processes killed with SIGKILL, and a chaos run mixing them.
// After each scenario the tables are checked against every invariant (checkConsistency) and
// every committed business write is counted: each step's commit must happen exactly once.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../../src/db.js';
import { checkConsistency } from '../../src/workflow/consistency.js';
import { createWorkflowEngine, type WorkflowEngineOptions } from '../../src/workflow/engine.js';
import {
  SimulatedCrash,
  defineWorkflow,
  type StepHandler,
  type WorkflowDefinition,
} from '../../src/workflow/types.js';
import { createWorkflowWorker } from '../../src/workflow/worker.js';
import { killableWorkflow } from './fixtures/killableWorkflow.js';
import { startPgProxy, type PgProxy } from './pgProxy.js';

const DATABASE_URL = process.env['DATABASE_URL']!;
const db = createDb(DATABASE_URL);
const log = pino({ enabled: false });
const types: string[] = [];
const leadIds: string[] = [];
const workerIds: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
const tmp = mkdtempSync(join(tmpdir(), 'wf-failures-'));

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await db.workflowRun.deleteMany({ where: { type: { in: types } } });
  await db.lead.deleteMany({ where: { id: { in: leadIds } } });
  await db.workflowWorker.deleteMany({ where: { id: { in: workerIds } } });
  await db.$disconnect();
  rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function newType() {
  const type = `test-fail-${randomUUID()}`;
  types.push(type);
  return type;
}

/** A database client of its own (optionally through a proxy, or with an application name). */
function client(url = DATABASE_URL): Db {
  const d = createDb(url);
  cleanups.push(() => d.$disconnect().catch(() => {}));
  return d;
}

async function proxy(): Promise<PgProxy> {
  const p = await startPgProxy(DATABASE_URL);
  cleanups.push(() => p.close());
  return p;
}

function engine(
  database: Db,
  defs: WorkflowDefinition[],
  opts: Partial<WorkflowEngineOptions> = {},
) {
  const e = createWorkflowEngine({ db: database, log, definitions: defs as never, ...opts });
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

async function waitFor(what: string, check: () => Promise<boolean>, ms = 15_000) {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** Committed business writes, one string per commit. */
const writesOf = async (leadId: string) =>
  (await db.leadEvent.findMany({ where: { leadId } })).map(
    (e) => (e.payload as { step: string }).step,
  );

const runsIn = (type: string, state: string) =>
  db.workflowRun.count({ where: { type, state: state as never } });

/**
 * A workflow whose steps record each external call (in memory) and commit one business write
 * per step; `a` continues to `b`.
 */
function recordingFlow(leadId: string, handler: Partial<StepHandler> = {}) {
  const calls: string[] = [];
  const work: StepHandler = {
    retry: { initialDelayMs: 0, maxAttempts: 10 },
    ...handler,
    perform: async (ctx) => {
      calls.push(`${ctx.runId}/${ctx.stepKey}`);
      await handler.perform?.(ctx);
    },
    commit: async (tx, ctx) => {
      await tx.leadEvent.create({
        data: { leadId, type: 'message_sent', payload: { step: `${ctx.runId}/${ctx.stepKey}` } },
      });
      return ctx.stepKey === 'a' ? { next: [{ key: 'b', handler: 'work' }] } : {};
    },
  };
  const def = defineWorkflow({
    type: newType(),
    version: 1,
    start: () => [{ key: 'a', handler: 'work' }],
    handlers: { work },
  });
  return { def, calls };
}

/**
 * Runs due steps of `runIds` until they settle, as a worker's reaper and poller would: an error
 * (e.g. a dead pooled connection after a restart) is retried on the next round.
 */
async function finish(e: ReturnType<typeof engine>, runIds: string[]) {
  await waitFor('runs settled', async () => {
    try {
      await e.reapExpiredLeases();
      const due = await db.workflowStep.findMany({
        where: { runId: { in: runIds }, state: 'pending', availableAt: { lte: new Date() } },
      });
      for (const s of due) await e.executeStep(s.id);
    } catch {
      // next round
    }
    return (await db.workflowRun.count({ where: { id: { in: runIds }, state: 'running' } })) === 0;
  });
}

/** The invariants hold and every step committed exactly once. */
async function expectConsistent(type: string, leadId: string, runIds: string[]) {
  expect(await checkConsistency(db, { runTypes: [type] })).toEqual([]);
  const writes = await writesOf(leadId);
  const expected = runIds.flatMap((id) => [`${id}/a`, `${id}/b`]);
  expect(writes.sort()).toEqual(expected.sort());
}

describe('consistency checker', () => {
  it('reports corrupted rows (so an empty report means something)', async () => {
    const def = defineWorkflow({
      type: newType(),
      version: 1,
      start: () => [
        { key: 'x', handler: 'noop' },
        { key: 'y', handler: 'noop' },
      ],
      handlers: { noop: { commit: async () => {} } },
    });
    const e = engine(db, [def]);
    const { runId } = await e.start(def.type, { idempotencyKey: 'corrupt', input: {} });
    expect(await checkConsistency(db, { runTypes: [def.type] })).toEqual([]);
    const x = await db.workflowStep.findFirstOrThrow({ where: { runId, key: 'x' } });
    const y = await db.workflowStep.findFirstOrThrow({ where: { runId, key: 'y' } });
    // A running attempt on a step that isn't leased (and an attempt count that disagrees).
    await db.stepAttempt.create({
      data: { stepId: x.id, runId, number: 1, workerId: 'ghost', leaseVersion: 1 },
    });
    // Both steps cancelled behind the engine's back: a running run with nothing left to do.
    await db.workflowStep.updateMany({
      where: { runId },
      data: { state: 'cancelled', finishedAt: new Date() },
    });
    expect(await checkConsistency(db, { runTypes: [def.type] })).toEqual(
      [
        { rule: 'attempt_count', id: x.id },
        { rule: 'running_run_settled', id: runId },
        { rule: 'stray_running_attempt', id: x.id },
      ].sort((a, b) => a.rule.localeCompare(b.rule) || a.id.localeCompare(b.id)),
    );
    expect(y.id).toBeDefined();
  });
});

describe('database unavailable', () => {
  it('an outage during perform aborts the attempt (lease unrenewable); recovered once it ends', async () => {
    const l = await lead();
    const { def, calls } = recordingFlow(l.id, { perform: () => sleep(2_000) });
    const p = await proxy();
    const proxied = engine(client(p.url), [def], { leaseMs: 600, heartbeatMs: 150 });
    const healthy = engine(db, [def]);
    const { runId } = await healthy.start(def.type, { idempotencyKey: 'outage', input: {} });
    const a = await db.workflowStep.findFirstOrThrow({ where: { runId, key: 'a' } });

    const execution = proxied.executeStep(a.id);
    await waitFor('perform started', async () => calls.length === 1);
    const outageAt = Date.now();
    p.down();
    expect(await execution).toEqual({ status: 'lease_lost' });
    // It gave up once the lease could no longer be valid, without waiting for perform (2 s).
    expect(Date.now() - outageAt).toBeLessThan(1_500);

    p.up();
    await finish(proxied, [runId]);
    expect((await healthy.getRun(runId))!.state).toBe('completed');
    const attempts = await db.stepAttempt.findMany({
      where: { stepId: a.id },
      orderBy: { number: 'asc' },
    });
    expect(attempts.map((x) => [x.outcome, x.outcomeUnknown])).toEqual([
      ['lease_expired', true],
      ['succeeded', false],
    ]);
    expect(calls.filter((c) => c.endsWith('/a'))).toHaveLength(2);
    await expectConsistent(def.type, l.id, [runId]);
  });

  it('an outage at commit writes nothing; the step is recovered and committed once', async () => {
    const l = await lead();
    const p = await proxy();
    const { def } = recordingFlow(l.id);
    let cut = false;
    const proxied = engine(client(p.url), [def], {
      leaseMs: 400,
      heartbeatMs: 100,
      faults: {
        afterPerform: async () => {
          if (!cut) {
            cut = true;
            p.down();
          }
        },
      },
    });
    const { runId } = await proxied.start(def.type, { idempotencyKey: 'commit-outage', input: {} });
    const a = await db.workflowStep.findFirstOrThrow({ where: { runId, key: 'a' } });
    // The commit fails, and so does recording the failure: the attempt can't write anything.
    await expect(proxied.executeStep(a.id)).rejects.toThrow();
    expect(await writesOf(l.id)).toEqual([]);
    expect(await db.workflowStep.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({
      state: 'leased',
    });

    p.up();
    await sleep(450);
    await finish(proxied, [runId]);
    await expectConsistent(def.type, l.id, [runId]);
  });

  it('the worker rides out an outage and resumes claiming when the database is back', async () => {
    const l = await lead();
    const p = await proxy();
    const { def } = recordingFlow(l.id);
    const proxiedDb = client(p.url);
    const e = engine(proxiedDb, [def]);
    const worker = createWorkflowWorker({
      db: proxiedDb,
      engine: e,
      log,
      poll: { minMs: 20, maxMs: 100 },
      reaperIntervalMs: 100,
      registryHeartbeatMs: 100,
    });
    await worker.start();
    cleanups.push(() => worker.stop());
    p.down();
    const starter = engine(db, [def]);
    const runIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      runIds.push((await starter.start(def.type, { idempotencyKey: `o${i}`, input: {} })).runId);
    }
    await sleep(1_000);
    expect(await runsIn(def.type, 'completed')).toBe(0);

    p.up();
    await waitFor('every run completed', async () => (await runsIn(def.type, 'completed')) === 8);
    await worker.stop();
    expect(
      (await db.workflowWorker.findUniqueOrThrow({ where: { id: e.workerId } })).stoppedAt,
    ).not.toBeNull();
    await expectConsistent(def.type, l.id, runIds);
  });

  it('a network stall past the lease: another worker takes over; the stalled commit is fenced out', async () => {
    const l = await lead();
    const p = await proxy();
    const { def, calls } = recordingFlow(l.id);
    let stalled = false;
    const slow = engine(client(p.url), [def], {
      leaseMs: 500,
      heartbeatMs: 100,
      faults: {
        afterPerform: async () => {
          if (!stalled) {
            stalled = true;
            p.hang();
          }
        },
      },
    });
    const healthy = engine(db, [def], { retry: { initialDelayMs: 0 } });
    const { runId } = await healthy.start(def.type, { idempotencyKey: 'stall', input: {} });
    const a = await db.workflowStep.findFirstOrThrow({ where: { runId, key: 'a' } });

    const execution = slow.executeStep(a.id);
    await waitFor('the stall', async () => stalled);
    await sleep(600);
    await finish(healthy, [runId]);
    expect((await healthy.getRun(runId))!.state).toBe('completed');

    p.up(); // the stalled commit reaches the database now
    expect(await execution).toEqual({ status: 'lease_lost' });
    expect(calls.filter((c) => c.endsWith('/a'))).toHaveLength(2);
    await expectConsistent(def.type, l.id, [runId]);
  });
});

describe('database restart', () => {
  /** Terminates every server connection of one client (as a restart does to all of them). */
  const killConnections = (appName: string) =>
    db.$queryRaw<{ killed: boolean }[]>`
      SELECT pg_terminate_backend(pid) AS killed FROM pg_stat_activity
      WHERE application_name = ${appName}`;

  function namedClient(appName: string) {
    const url = new URL(DATABASE_URL);
    url.searchParams.set('application_name', appName);
    return client(url.toString());
  }

  it('connections killed inside the commit roll it back; the pool reconnects; committed once', async () => {
    const l = await lead();
    const appName = `wf-restart-${randomUUID().slice(0, 8)}`;
    const { def } = recordingFlow(l.id);
    let killed = 0;
    const engineDb = namedClient(appName);
    // Several pooled connections, so the restart leaves dead ones behind for the next
    // transactions to pick up (the engine's bookkeeping retries through them).
    await Promise.all(Array.from({ length: 4 }, () => engineDb.$executeRaw`SELECT pg_sleep(0.05)`));
    const e = engine(engineDb, [def], {
      faults: {
        beforeCommit: async () => {
          if (killed++ === 0) await killConnections(appName);
        },
      },
    });
    const { runId } = await e.start(def.type, { idempotencyKey: 'restart', input: {} });
    const a = await db.workflowStep.findFirstOrThrow({ where: { runId, key: 'a' } });
    const outcome = await e.executeStep(a.id);
    // The commit died with its connection: retried (the external call's outcome is unknown).
    expect(outcome).toMatchObject({ status: 'rescheduled', reason: 'retryable_error' });
    expect(await writesOf(l.id)).toEqual([]);
    expect(
      (await db.stepAttempt.findFirstOrThrow({ where: { stepId: a.id } })).outcomeUnknown,
    ).toBe(true);

    // Idle connections die too, between operations.
    await killConnections(appName);
    await finish(e, [runId]);
    await expectConsistent(def.type, l.id, [runId]);
  });

  it('repeated restarts under a running worker: every run completes, each commit once', async () => {
    const l = await lead();
    const appName = `wf-restarts-${randomUUID().slice(0, 8)}`;
    const { def } = recordingFlow(l.id, { perform: () => sleep(30) });
    const workerDb = namedClient(appName);
    const e = engine(workerDb, [def], { leaseMs: 1_000 });
    const worker = createWorkflowWorker({
      db: workerDb,
      engine: e,
      log,
      poll: { minMs: 20, maxMs: 50 },
      reaperIntervalMs: 100,
    });
    const runIds: string[] = [];
    for (let i = 0; i < 15; i++) {
      runIds.push((await e.start(def.type, { idempotencyKey: `r${i}`, input: {} })).runId);
    }
    await worker.start();
    cleanups.push(() => worker.stop());
    for (let i = 0; i < 10; i++) {
      await sleep(100);
      await killConnections(appName);
    }
    await waitFor('every run completed', async () => (await runsIn(def.type, 'completed')) === 15);
    await worker.stop();
    await expectConsistent(def.type, l.id, runIds);
  });
});

describe('worker termination (SIGKILL)', () => {
  it('a killed worker’s steps are recovered by another; no committed step runs again', async () => {
    const l = await lead();
    const type = newType();
    const callsFile = join(tmp, `${type}.calls`);
    writeFileSync(callsFile, '');
    const def = killableWorkflow(type, { callsFile, performMs: 300 });
    const starter = engine(db, [def]);
    const runIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      runIds.push(
        (await starter.start(type, { idempotencyKey: `k${i}`, input: { leadId: l.id } })).runId,
      );
    }
    const childId = `child-${randomUUID()}`;
    workerIds.push(childId);
    const child: ChildProcess = spawn(
      process.execPath,
      ['--import', 'tsx', 'test/db/fixtures/workflowChildWorker.ts'],
      {
        env: {
          ...process.env,
          WF_TYPE: type,
          WF_CALLS_FILE: callsFile,
          WF_PERFORM_MS: '300',
          WF_WORKER_ID: childId,
          WF_LEASE_MS: '1000',
          WF_CONCURRENCY: '3',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    cleanups.push(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
    let output = '';
    child.stdout!.on('data', (c: Buffer) => (output += c.toString()));
    child.stderr!.on('data', (c: Buffer) => (output += c.toString()));
    const exited = new Promise<NodeJS.Signals | null>((r) => child.on('exit', (_c, s) => r(s)));

    // Kill it while it holds leases and has committed some steps.
    await waitFor(
      `the child to be mid-work (output: ${output})`,
      async () =>
        (await db.workflowStep.count({ where: { leaseOwner: childId } })) > 0 &&
        (await writesOf(l.id)).length >= 2,
    );
    child.kill('SIGKILL');
    expect(await exited).toBe('SIGKILL');
    const orphaned = await db.workflowStep.findMany({
      where: { runId: { in: runIds }, state: 'leased' },
    });
    const committedBefore = await writesOf(l.id);
    // Unclean: the registry row was never marked stopped.
    expect(
      (await db.workflowWorker.findUniqueOrThrow({ where: { id: childId } })).stoppedAt,
    ).toBeNull();

    const rescuer = engine(db, [def], { leaseMs: 5_000 });
    const worker = createWorkflowWorker({
      db,
      engine: rescuer,
      log,
      poll: { minMs: 20, maxMs: 50 },
      reaperIntervalMs: 100,
    });
    await worker.start();
    cleanups.push(() => worker.stop());
    await waitFor('every run completed', async () => (await runsIn(type, 'completed')) === 6);
    await worker.stop();

    await expectConsistent(type, l.id, runIds);
    // External calls: once per step, plus one repeat per step the kill interrupted.
    const callLines = readFileSync(callsFile, 'utf8').trim().split('\n');
    const perStep = new Map<string, number>();
    for (const line of callLines) {
      const step = line.split(' ')[0]!;
      perStep.set(step, (perStep.get(step) ?? 0) + 1);
    }
    expect(perStep.size).toBe(12);
    const repeated = [...perStep].filter(([, n]) => n > 1).map(([s]) => s);
    const interrupted = await db.stepAttempt.findMany({
      where: { runId: { in: runIds }, outcomeUnknown: true },
      include: { step: true },
    });
    // Every repeated call was recorded as an unknown outcome. Not every unknown outcome was
    // repeated: a kill between the claim and the call is flagged too (ADR 0009 §2).
    const unknown = new Set(interrupted.map((x) => `${x.runId}/${x.step.key}`));
    expect(repeated.filter((step) => !unknown.has(step))).toEqual([]);
    expect(interrupted.length).toBe(orphaned.length);
    // Steps committed before the kill never ran again.
    for (const step of committedBefore) expect(perStep.get(step)).toBe(1);
  });
});

describe('chaos', () => {
  it('outages, stalls, resets, restarts and crashes at random: all runs complete, each commit once', async () => {
    // Deterministic chaos (logged seed) so a failure can be replayed.
    let seed = Number(process.env['WF_CHAOS_SEED'] ?? Date.now() % 100_000);
    const initialSeed = seed;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const l = await lead();
    const { def } = recordingFlow(l.id, { perform: () => sleep(random() * 40) });
    const proxies = [await proxy(), await proxy()];
    const workers = proxies.map((p, i) => {
      const d = client(p.url);
      const e = engine(d, [def], {
        leaseMs: 500,
        heartbeatMs: 120,
        retry: { initialDelayMs: 0 },
        // The second worker also crashes at random points (no cleanup, lease expires).
        ...(i === 1 && {
          faults: {
            afterPerform: async () => {
              if (random() < 0.1) throw new SimulatedCrash('chaos afterPerform');
            },
            beforeCommit: async () => {
              if (random() < 0.1) throw new SimulatedCrash('chaos beforeCommit');
            },
          },
        }),
      });
      return createWorkflowWorker({
        db: d,
        engine: e,
        log,
        concurrency: 4,
        poll: { minMs: 20, maxMs: 60 },
        reaperIntervalMs: 100,
        shutdownTimeoutMs: 500,
      });
    });
    const starter = engine(db, [def]);
    const runIds: string[] = [];
    for (let i = 0; i < 30; i++) {
      runIds.push((await starter.start(def.type, { idempotencyKey: `c${i}`, input: {} })).runId);
    }
    await Promise.all(workers.map((w) => w.start()));
    cleanups.push(() => Promise.all(workers.map((w) => w.stop())).then(() => {}));

    const events: string[] = [];
    for (let t = 0; t < 20; t++) {
      const p = proxies[Math.floor(random() * proxies.length)]!;
      const r = random();
      if (r < 0.3) {
        p.reset();
        events.push('reset');
      } else if (r < 0.55) {
        p.down();
        await sleep(150 + random() * 300);
        p.up();
        events.push('down');
      } else if (r < 0.75) {
        p.hang();
        await sleep(100 + random() * 700);
        p.up();
        events.push('hang');
      }
      await sleep(100);
    }
    for (const p of proxies) p.up();

    try {
      await waitFor(
        'every run completed',
        async () => (await runsIn(def.type, 'completed')) === 30,
        30_000,
      );
    } catch (err) {
      throw new Error(`chaos seed ${initialSeed} (${events.join(',')}): ${String(err)}`, {
        cause: err,
      });
    }
    await Promise.all(workers.map((w) => w.stop()));
    await expectConsistent(def.type, l.id, runIds);
  }, 60_000);
});
