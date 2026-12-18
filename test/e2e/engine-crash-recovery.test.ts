// Worker interruption with real worker processes in engine mode (WORKFLOW_ENGINE=engine): the
// workflow-engine counterpart of crash-recovery.test.ts. `src/worker.ts` runs as a child process
// with slow dry-run providers (DRY_RUN_LATENCY_MS), so the lead's sends are leased when the
// worker is interrupted:
//   - SIGTERM: the worker lets the steps in flight finish, then exits 0 and marks itself stopped;
//   - SIGKILL (a crash): the steps stay leased until their lease (30 s) expires; the reaper in
//     another worker records the dead attempts as `lease_expired` with `outcomeUnknown`, and the
//     sends are retried and recorded exactly once.
import { spawn, type ChildProcess } from 'node:child_process';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SEND_MESSAGE_FLOW } from '../../src/flows/names.js';
import { checkConsistency } from '../../src/workflow/consistency.js';
import { recoveryStatus } from '../../src/workflow/recovery.js';
import { deleteKeys } from '../db/support.js';
import { e2eContext, hotSubmission, waitFor, type System } from './support.js';

const ctx = e2eContext();
const DEFAULT_PREFIX = 'bull';
const ENGINE = { WORKFLOW_ENGINE: 'engine' };
const children: ChildProcess[] = [];
const started: System[] = [];
const deadWorkers = new Set<string>();

beforeAll(async () => {
  await ctx.setup();
  await deleteKeys(ctx.workerConnection, DEFAULT_PREFIX);
});
// Workflow workers claim any due LeadFlow step in the database: close each test's systems.
afterEach(async () => {
  for (const system of started.splice(0).reverse()) await system.close();
});
afterAll(async () => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  // The killed worker can't mark itself stopped; drop its registry row (its leases were reaped).
  if (deadWorkers.size > 0)
    await ctx.db.workflowWorker.deleteMany({ where: { id: { in: [...deadWorkers] } } });
  await deleteKeys(ctx.workerConnection, 'leadflow:alerts');
  await ctx.teardown();
});

const start = async (...args: Parameters<typeof ctx.startSystem>) => {
  const system = await ctx.startSystem(...args);
  started.push(system);
  return system;
};

/** Starts `src/worker.ts` in engine mode; resolves once it logged "worker started". */
async function startWorkerProcess(system: System, env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/worker.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      LOG_LEVEL: 'info',
      OFFLINE_MODE: 'true',
      WORKFLOW_ENGINE: 'engine',
      MESSAGING_PROVIDER: 'dry-run',
      EMAIL_PROVIDER: 'dry-run',
      CRM_PROVIDER: 'dry-run',
      DRY_RUN_RECORD_PATH: system.recordPath,
      SALES_ALERT_EMAIL: 'sales@example.com',
      ALERT_WEBHOOK_URL: '',
      DATA_RETENTION_DAYS: '',
      PUBLIC_BASE_URL: '',
      UNSUBSCRIBE_SECRET: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr!.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  await waitFor('worker process started', async () => {
    if (child.exitCode !== null) throw new Error(`worker exited early:\n${output}`);
    return output.includes('"msg":"worker started"');
  });
  return { child, exited, output: () => output };
}

/** Captures an email-only hot lead on the engine: first contact by email plus a rep alert. */
async function captureEmailOnlyLead(system: System) {
  const res = await system.submit(hotSubmission(ctx.person({ phone: null })));
  expect(res.statusCode).toBe(200);
  return (res.json() as { leadId: string }).leadId;
}

const sendsOf = async (leadId: string) =>
  (await ctx.events(leadId)).filter((e) => e.type === 'message_sent' || e.type === 'rep_notified');

const sendStepsOf = (leadId: string) =>
  ctx.db.workflowStep.findMany({
    where: { run: { type: SEND_MESSAGE_FLOW, subjectType: 'lead', subjectId: leadId } },
    include: { attemptHistory: { orderBy: { number: 'asc' } } },
  });

const leasedSends = async (leadId: string) =>
  (await sendStepsOf(leadId)).filter((s) => s.state === 'leased').length;

describe('worker interruption (engine mode)', () => {
  it(
    'SIGTERM: the steps in flight complete before the worker exits',
    { timeout: 90_000 },
    async () => {
      const system = await start({ prefix: DEFAULT_PREFIX, pipeline: false, env: ENGINE });
      const worker = await startWorkerProcess(system, { DRY_RUN_LATENCY_MS: '4000' });
      const leadId = await captureEmailOnlyLead(system);
      await waitFor('both sends in flight', async () => (await leasedSends(leadId)) === 2, 30_000);
      expect(await sendsOf(leadId)).toEqual([]);

      worker.child.kill('SIGTERM');
      expect(await worker.exited).toBe(0);
      expect(worker.output()).toContain('"msg":"shutting down"');

      const sends = await sendsOf(leadId);
      expect(sends.map((e) => e.type).sort()).toEqual(['message_sent', 'rep_notified']);
      const steps = await sendStepsOf(leadId);
      expect(steps.map((s) => s.state)).toEqual(['completed', 'completed']);
      for (const step of steps)
        expect(step.attemptHistory.map((a) => a.outcome)).toEqual(['succeeded']);
      // The worker deregistered cleanly: not reported as stale.
      const workerId = steps[0]!.attemptHistory[0]!.workerId;
      const row = await ctx.db.workflowWorker.findUniqueOrThrow({ where: { id: workerId } });
      expect(row.stoppedAt).not.toBeNull();
    },
  );

  it(
    'SIGKILL: the leased steps are reaped, retried by another worker and sent exactly once',
    { timeout: 150_000 },
    async () => {
      const system = await start({ prefix: DEFAULT_PREFIX, pipeline: false, env: ENGINE });
      const crashing = await startWorkerProcess(system, { DRY_RUN_LATENCY_MS: '60000' });
      const leadId = await captureEmailOnlyLead(system);
      await waitFor('both sends in flight', async () => (await leasedSends(leadId)) === 2, 30_000);

      crashing.child.kill('SIGKILL');
      expect(await crashing.exited).toBeNull();
      const before = await sendStepsOf(leadId);
      expect(before.map((s) => s.state)).toEqual(['leased', 'leased']);
      const deadWorker = before[0]!.attemptHistory[0]!.workerId;
      deadWorkers.add(deadWorker);
      expect(await sendsOf(leadId)).toEqual([]);

      // A healthy worker takes over once the leases (30 s) expire.
      const recoveredAt = performance.now();
      await start({ prefix: DEFAULT_PREFIX, env: ENGINE });
      const sends = await waitFor(
        'leased sends recovered',
        async () => {
          const list = await sendsOf(leadId);
          return list.length === 2 && list;
        },
        120_000,
      );
      const recoveredAfterMs = performance.now() - recoveredAt;

      expect(sends.map((e) => e.type).sort()).toEqual(['message_sent', 'rep_notified']);
      // Exactly once: one successful provider call per message.
      const records = (await system.records()).filter((r) =>
        sends.some((e) => e.dedupeKey === r.key),
      );
      expect(records.map((r) => r.outcome)).toEqual(['success', 'success']);
      expect(new Set(records.map((r) => r.key)).size).toBe(2);

      // The history shows the crash: the dead worker's attempt ended by the reaper, flagged as
      // possibly having reached the provider, then a successful retry by another worker.
      const steps = await waitFor('steps completed', async () => {
        const list = await sendStepsOf(leadId);
        return list.every((s) => s.state === 'completed') && list;
      });
      for (const step of steps) {
        expect(step.attemptHistory.map((a) => a.outcome)).toEqual(['lease_expired', 'succeeded']);
        expect(step.attemptHistory[0]).toMatchObject({
          workerId: deadWorker,
          outcomeUnknown: true,
        });
        expect(step.attemptHistory[1]!.workerId).not.toBe(deadWorker);
        expect(step.attemptHistory[0]!.retryAt).not.toBeNull();
      }
      expect((await recoveryStatus(ctx.db)).expiredLeases).toBe(0);
      expect(await checkConsistency(ctx.db, { runTypes: [SEND_MESSAGE_FLOW] })).toEqual([]);
      console.log(
        `engine: leased sends recovered and sent ${Math.round(recoveredAfterMs / 1000)} s after the crash`,
      );
    },
  );
});
