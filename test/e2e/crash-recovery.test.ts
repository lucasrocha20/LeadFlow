// Worker interruption and job recovery with real worker processes
// (docs/meridian/END_TO_END_VALIDATION.md, section 3). `src/worker.ts` runs as a child process
// with dry-run providers that take a while to answer (DRY_RUN_LATENCY_MS), so a send is in
// flight when the worker is interrupted:
//   - SIGTERM: the worker finishes the job in flight, then exits 0;
//   - SIGKILL (a crash): the job stays "active" until its lock expires; BullMQ's stalled-job
//     check in another worker hands it back, and it is sent exactly once.
// The worker process uses BullMQ's default prefix, in the test Redis database.
import { spawn, type ChildProcess } from 'node:child_process';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEND_MESSAGE } from '../../src/queue.js';
import { deleteKeys } from '../db/support.js';
import { e2eContext, hotSubmission, waitFor, type System } from './support.js';

const ctx = e2eContext();
const DEFAULT_PREFIX = 'bull';
const children: ChildProcess[] = [];

beforeAll(async () => {
  await ctx.setup();
  // Start from empty default-prefix queues (the guard ensures this is the test Redis database).
  await deleteKeys(ctx.workerConnection, DEFAULT_PREFIX);
});
afterAll(async () => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  // The worker process keeps its alert state under the app's default key prefix.
  await deleteKeys(ctx.workerConnection, 'leadflow:alerts');
  await ctx.teardown();
});

/** Starts `src/worker.ts` as its own process; resolves once it logged "worker started". */
async function startWorkerProcess(system: System, env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/worker.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      LOG_LEVEL: 'info',
      OFFLINE_MODE: 'true',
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

/** Captures an email-only hot lead: first contact by email plus a rep alert (two sends). */
async function captureEmailOnlyLead(system: System) {
  const person = ctx.person({ phone: null });
  const res = await system.submit(hotSubmission(person));
  expect(res.statusCode).toBe(200);
  return (res.json() as { leadId: string }).leadId;
}

const sendsOf = async (leadId: string) =>
  (await ctx.events(leadId)).filter((e) => e.type === 'message_sent' || e.type === 'rep_notified');

describe('worker interruption', () => {
  it(
    'SIGTERM: the job in flight completes before the worker exits',
    { timeout: 60_000 },
    async () => {
      const system = await ctx.startSystem({ prefix: DEFAULT_PREFIX, pipeline: false });
      const sendQueue = new Queue(SEND_MESSAGE, { connection: ctx.workerConnection });
      try {
        const worker = await startWorkerProcess(system, { DRY_RUN_LATENCY_MS: '4000' });
        const leadId = await captureEmailOnlyLead(system);
        await waitFor('a send in flight', async () => (await sendQueue.getActiveCount()) > 0);
        expect(await sendsOf(leadId)).toEqual([]);

        worker.child.kill('SIGTERM');
        expect(await worker.exited).toBe(0);
        expect(worker.output()).toContain('"msg":"shutting down"');

        // Both sends finished during the graceful shutdown.
        const sends = await sendsOf(leadId);
        expect(sends.map((e) => e.type).sort()).toEqual(['message_sent', 'rep_notified']);
        expect(await sendQueue.getActiveCount()).toBe(0);
      } finally {
        await sendQueue.close();
      }
    },
  );

  it(
    'SIGKILL: the stalled job is recovered by another worker and sent exactly once',
    { timeout: 150_000 },
    async () => {
      const system = await ctx.startSystem({ prefix: DEFAULT_PREFIX, pipeline: false });
      const sendQueue = new Queue(SEND_MESSAGE, { connection: ctx.workerConnection });
      try {
        // Slow enough that the sends are still in flight when the worker dies.
        const crashing = await startWorkerProcess(system, { DRY_RUN_LATENCY_MS: '60000' });
        const leadId = await captureEmailOnlyLead(system);
        await waitFor('both sends in flight', async () => (await sendQueue.getActiveCount()) === 2);

        crashing.child.kill('SIGKILL');
        expect(await crashing.exited).toBeNull();
        // Nothing was sent, and the jobs are stuck "active" under the dead worker's lock.
        expect(await sendsOf(leadId)).toEqual([]);
        expect(await sendQueue.getActiveCount()).toBe(2);

        // A healthy worker takes over. BullMQ notices the expired locks (30 s lock duration,
        // 30 s stalled-check interval) and hands the jobs back out.
        const started = performance.now();
        await ctx.startSystem({ prefix: DEFAULT_PREFIX });
        const sends = await waitFor(
          'stalled sends recovered',
          async () => {
            const list = await sendsOf(leadId);
            return list.length === 2 && list;
          },
          120_000,
        );
        const recoveredAfterMs = performance.now() - started;

        expect(sends.map((e) => e.type).sort()).toEqual(['message_sent', 'rep_notified']);
        // Exactly once: one event per message, one successful provider call per message.
        const records = (await system.records()).filter((r) =>
          sends.some((e) => e.dedupeKey === r.key),
        );
        expect(records.map((r) => r.outcome)).toEqual(['success', 'success']);
        expect(new Set(records.map((r) => r.key)).size).toBe(2);
        expect(await sendQueue.getActiveCount()).toBe(0);
        console.log(
          `stalled jobs recovered and sent ${Math.round(recoveredAfterMs / 1000)} s after the crash`,
        );
      } finally {
        await sendQueue.close();
      }
    },
  );
});
