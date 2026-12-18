// Live startup and restart check of the built application (Phase 8). Not a test: it runs the
// compiled API and worker (`dist/server.js`, `dist/worker.js`) as real processes in engine mode,
// with dry-run providers and OFFLINE_MODE, and prints what it observed as JSON lines.
//
//   npm run build
//   node --env-file=.env --import tsx test/bench/live-check.ts [--restart-postgres]
//
// Scenarios: clean startup (health, readiness); a capture processed end to end through the admin
// API; the worker stopped (SIGTERM) while a lead is captured, then restarted; optionally the
// PostgreSQL container restarted under both processes (`docker compose restart postgres`); a
// clean shutdown. Runs only against the guarded test database and Redis (TEST_DATABASE_URL,
// TEST_REDIS_URL), on port 3099, with synthetic `.example` leads that it deletes afterwards.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Redis } from 'ioredis';
import { createDb } from '../../src/db.js';
import { LEADFLOW_WORKFLOWS } from '../../src/flows/names.js';
import { checkConsistency } from '../../src/workflow/consistency.js';
import { deleteKeys } from '../db/support.js';
import { resolveTestTargets } from '../setup/guard.js';

const { values } = parseArgs({ options: { 'restart-postgres': { type: 'boolean' } } });
const { testDatabaseUrl, testRedisUrl } = resolveTestTargets(process.env);
if (!existsSync('dist/server.js') || !existsSync('dist/worker.js')) {
  throw new Error('dist/ is missing: run `npm run build` first');
}

const PORT = 3099;
const BASE = `http://127.0.0.1:${PORT}`;
const formSecret = randomBytes(24).toString('hex');
const adminToken = randomBytes(24).toString('hex');
const recordDir = mkdtempSync(join(tmpdir(), 'leadflow-live-check-'));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  NODE_ENV: 'production',
  LOG_LEVEL: 'info',
  DATABASE_URL: testDatabaseUrl,
  REDIS_URL: testRedisUrl,
  HOST: '127.0.0.1',
  PORT: String(PORT),
  WORKFLOW_ENGINE: 'engine',
  OFFLINE_MODE: 'true',
  MESSAGING_PROVIDER: 'dry-run',
  EMAIL_PROVIDER: 'dry-run',
  CRM_PROVIDER: 'dry-run',
  DRY_RUN_RECORD_PATH: join(recordDir, 'records.jsonl'),
  DRY_RUN_EMAIL_FAILURE: 'none',
  DRY_RUN_WHATSAPP_FAILURE: 'none',
  DRY_RUN_CRM_FAILURE: 'none',
  DRY_RUN_LATENCY_MS: '0',
  SALES_ALERT_EMAIL: 'sales@example.com',
  FORM_WEBHOOK_SECRET: formSecret,
  ADMIN_TOKEN: adminToken,
  RATE_LIMIT_PER_MINUTE: '0',
  ALERT_WEBHOOK_URL: '',
  DATA_RETENTION_DAYS: '',
  PUBLIC_BASE_URL: '',
  UNSUBSCRIBE_SECRET: '',
};

const db = createDb(testDatabaseUrl);
const redis = new Redis(testRedisUrl, { maxRetriesPerRequest: null });
const leadIds: string[] = [];
const processes: Proc[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const report = (scenario: string, data: Record<string, unknown>) =>
  console.log(JSON.stringify({ scenario, ...data }));

interface Proc {
  name: string;
  child: ChildProcess;
  lines: Record<string, unknown>[];
  exited: Promise<number | null>;
}

/** Starts a compiled entry point; resolves once its log contains `readyMsg`. */
async function launch(
  name: string,
  script: string,
  readyMsg: string,
): Promise<Proc & { ms: number }> {
  const t0 = performance.now();
  const child = spawn(process.execPath, [script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines: Record<string, unknown>[] = [];
  let buffer = '';
  const onData = (chunk: Buffer) => {
    buffer += chunk.toString();
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      try {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        lines.push({ level: 60, msg: `(non-JSON output) ${line.slice(0, 200)}` });
      }
    }
  };
  child.stdout!.on('data', onData);
  child.stderr!.on('data', onData);
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  const proc = { name, child, lines, exited };
  processes.push(proc);
  await until(`${name} ready`, async () => {
    if (child.exitCode !== null)
      throw new Error(`${name} exited early: ${problems(proc).join('; ')}`);
    return lines.some((l) => l['msg'] === readyMsg);
  });
  return { ...proc, ms: Math.round(performance.now() - t0) };
}

async function until<T>(
  what: string,
  check: () => Promise<T | false | null | undefined>,
  ms = 60_000,
) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** Warnings and errors a process logged (messages only: no fields, which may hold data). */
const problems = (proc: Proc, since = 0) =>
  proc.lines
    .slice(since)
    .filter((l) => Number(l['level']) >= 40)
    .map((l) => `${l['level'] === 40 ? 'warn' : 'error'}: ${String(l['msg'])}`);

async function stop(proc: Proc) {
  proc.child.kill('SIGTERM');
  return proc.exited;
}

const admin = async (path: string) => {
  const res = await fetch(`${BASE}/admin/api${path}`, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json() as Promise<Record<string, unknown>>;
};

/** Captures a synthetic email-only hot lead; returns its id and the request's correlation id. */
async function capture() {
  const res = await fetch(`${BASE}/webhooks/forms/website`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-secret': formSecret },
    body: JSON.stringify({
      submissionId: `live-check-${randomUUID()}`,
      name: 'Live Check',
      email: `live-check-${randomUUID().slice(0, 12)}@acme-industries.example`,
      company: 'Acme Industries',
      consentEmail: true,
      consentMessaging: true,
      consent: { text: 'I agree to be contacted about my request.', version: 'live-check-1' },
      fields: { budget: 20000, company_size: '50-200' },
    }),
  });
  if (res.status !== 200) throw new Error(`capture returned ${res.status}`);
  const { leadId } = (await res.json()) as { leadId: string };
  leadIds.push(leadId);
  return { leadId, capturedAt: Date.now() };
}

interface RunSummary {
  type: string;
  state: string;
  correlationId: string;
}

/** Waits until the lead's intake and both sends completed (through the admin API). */
async function processed(leadId: string, capturedAt: number) {
  const runs = await until(
    'lead processed',
    async () => {
      const body = await admin(`/workflows?subjectType=lead&subjectId=${leadId}`);
      const list = body['runs'] as RunSummary[];
      const done = (type: string) => list.filter((r) => r.type === type && r.state === 'completed');
      return done('lead-intake').length === 1 && done('send-message').length === 2 && list;
    },
    90_000,
  );
  const lead = await admin(`/leads/${leadId}`);
  const timeline = lead['timeline'] as { events: { type: string }[] };
  const events = timeline.events.map((e) => e.type);
  return {
    ms: Date.now() - capturedAt,
    runs: runs.map((r) => `${r.type}:${r.state}`).sort(),
    oneCorrelation:
      new Set(runs.filter((r) => r.type !== 'crm-sync').map((r) => r.correlationId)).size === 1,
    events,
  };
}

async function main() {
  await deleteKeys(redis, 'bull');

  // 1. Clean startup.
  const worker = await launch('worker', 'dist/worker.js', 'worker started');
  const api = await launch('api', 'dist/server.js', 'webhooks enabled');
  const health = await fetch(`${BASE}/health`);
  const ready = await until('ready', async () => {
    const res = await fetch(`${BASE}/health/ready`);
    return res.status === 200 && res;
  });
  report('startup', {
    workerReadyMs: worker.ms,
    apiReadyMs: api.ms,
    health: health.status,
    ready: ready.status,
    readiness: await ready.json(),
    warningsOrErrors: [...problems(worker), ...problems(api)],
  });

  // 2. A capture, end to end.
  const first = await capture();
  report('capture', { ...(await processed(first.leadId, first.capturedAt)) });

  // 3. Worker stopped, lead captured while it is down, worker restarted.
  const stoppedCode = await stop(worker);
  const second = await capture();
  await sleep(2_000);
  const whileDown = (
    (await admin(`/workflows?subjectType=lead&subjectId=${second.leadId}`))['runs'] as RunSummary[]
  ).map((r) => `${r.type}:${r.state}`);
  const restarted = await launch('worker (restarted)', 'dist/worker.js', 'worker started');
  report('worker restart', {
    stopExitCode: stoppedCode,
    runsWhileWorkerDown: whileDown,
    restartReadyMs: restarted.ms,
    afterRestart: await processed(second.leadId, second.capturedAt),
    warningsOrErrors: problems(restarted),
  });

  // 4. PostgreSQL restarted under both processes.
  if (values['restart-postgres']) {
    const marks = processes.map((p) => p.lines.length);
    const t0 = Date.now();
    execFileSync('docker', ['compose', 'restart', 'postgres'], { stdio: 'ignore' });
    await until('ready after the database restart', async () => {
      const res = await fetch(`${BASE}/health/ready`);
      return res.status === 200;
    });
    const readyAfterMs = Date.now() - t0;
    const third = await capture();
    report('postgres restart', {
      readyAgainMs: readyAfterMs,
      processesAlive: [api, restarted].every((p) => p.child.exitCode === null),
      afterRestart: await processed(third.leadId, third.capturedAt),
      // Logged during the outage (expected: connection errors while the database was down).
      warningsOrErrors: [...new Set(processes.flatMap((p, i) => problems(p, marks[i])))],
    });
  }

  // 5. Recovery state, consistency, clean shutdown.
  const recovery = await admin('/workflows/recovery');
  const violations = await checkConsistency(db, { runTypes: [...LEADFLOW_WORKFLOWS] });
  const exitCodes = { api: await stop(api), worker: await stop(restarted) };
  report('shutdown', { recovery, consistencyViolations: violations.length, exitCodes });
}

try {
  await main();
} finally {
  for (const p of processes) if (p.child.exitCode === null) p.child.kill('SIGKILL');
  // Synthetic leads only; their runs are deleted with them, as erasure does.
  await db.workflowRun.deleteMany({ where: { subjectType: 'lead', subjectId: { in: leadIds } } });
  await db.lead.deleteMany({ where: { id: { in: leadIds } } });
  await deleteKeys(redis, 'bull');
  await deleteKeys(redis, 'leadflow:alerts');
  rmSync(recordDir, { recursive: true, force: true });
  redis.disconnect();
  await db.$disconnect();
}
