import type { Logger } from 'pino';
import type { Db } from '../db.js';
import {
  claimOutbox,
  markDispatchFailed,
  markDispatched,
  pruneOutbox,
  STEP_READY_TOPIC,
  type OutboxRow,
} from './repository.js';
import type { Wakeup, WakeupTransport } from './types.js';

// Outbox dispatcher (docs/architecture/reliability.md §3, ADR 0004). Delivers committed
// OutboxMessage rows to the transport, at least once: a row is marked dispatched in the same
// transaction that locked it, after the publish succeeded; a crash in between republishes it,
// and the consumer dedupes (BullMQ `jobId = outbox-<id>`, then claim-by-id is a no-op unless
// the step is claimable). Any number of dispatchers can run: SKIP LOCKED gives disjoint batches,
// and a dispatcher that dies releases its row locks with its connection.

export interface DispatchResult {
  dispatched: number;
  failed: number;
}

export interface OutboxDispatcherOptions {
  db: Db;
  log: Logger;
  transport: WakeupTransport;
  /** Messages per transaction. Default 100. */
  batchSize?: number;
  /** Poll interval of the dispatch loop. Default 1 s. `nudge()` dispatches at once. */
  intervalMs?: number;
  /** Delete messages dispatched more than this long ago (hourly). Default 7 days. */
  retentionMs?: number;
  /** Only dispatch wake-ups of runs of these workflow types (e.g. `engine.workflowTypes`). */
  runTypes?: readonly string[];
}

const toWakeup = (row: OutboxRow): Wakeup => {
  const payload = row.payload as { stepId: string; availableAt: string };
  return {
    stepId: payload.stepId,
    availableAt: new Date(payload.availableAt),
    messageId: `outbox-${row.id}`,
  };
};

export function createOutboxDispatcher({
  db,
  log,
  transport,
  batchSize = 100,
  intervalMs = 1_000,
  retentionMs = 7 * 24 * 3_600_000,
  runTypes,
}: OutboxDispatcherOptions) {
  let running = false;
  let loop: Promise<void> | null = null;
  let wake: (() => void) | null = null;
  let nudged = false;
  let pruneTimer: NodeJS.Timeout | null = null;

  /** One batch: lock due messages, publish, mark them dispatched (or failed with backoff). */
  async function dispatchOnce(): Promise<DispatchResult> {
    return db.$transaction(async (tx) => {
      const rows = await claimOutbox(tx, batchSize, runTypes);
      if (rows.length === 0) return { dispatched: 0, failed: 0 };
      const unknown = rows.filter((r) => r.topic !== STEP_READY_TOPIC);
      if (unknown.length > 0) {
        await markDispatchFailed(
          tx,
          unknown.map((r) => r.id),
          'no dispatcher for this topic',
        );
      }
      const ready = rows.filter((r) => r.topic === STEP_READY_TOPIC);
      if (ready.length === 0) return { dispatched: 0, failed: unknown.length };
      try {
        await transport.publish(ready.map(toWakeup));
      } catch (err) {
        log.warn({ err, messages: ready.length }, 'outbox dispatch failed; will retry');
        await markDispatchFailed(
          tx,
          ready.map((r) => r.id),
          err instanceof Error ? err.message : String(err),
        );
        return { dispatched: 0, failed: rows.length };
      }
      await markDispatched(
        tx,
        ready.map((r) => r.id),
      );
      return { dispatched: ready.length, failed: unknown.length };
    });
  }

  /** Dispatches until no due message is left (or a batch fails). */
  async function drain(): Promise<DispatchResult> {
    const total = { dispatched: 0, failed: 0 };
    for (;;) {
      const r = await dispatchOnce();
      total.dispatched += r.dispatched;
      total.failed += r.failed;
      if (r.dispatched < batchSize || r.failed > 0) return total;
    }
  }

  async function run() {
    while (running) {
      nudged = false;
      try {
        await drain();
      } catch (err) {
        log.error({ err }, 'outbox dispatcher failed');
      }
      if (!running) break;
      if (!nudged) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, intervalMs);
          function done() {
            clearTimeout(timer);
            wake = null;
            resolve();
          }
          wake = done;
        });
      }
    }
  }

  async function prune() {
    try {
      const deleted = await db.$transaction((tx) => pruneOutbox(tx, retentionMs));
      if (deleted > 0) log.info({ deleted }, 'dispatched outbox messages pruned');
      return deleted;
    } catch (err) {
      log.warn({ err }, 'outbox prune failed');
      return 0;
    }
  }

  return {
    dispatchOnce,
    drain,
    prune,
    /** New messages were committed: dispatch now instead of at the next interval. */
    nudge() {
      nudged = true;
      wake?.();
    },
    start() {
      if (running) return;
      running = true;
      loop = run();
      pruneTimer = setInterval(() => void prune(), 3_600_000);
    },
    async stop() {
      running = false;
      if (pruneTimer) clearInterval(pruneTimer);
      wake?.();
      await loop;
    },
  };
}

export type OutboxDispatcher = ReturnType<typeof createOutboxDispatcher>;
