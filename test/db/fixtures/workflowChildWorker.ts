// A workflow worker in its own process, for tests that kill it with SIGKILL (no shutdown hook,
// no release: the closest thing to a crashed machine). Configured by environment variables.
import pino from 'pino';
import { createDb } from '../../../src/db.js';
import { createWorkflowEngine } from '../../../src/workflow/engine.js';
import { createWorkflowWorker } from '../../../src/workflow/worker.js';
import { killableWorkflow } from './killableWorkflow.js';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const db = createDb(env('DATABASE_URL'));
const log = pino({ enabled: false });
const definition = killableWorkflow(env('WF_TYPE'), {
  callsFile: env('WF_CALLS_FILE'),
  performMs: Number(env('WF_PERFORM_MS')),
});
const engine = createWorkflowEngine({
  db,
  log,
  definitions: [definition as never],
  workerId: env('WF_WORKER_ID'),
  leaseMs: Number(env('WF_LEASE_MS')),
});
const worker = createWorkflowWorker({
  db,
  engine,
  log,
  concurrency: Number(process.env['WF_CONCURRENCY'] ?? 5),
  poll: { minMs: 20, maxMs: 50 },
});
await worker.start();
process.stdout.write('ready\n');
