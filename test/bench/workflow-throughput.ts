// Workflow engine throughput and latency benchmark (Phase 8). Not a test: it measures and prints.
//
//   node --env-file=.env --import tsx test/bench/workflow-throughput.ts \
//     [--runs 1000] [--steps 3] [--workers 1,2,4] [--concurrency 10] [--idle-samples 10]
//     [--processes]
//
// Runs only against the guarded test database (TEST_DATABASE_URL, name ending in _test), with
// its own workflow types; it deletes every row it creates. Each worker has its own connection
// pool. By default all workers share this Node process (and its one main thread, which then
// limits throughput); with --processes each worker is a child process running this script with
// --role worker, as in production.
// The steps are no-ops (perform does nothing, commit starts the next step): the numbers are the
// engine's own overhead (claim, lease, attempt history, fenced commit, outbox write), not
// LeadFlow's business work.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pino from 'pino';
import { createDb, type Db } from '../../src/db.js';
import { checkConsistency } from '../../src/workflow/consistency.js';
import { createWorkflowEngine } from '../../src/workflow/engine.js';
import { defineWorkflow, type StepHandler } from '../../src/workflow/types.js';
import { createWorkflowWorker, type WorkflowWorker } from '../../src/workflow/worker.js';
import { resolveTestTargets } from '../setup/guard.js';

const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '1000' },
    steps: { type: 'string', default: '3' },
    workers: { type: 'string', default: '1,2,4' },
    concurrency: { type: 'string', default: '10' },
    'idle-samples': { type: 'string', default: '10' },
    processes: { type: 'boolean', default: false },
    role: { type: 'string', default: 'main' },
    type: { type: 'string' },
  },
});
const RUNS = Number(values.runs);
const STEPS = Number(values.steps);
const WORKER_COUNTS = values.workers.split(',').map(Number);
const CONCURRENCY = Number(values.concurrency);
const IDLE_SAMPLES = Number(values['idle-samples']);

const { testDatabaseUrl } = resolveTestTargets(process.env);
const log = pino({ enabled: false });
const db = createDb(testDatabaseUrl);
const pools: Db[] = [];
const types: string[] = [];
const workerIds: string[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (sorted: number[], p: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]! : 0;
const summary = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  return { p50: pct(s, 50), p95: pct(s, 95), max: s.at(-1) ?? 0 };
};

/** A chain of `steps` no-op steps. */
function chain(steps: number, type = `bench-${randomUUID()}`) {
  types.push(type);
  const step: StepHandler = {
    commit: async (_tx, ctx) => {
      const n = Number(ctx.stepKey.slice(1));
      return n < steps ? { next: [{ key: `s${n + 1}`, handler: 'step' }] } : {};
    },
  };
  return defineWorkflow({
    type,
    version: 1,
    start: () => [{ key: 's1', handler: 'step' }],
    handlers: { step },
  });
}

interface BenchWorker {
  start(): Promise<void>;
  stop(): Promise<void>;
}

function startWorkers(def: ReturnType<typeof chain>, count: number): Promise<BenchWorker[]> {
  return values.processes ? workerProcesses(def, count) : Promise.resolve(inProcess(def, count));
}

function inProcess(def: ReturnType<typeof chain>, count: number): WorkflowWorker[] {
  return Array.from({ length: count }, () => {
    const pool = createDb(testDatabaseUrl);
    pools.push(pool);
    const engine = createWorkflowEngine({ db: pool, log, definitions: [def] as never });
    workerIds.push(engine.workerId);
    // Production defaults: poll 1–5 s when idle, immediately while batches come back full.
    return createWorkflowWorker({ db: pool, engine, log, concurrency: CONCURRENCY });
  });
}

/** Child processes, connected and idle; `start` tells them to begin polling. */
async function workerProcesses(def: ReturnType<typeof chain>, count: number) {
  const script = fileURLToPath(import.meta.url);
  return Promise.all(
    Array.from({ length: count }, async (): Promise<BenchWorker> => {
      const child: ChildProcess = spawn(
        process.execPath,
        ['--import', 'tsx', script, '--role', 'worker', '--type', def.type].concat([
          '--steps',
          String(STEPS),
          '--concurrency',
          String(CONCURRENCY),
        ]),
        { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] },
      );
      const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
      const lines = createInterface({ input: child.stdout! });
      const id = await new Promise<string>((resolve, reject) => {
        child.on('exit', (code) => reject(new Error(`bench worker exited (${code})`)));
        lines.on('line', (line) => {
          const m = /^ready (\S+)$/.exec(line);
          if (m) resolve(m[1]!);
        });
      });
      workerIds.push(id);
      return {
        start: async () => void child.stdin!.write('go\n'),
        stop: async () => {
          child.kill('SIGTERM');
          await exited;
        },
      };
    }),
  );
}

/** --role worker: one workflow worker in this process, started on "go", stopped on SIGTERM. */
async function workerRole() {
  const def = chain(STEPS, values.type!);
  const engine = createWorkflowEngine({ db, log, definitions: [def] as never });
  const worker = createWorkflowWorker({ db, engine, log, concurrency: CONCURRENCY });
  await db.$queryRaw`SELECT 1`; // connected before reporting ready
  process.on('SIGTERM', () => {
    void worker
      .stop()
      .then(() => db.$disconnect())
      .then(() => process.exit(0));
  });
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (line === 'go') void worker.start();
  });
  console.log(`ready ${engine.workerId}`);
}

const dbNow = async () =>
  (await db.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0]!.now.getTime();

async function drain(workerCount: number) {
  const def = chain(STEPS);
  const starter = createWorkflowEngine({ db, log, definitions: [def] as never });
  workerIds.push(starter.workerId);

  // Start rate: RUNS runs, 20 concurrent starters (each start is one transaction).
  const t0 = performance.now();
  let next = 0;
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      while (next < RUNS) {
        const i = next++;
        await starter.start(def.type, { idempotencyKey: `r${i}`, input: {} });
      }
    }),
  );
  const startSeconds = (performance.now() - t0) / 1000;

  // Drain: workers start on a backlog of RUNS due first steps.
  const workers = await startWorkers(def, workerCount);
  const from = await dbNow();
  await Promise.all(workers.map((w) => w.start()));
  for (;;) {
    const done = await db.workflowRun.count({ where: { type: def.type, state: 'completed' } });
    if (done === RUNS) break;
    await sleep(100);
  }
  await Promise.all(workers.map((w) => w.stop()));

  const runs = await db.workflowRun.findMany({
    where: { type: def.type },
    select: { createdAt: true, finishedAt: true },
  });
  const to = Math.max(...runs.map((r) => r.finishedAt!.getTime()));
  const drainSeconds = (to - from) / 1000;
  const attempts = await db.stepAttempt.findMany({
    where: { step: { run: { type: def.type } } },
    select: { outcome: true, startedAt: true, finishedAt: true, workerId: true, stepId: true },
  });
  const violations = await checkConsistency(db, { runTypes: [def.type] });
  return {
    workers: workerCount,
    workerProcesses: values.processes,
    concurrencyPerWorker: CONCURRENCY,
    runs: RUNS,
    stepsPerRun: STEPS,
    startsPerSecond: Math.round(RUNS / startSeconds),
    drainSeconds: Number(drainSeconds.toFixed(2)),
    stepsPerSecond: Math.round((RUNS * STEPS) / drainSeconds),
    runsPerSecond: Math.round(RUNS / drainSeconds),
    attemptMs: summary(attempts.map((a) => a.finishedAt!.getTime() - a.startedAt.getTime())),
    check: {
      attempts: attempts.length,
      allSucceeded: attempts.every((a) => a.outcome === 'succeeded'),
      oneAttemptPerStep: new Set(attempts.map((a) => a.stepId)).size === attempts.length,
      workersUsed: new Set(attempts.map((a) => a.workerId)).size,
      consistencyViolations: violations.length,
    },
  };
}

/** Start-to-finish latency of single runs while the workers are idle (no BullMQ wake-ups). */
async function idleLatency() {
  const def = chain(1);
  const starter = createWorkflowEngine({ db, log, definitions: [def] as never });
  workerIds.push(starter.workerId);
  const workers = await startWorkers(def, 1);
  await Promise.all(workers.map((w) => w.start()));
  const latencies: number[] = [];
  try {
    for (let i = 0; i < IDLE_SAMPLES; i++) {
      await sleep(500 + Math.random() * 6_000); // let the poller back off to anywhere in 1–5 s
      const { runId } = await starter.start(def.type, { idempotencyKey: `i${i}`, input: {} });
      for (;;) {
        const run = await db.workflowRun.findUniqueOrThrow({ where: { id: runId } });
        if (run.finishedAt) {
          latencies.push(run.finishedAt.getTime() - run.createdAt.getTime());
          break;
        }
        await sleep(20);
      }
    }
  } finally {
    await Promise.all(workers.map((w) => w.stop()));
  }
  return { samples: IDLE_SAMPLES, latencyMs: summary(latencies) };
}

async function main() {
  const pg = (
    await db.$queryRaw<{ v: string }[]>`SELECT current_setting('server_version') AS v`
  )[0]!.v;
  const results = [];
  for (const count of WORKER_COUNTS) {
    const result = await drain(count);
    results.push(result);
    console.log(JSON.stringify(result));
  }
  const idle = await idleLatency();
  console.log(JSON.stringify({ idle }));
  console.log(
    JSON.stringify({
      environment: { node: process.version, postgres: pg, cpus: navigator.hardwareConcurrency },
    }),
  );
}

if (values.role === 'worker') {
  await workerRole();
} else {
  try {
    await main();
  } finally {
    await db.workflowRun.deleteMany({ where: { type: { in: types } } });
    await db.workflowWorker.deleteMany({ where: { id: { in: workerIds } } });
    await Promise.all([...pools, db].map((d) => d.$disconnect()));
  }
}
