import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type { WakeupTransport } from './types.js';
import type { WakeupConsumer } from './worker.js';

// BullMQ as a wake-up transport for the workflow engine (ADR 0004): the outbox dispatcher
// publishes one job per outbox message (`jobId = outbox-<id>`, so a republished message is
// deduped while BullMQ keeps the job), carrying a step id and nothing else. BullMQ owns no workflow state, attempts or schedule; a lost, duplicated or early
// wake-up is harmless because the consumer only *tries* to claim the step from PostgreSQL, and
// the poller finds every due step anyway.

export const WORKFLOW_STEPS_QUEUE = 'workflow.steps';

interface WakeupJob {
  stepId: string;
}

export function createBullmqWakeups(
  /** Producer connection (fail fast: `enableOfflineQueue: false`). */
  connection: Redis,
  {
    prefix,
    onError = () => {},
    /** Consumer connection; BullMQ requires `maxRetriesPerRequest: null`. */
    workerConnection,
    concurrency = 5,
  }: {
    prefix?: string;
    onError?: (err: Error) => void;
    workerConnection?: Redis;
    concurrency?: number;
  } = {},
): WakeupTransport & WakeupConsumer & { close(): Promise<void> } {
  const base = { connection, ...(prefix && { prefix }) };
  const queue = new Queue<WakeupJob>(WORKFLOW_STEPS_QUEUE, {
    ...base,
    defaultJobOptions: {
      // A failed wake-up is not retried: the poller covers it.
      attempts: 1,
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 3600 },
    },
  });
  queue.on('error', onError);
  let worker: Worker<WakeupJob> | null = null;

  return {
    async publish(wakeups) {
      if (wakeups.length === 0) return;
      // The dispatcher only sends due messages, but a delay keeps an early one harmless too.
      const now = Date.now();
      await queue.addBulk(
        wakeups.map((w) => ({
          name: WORKFLOW_STEPS_QUEUE,
          data: { stepId: w.stepId },
          opts: { jobId: w.messageId, delay: Math.max(0, w.availableAt.getTime() - now) },
        })),
      );
    },
    async start(onWakeup) {
      if (!workerConnection) throw new Error('a worker connection is needed to consume wake-ups');
      worker = new Worker<WakeupJob>(WORKFLOW_STEPS_QUEUE, (job) => onWakeup(job.data.stepId), {
        connection: workerConnection,
        concurrency,
        ...(prefix && { prefix }),
      });
      worker.on('error', onError);
      await worker.waitUntilReady();
    },
    async stop() {
      await worker?.close();
      worker = null;
    },
    async close() {
      await worker?.close();
      await queue.close();
    },
  };
}
