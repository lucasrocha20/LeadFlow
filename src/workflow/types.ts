import type { Logger } from 'pino';
import type { Prisma } from '../generated/prisma/client.js';
import type { ErrorClass, RetryPolicy } from './retry.js';

// Public contract of the workflow engine (docs/architecture/workflow-engine.md §3).

export type Tx = Prisma.TransactionClient;
export type JsonValue = Prisma.InputJsonValue;

/** A step to register: at start, or as a continuation returned by a step's commit. */
export interface StepSpec {
  /** Unique within the run and deterministic, e.g. "qualify", "send:email", "follow-up:2". */
  key: string;
  /** Handler name within the workflow definition. */
  handler: string;
  /** Ids and configuration names only, never personal data. */
  input?: JsonValue;
  /** Not claimable before this time (default: now). */
  availableAt?: Date;
}

export interface StepContext<Input = unknown> {
  runId: string;
  stepId: string;
  stepKey: string;
  workflow: string;
  input: Input;
  /** 1-based number of this attempt. */
  attempt: number;
  /** Stable across attempts of this step: pass it to providers that dedupe on a key. */
  idempotencyKey: string;
  /** Aborted when the attempt must stop (timeout, lost lease, shutdown). */
  signal: AbortSignal;
  log: Logger;
  /**
   * Shared by every run one event caused (ADR 0011): pass it to `start` for runs started from
   * this step.
   */
  correlationId: string;
  /**
   * Adds to this attempt's metadata (`StepAttempt.metadata`), written when the attempt ends in
   * this process: ids and names only, never personal data.
   */
  annotate(metadata: Record<string, JsonValue>): void;
}

export interface StepDecision {
  /** Stored on the step. */
  output?: JsonValue;
  /** Steps to register in the same transaction (ignored if the run is no longer running). */
  next?: StepSpec[];
  /** Stored on the run if this commit completes it. */
  result?: JsonValue;
}

export interface StepError {
  message: string;
  /** The attempt outcome that ended the step (`retryable_error`/`timed_out`: budget exhausted). */
  outcome: 'permanent_error' | 'retryable_error' | 'timed_out' | 'lease_expired';
}

export interface StepHandler<Input = unknown, Performed = unknown> {
  /**
   * What a terminal failure of this step does to the run: `fail_run` (default) fails it;
   * `continue` lets the other steps go on.
   */
  onFailure?: 'fail_run' | 'continue';
  /**
   * Retry policy, over the engine's default. `maxAttempts` is recorded on the step when it is
   * registered; delays are computed at each failure.
   */
  retry?: Partial<RetryPolicy>;
  /** Maps a thrown error; default: PermanentError → permanent, RateLimitedError → rate limited. */
  classify?(err: unknown): ErrorClass;
  /** Per-attempt limit for `perform`; the attempt is aborted and counts as a failure. */
  timeoutMs?: number;
  /**
   * After an attempt ended without committing once `perform` had started (lease expired, timed
   * out, commit failed), the external call's outcome is unknown. `retry` (default) repeats it
   * with the same `ctx.idempotencyKey`; `fail` fails the step instead (for calls that must not
   * be repeated and that no provider dedupes).
   */
  onUnknownOutcome?: 'retry' | 'fail';
  /**
   * Optional side effects outside the database (provider calls), with no transaction open.
   * Runs at least once per completed step: it must tolerate repetition (use
   * `ctx.idempotencyKey`).
   */
  perform?(ctx: StepContext<Input>): Promise<Performed>;
  /**
   * Business writes, inside the completion transaction. Committed at most once: if the lease
   * was lost meanwhile, everything written here rolls back.
   */
  commit(tx: Tx, ctx: StepContext<Input>, performed: Performed): Promise<StepDecision | void>;
  /** Terminal failure: runs inside the transaction that marks the step failed. */
  onFailed?(tx: Tx, ctx: StepContext<Input>, error: StepError): Promise<void>;
}

export interface WorkflowDefinition<Input = unknown> {
  type: string;
  version: number;
  /** The first steps of a run. */
  start(input: Input): StepSpec[];
  // Handlers are heterogeneous; each one is typed where it's written.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handlers: Record<string, StepHandler<any, any>>;
}

/** Identity-typed helper so a definition's input type is checked where it's written. */
export function defineWorkflow<Input>(definition: WorkflowDefinition<Input>) {
  return definition;
}

export interface StartOptions<Input> {
  /** Starting again with the same key returns the existing run (`created: false`). */
  idempotencyKey: string;
  input: Input;
  /** At most one running or paused run of this type per key; a conflict returns that run. */
  singletonKey?: string;
  subject?: { type: string; id: string };
  /** Defaults to the run's own id; runs started from a step pass `ctx.correlationId`. */
  correlationId?: string;
}

export interface StartResult {
  runId: string;
  created: boolean;
  /** Why no run was created: the same idempotency key, or an active run with the singleton key. */
  existing?: 'idempotency_key' | 'singleton_key';
}

/** A claimed step: `leaseVersion` is the fencing token for every write by this worker. */
export interface Lease {
  stepId: string;
  runId: string;
  leaseVersion: number;
  attempt: number;
  workerId: string;
}

/** A step that became claimable: a hint for a transport to wake a worker. */
export interface Wakeup {
  stepId: string;
  availableAt: Date;
  /** Dedupe id of the outbox message carrying it (`outbox-<id>`): one delivery per message. */
  messageId: string;
}

/**
 * Optional low-latency path (BullMQ in LeadFlow): carries step ids only. Never needed for
 * correctness: the poller claims due steps from PostgreSQL anyway.
 */
export interface WakeupTransport {
  publish(wakeups: readonly Wakeup[]): Promise<void>;
}

/** Thrown by a fault hook: the attempt stops as if the process died there (nothing is written). */
export class SimulatedCrash extends Error {
  override name = 'SimulatedCrash';
}

/**
 * Failure-injection points (tests, docs/architecture/reliability.md §6). A hook that throws
 * `SimulatedCrash` makes the attempt stop at that point without any cleanup, exactly as if the
 * process died: no release, no failure record, heartbeats stop, the lease expires.
 */
export interface FaultHooks {
  afterClaim?(lease: Lease): Promise<void>;
  afterPerform?(lease: Lease): Promise<void>;
  /** Inside the commit transaction, after every write and before COMMIT. */
  beforeCommit?(lease: Lease): Promise<void>;
  afterCommit?(lease: Lease): Promise<void>;
}
