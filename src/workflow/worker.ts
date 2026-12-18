import { hostname } from 'node:os';
import type { Logger } from 'pino';
import type { Db } from '../db.js';
import type { ExecuteOutcome, WorkflowEngine } from './engine.js';
import type { OutboxDispatcher } from './outbox.js';

// A workflow worker process (docs/architecture/workflow-engine.md §7): registers itself,
// claims due steps from PostgreSQL (the authoritative path), optionally dispatches the outbox
// and runs steps named by wake-ups (BullMQ), reaps expired leases, and shuts down gracefully. Every loop is safe to run
// in any number of processes at once: claims use SKIP LOCKED and every write is fenced.

export interface WakeupConsumer {
  /** Calls `onWakeup` for each wake-up received; resolves once consuming has started. */
  start(onWakeup: (stepId: string) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
}

export interface WorkflowWorkerOptions {
  db: Db;
  engine: WorkflowEngine;
  log: Logger;
  /** Steps executed at the same time by this process. Default 5. */
  concurrency?: number;
  /** Poll delay after a non-full claim, doubling while idle up to `max`. Default 1 s → 5 s. */
  poll?: { minMs: number; maxMs: number };
  /** How often expired leases are reaped. Default 5 s. */
  reaperIntervalMs?: number;
  /** How often the registry row's heartbeat is written. Default 10 s. */
  registryHeartbeatMs?: number;
  /** On stop, how long in-flight steps may finish before they are released. Default 25 s. */
  shutdownTimeoutMs?: number;
  /** Optional low-latency path; the poller runs regardless. */
  wakeups?: WakeupConsumer;
  /** Delivers the outbox to the wake-up transport while the worker runs. */
  dispatcher?: OutboxDispatcher;
}

/** Workers that stopped heartbeating without a clean stop (crashed, hung, partitioned). */
export async function findStaleWorkers(db: Db, olderThanMs: number) {
  return db.$queryRaw<{ id: string; host: string; pid: number; heartbeatAt: Date }[]>`
    SELECT id, host, pid, "heartbeatAt" FROM "WorkflowWorker"
    WHERE "stoppedAt" IS NULL
      AND "heartbeatAt" < clock_timestamp() - make_interval(secs => ${olderThanMs / 1000})
    ORDER BY "heartbeatAt"`;
}

const REGISTRY_RETENTION_DAYS = 7;

export function createWorkflowWorker({
  db,
  engine,
  log: parentLog,
  concurrency = 5,
  poll = { minMs: 1_000, maxMs: 5_000 },
  reaperIntervalMs = 5_000,
  registryHeartbeatMs = 10_000,
  shutdownTimeoutMs = 25_000,
  wakeups,
  dispatcher,
}: WorkflowWorkerOptions) {
  const log = parentLog.child({ workerId: engine.workerId });
  const inFlight = new Set<Promise<ExecuteOutcome>>();
  const shutdown = new AbortController();
  const timers: NodeJS.Timeout[] = [];
  let running = false;
  let pollLoop: Promise<void> | null = null;
  let pollDelay = poll.minMs;
  let wakePoller: (() => void) | null = null;
  const slotWaiters: (() => void)[] = [];

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        wakePoller = null;
        resolve();
      }
      wakePoller = done;
    });

  function track(execution: Promise<ExecuteOutcome>) {
    const tracked = execution
      .catch((err: unknown): ExecuteOutcome => {
        log.error({ err }, 'workflow step execution crashed');
        return { status: 'lease_lost' };
      })
      .finally(() => {
        inFlight.delete(tracked);
        slotWaiters.shift()?.();
      });
    inFlight.add(tracked);
    return tracked;
  }

  async function pollOnce(): Promise<number> {
    const free = concurrency - inFlight.size;
    if (free <= 0) return 0;
    const leases = await engine.claimDue(free);
    for (const lease of leases) track(engine.runLease(lease, shutdown.signal));
    return leases.length;
  }

  async function runPoller() {
    while (running) {
      try {
        const free = concurrency - inFlight.size;
        const claimed = await pollOnce();
        // Full batch: there may be more, poll again as soon as a slot frees up.
        // Some work: poll again soon. None: back off, up to the max.
        pollDelay =
          free > 0 && claimed === free
            ? 0
            : claimed > 0
              ? poll.minMs
              : Math.min(poll.maxMs, Math.max(poll.minMs, pollDelay * 2));
      } catch (err) {
        log.error({ err }, 'workflow poll failed');
        pollDelay = poll.maxMs;
      }
      if (!running) break;
      if (pollDelay === 0 && inFlight.size >= concurrency) {
        await new Promise<void>((resolve) => slotWaiters.push(resolve));
      } else if (pollDelay > 0) {
        await sleep(pollDelay);
      }
    }
  }

  async function reap() {
    try {
      const result = await engine.reapExpiredLeases();
      if (result.reassigned + result.failed + result.cancelled > 0) {
        log.warn(result, 'expired workflow leases recovered');
      }
    } catch (err) {
      log.error({ err }, 'workflow lease reaper failed');
    }
  }

  async function heartbeat() {
    try {
      await db.$executeRaw`
        UPDATE "WorkflowWorker" SET "heartbeatAt" = clock_timestamp()
        WHERE id = ${engine.workerId}`;
    } catch (err) {
      log.warn({ err }, 'workflow worker heartbeat failed');
    }
  }

  /** A wake-up names one step: run it if there's a free slot (wait for one otherwise). */
  async function onWakeup(stepId: string) {
    if (!running) return;
    while (inFlight.size >= concurrency) {
      await new Promise<void>((resolve) => slotWaiters.push(resolve));
      if (!running) return;
    }
    await track(engine.executeStep(stepId, shutdown.signal));
  }

  async function start() {
    if (running) throw new Error('workflow worker already started');
    running = true;
    await db.$executeRaw`
      DELETE FROM "WorkflowWorker"
      WHERE "heartbeatAt" < clock_timestamp() - make_interval(days => ${REGISTRY_RETENTION_DAYS})`;
    await db.workflowWorker.create({
      data: {
        id: engine.workerId,
        host: hostname(),
        pid: process.pid,
        workflows: engine.workflowTypes,
      },
    });
    timers.push(
      setInterval(() => void heartbeat(), registryHeartbeatMs),
      setInterval(() => void reap(), reaperIntervalMs),
    );
    void reap();
    pollLoop = runPoller();
    await wakeups?.start(onWakeup);
    dispatcher?.start();
    log.info(
      {
        concurrency,
        workflows: engine.workflowTypes,
        wakeups: Boolean(wakeups),
        outbox: Boolean(dispatcher),
      },
      'workflow worker started',
    );
  }

  /**
   * Stops claiming, lets in-flight steps finish for up to `shutdownTimeoutMs`, then aborts the
   * rest, which release their steps (no budget charged) for another worker.
   */
  async function stop() {
    if (!running) return;
    running = false;
    for (const timer of timers) clearInterval(timer);
    wakePoller?.();
    for (const waiter of slotWaiters.splice(0)) waiter();
    await wakeups?.stop();
    await pollLoop;
    // Keep dispatching while in-flight steps finish: their commits announce next steps.
    const drained = await Promise.race([
      Promise.all(inFlight).then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), shutdownTimeoutMs)),
    ]);
    if (!drained) {
      log.warn({ inFlight: inFlight.size }, 'shutdown timeout; releasing in-flight steps');
      shutdown.abort();
      await Promise.all(inFlight);
    }
    await dispatcher?.stop();
    await db.workflowWorker
      .update({ where: { id: engine.workerId }, data: { stoppedAt: new Date() } })
      .catch((err: unknown) => log.warn({ err }, 'could not mark the worker stopped'));
    log.info({ drained }, 'workflow worker stopped');
  }

  return {
    workerId: engine.workerId,
    start,
    stop,
    /** Steps executing right now (tests, metrics). */
    inFlight: () => inFlight.size,
    /** One poll now, outside the loop (tests). */
    pollOnce,
    reap,
  };
}

export type WorkflowWorker = ReturnType<typeof createWorkflowWorker>;
