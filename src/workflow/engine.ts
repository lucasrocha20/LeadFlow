import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { Db } from '../db.js';
import type { WorkflowRunState } from '../generated/prisma/client.js';
import {
  annotateAttempt,
  cancelPendingSteps,
  claimDueSteps,
  completeStep,
  deferExpiredLease,
  expireLease,
  failStep,
  findExpiredLeases,
  insertRun,
  insertStepReadyMessages,
  insertSteps,
  leaseStep,
  lockRun,
  refreshPendingSteps,
  renewLease,
  reopenFailedSteps,
  rescheduleStep,
  settleRun,
  transitionRun,
  type ExpiredLease,
  type StepReady,
} from './repository.js';
import {
  DEFAULT_RETRY_POLICY,
  defaultClassify,
  hasAttemptsLeft,
  resolvePolicy,
  retryDelayMs,
  type RetryPolicy,
} from './retry.js';
import { POISON_MARKER } from './recovery.js';
import { InvalidTransitionError, assertRunTransition } from './transitions.js';
import {
  SimulatedCrash,
  type FaultHooks,
  type JsonValue,
  type Lease,
  type StartOptions,
  type StartResult,
  type StepContext,
  type StepError,
  type StepHandler,
  type StepSpec,
  type Tx,
  type WorkflowDefinition,
} from './types.js';

/** The fenced write found a newer lease: another worker owns the step now. */
export class LeaseLostError extends Error {
  override name = 'LeaseLostError';
  constructor(readonly lease: Lease) {
    super(`lease ${lease.leaseVersion} on step ${lease.stepId} was lost`);
  }
}

/** `perform` exceeded the handler's `timeoutMs`. */
export class StepTimeoutError extends Error {
  override name = 'StepTimeoutError';
  constructor(readonly timeoutMs: number) {
    super(`step timed out after ${timeoutMs} ms`);
  }
}

/** The worker is shutting down; the attempt gives its step back. */
export class ShutdownError extends Error {
  override name = 'ShutdownError';
  constructor() {
    super('worker shutting down');
  }
}

export type ExecuteOutcome =
  | { status: 'completed'; runState: WorkflowRunState }
  | { status: 'failed'; runState: WorkflowRunState; error: string }
  /** Back to pending for another attempt after `delayMs` (backoff, or the rate limit's wait). */
  | {
      status: 'rescheduled';
      reason: 'retryable_error' | 'timed_out' | 'rate_limited';
      delayMs: number;
    }
  /** Given back on shutdown, without charging the budget. */
  | { status: 'released' }
  /** Not pending, not due, run not running, or claimed by someone else. */
  | { status: 'not_claimable' }
  /** Another worker (or the reaper) took the step over; nothing this attempt did was committed. */
  | { status: 'lease_lost' }
  /** A fault hook simulated a process crash: the attempt stopped without writing anything. */
  | { status: 'crashed' };

export interface RunChange {
  changed: boolean;
  state: WorkflowRunState;
}

export interface ReapResult {
  /** Back to pending for another worker. */
  reassigned: number;
  /** Budget exhausted. */
  failed: number;
  /** Their run was cancelled. */
  cancelled: number;
  /** Couldn't be ended (a poison step, ADR 0011): left alone for `poisonDeferMs`. */
  deferred: number;
}

export interface WorkflowEngineOptions {
  db: Db;
  log: Logger;
  definitions: readonly WorkflowDefinition<never>[];
  /** Identifies this process in leases, attempt history and the worker registry. */
  workerId?: string;
  /** Lease length per claim or renewal. Default 30 s. */
  leaseMs?: number;
  /** How often a running attempt renews its lease. Default leaseMs / 3. */
  heartbeatMs?: number;
  /** `perform` time limit when the handler sets none. Default 5 min. */
  defaultTimeoutMs?: number;
  /** Retry policy for handlers that set none (over DEFAULT_RETRY_POLICY). */
  retry?: Partial<RetryPolicy>;
  /** Random source for backoff jitter, in [0, 1). Default Math.random. */
  random?: () => number;
  /**
   * Write an outbox wake-up in every transaction that makes a step claimable. Default true;
   * turn off only where nothing dispatches the outbox (the poller runs every step anyway).
   */
  outbox?: boolean;
  /** Called after this engine committed outbox messages (e.g. `dispatcher.nudge`). */
  notify?: () => void;
  /** Failure-injection points (tests). */
  faults?: FaultHooks;
  /**
   * How long the reaper leaves a poison step alone (its expired lease couldn't be ended,
   * e.g. a failure hook throws) before trying again (ADR 0011). Default 5 minutes.
   */
  poisonDeferMs?: number;
}

const BOOKKEEPING_ATTEMPTS = 4;
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The workflow engine (docs/architecture/workflow-engine.md): starts runs; claims steps under
 * leases (renewed by heartbeats, fenced by `leaseVersion`); executes `perform`, then `commit`
 * with the completion in one transaction; recovers expired leases; moves runs through their
 * state machine. Failures are classified (permanent, retryable, rate limited) and retried with
 * exponential backoff within the step's budget (docs/architecture/reliability.md §1).
 */
export function createWorkflowEngine({
  db,
  log,
  definitions,
  workerId = `worker-${randomUUID()}`,
  leaseMs = 30_000,
  heartbeatMs = Math.floor(leaseMs / 3),
  defaultTimeoutMs = 5 * 60_000,
  retry: engineRetry,
  random = Math.random,
  outbox = true,
  notify,
  faults,
  poisonDeferMs = 5 * 60_000,
}: WorkflowEngineOptions) {
  if (heartbeatMs >= leaseMs) throw new Error('heartbeatMs must be shorter than leaseMs');
  // Per-attempt annotations (ctx.annotate), written when the attempt ends.
  const annotationStore = new WeakMap<StepContext, Record<string, JsonValue>>();
  const byType = new Map<string, WorkflowDefinition<unknown>>();
  for (const definition of definitions as readonly WorkflowDefinition<unknown>[]) {
    if (byType.has(definition.type)) {
      throw new Error(`workflow "${definition.type}" is defined twice`);
    }
    byType.set(definition.type, definition);
  }
  // Every handler's policy, validated now rather than at its first failure.
  const basePolicy = resolvePolicy(DEFAULT_RETRY_POLICY, engineRetry);
  const policies = new Map<string, RetryPolicy>();
  for (const d of byType.values()) {
    for (const [name, handler] of Object.entries(d.handlers)) {
      policies.set(`${d.type}/${name}`, resolvePolicy(basePolicy, handler.retry));
    }
  }
  const policyOf = (workflow: string, handler: string) =>
    policies.get(`${workflow}/${handler}`) ?? basePolicy;
  /** `workflow/handler` pairs this engine can execute: claims are limited to them. */
  const handlerKeys = [...byType.values()].flatMap((d) =>
    Object.keys(d.handlers).map((h) => `${d.type}/${h}`),
  );

  function definitionOf(type: string): WorkflowDefinition<unknown> {
    const definition = byType.get(type);
    if (!definition) throw new Error(`unknown workflow "${type}"`);
    return definition;
  }

  function checkSteps(definition: WorkflowDefinition<unknown>, steps: readonly StepSpec[]) {
    const keys = new Set<string>();
    for (const step of steps) {
      if (!definition.handlers[step.handler]) {
        throw new Error(`workflow "${definition.type}" has no handler "${step.handler}"`);
      }
      if (keys.has(step.key)) throw new Error(`step key "${step.key}" is used twice`);
      keys.add(step.key);
    }
  }

  const maxAttemptsFor = (definition: WorkflowDefinition<unknown>) => (handler: string) =>
    policyOf(definition.type, handler).maxAttempts;

  /**
   * Engine bookkeeping after an attempt (record a failure, reschedule, release). Every such write
   * is fenced by the lease version, so repeating it is safe: if an earlier try did commit (its
   * acknowledgement lost with the connection), the repeat matches nothing and reports
   * LeaseLostError. Retried a few times so that dead pooled connections after a database
   * restart don't leave the step leased until its lease expires.
   */
  async function bookkeeping<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await db.$transaction(fn);
      } catch (err) {
        if (err instanceof LeaseLostError || attempt >= BOOKKEEPING_ATTEMPTS) throw err;
        log.warn({ err, attempt }, 'workflow bookkeeping failed; retrying');
        await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
      }
    }
  }

  /** Runs `fn` in `tx` if given (the caller's transaction), otherwise in a new transaction. */
  function inTx<T>(tx: Tx | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return tx ? fn(tx) : db.$transaction(fn);
  }

  /**
   * Outbox wake-ups for steps that became claimable, in the transaction that made them so
   * (docs/architecture/reliability.md §3). A lost or late wake-up only costs latency: the poller
   * finds every due step.
   */
  async function announce(tx: Tx, runId: string, steps: readonly StepReady[]): Promise<number> {
    return outbox ? insertStepReadyMessages(tx, runId, steps) : 0;
  }

  function notifyIf(written: number) {
    if (written > 0) notify?.();
  }

  /**
   * Starts a run with its first steps. Pass the caller's transaction to make it atomic with the
   * business write that causes it (its outbox wake-ups commit or roll back with it).
   * Idempotent per (type, idempotencyKey).
   */
  async function start<Input>(
    type: string,
    options: StartOptions<Input>,
    tx?: Tx,
  ): Promise<StartResult> {
    const definition = definitionOf(type);
    const steps = definition.start(options.input);
    checkSteps(definition, steps);
    const id = randomUUID();
    const { result, announced } = await inTx(tx, async (t) => {
      const { run, created, existing } = await insertRun(t, {
        id,
        type,
        version: definition.version,
        idempotencyKey: options.idempotencyKey,
        singletonKey: options.singletonKey,
        subjectType: options.subject?.type,
        subjectId: options.subject?.id,
        correlationId: options.correlationId ?? id,
        input: options.input as never,
      });
      const ready = created ? await insertSteps(t, run.id, steps, maxAttemptsFor(definition)) : [];
      const announced = await announce(t, run.id, ready);
      log.info(
        {
          event: created ? 'workflow.started' : 'workflow.exists',
          workflow: type,
          runId: run.id,
          created,
          existing,
          correlationId: run.correlationId,
          ...(run.subjectType && { subject: `${run.subjectType}/${run.subjectId}` }),
        },
        created ? 'workflow started' : 'workflow already exists',
      );
      return { result: { runId: run.id, created, ...(existing && { existing }) }, announced };
    });
    if (!tx) notifyIf(announced);
    return result;
  }

  /** The run with its steps (in creation order) and every attempt (in order). */
  function getRun(runId: string) {
    return db.workflowRun.findUnique({
      where: { id: runId },
      include: {
        steps: {
          orderBy: [{ createdAt: 'asc' }, { key: 'asc' }],
          include: { attemptHistory: { orderBy: { number: 'asc' } } },
        },
      },
    });
  }

  function findRun(type: string, idempotencyKey: string) {
    return db.workflowRun.findUnique({ where: { type_idempotencyKey: { type, idempotencyKey } } });
  }

  /** Claims one step by id (e.g. on a wake-up), if this engine has its handler. */
  function claim(stepId: string): Promise<Lease | null> {
    return db.$transaction((tx) => leaseStep(tx, stepId, workerId, leaseMs, handlerKeys));
  }

  /** Claims up to `limit` due steps this engine has handlers for. */
  function claimDue(limit: number): Promise<Lease[]> {
    return db.$transaction((tx) => claimDueSteps(tx, workerId, leaseMs, limit, handlerKeys));
  }

  /**
   * A terminal step failure, in one transaction: the handler's `onFailed` hook (business rows
   * first, per the lock order), the run lock, the fenced `mark` of the step, then the run:
   * failed (`fail_run`) or settled (`continue`). Throws LeaseLostError if `mark` matched nothing.
   */
  async function recordFailure(
    lease: Lease,
    handler: StepHandler | undefined,
    ctx: StepContext | undefined,
    error: StepError,
    mark: (tx: Tx) => Promise<boolean>,
  ): Promise<ExecuteOutcome> {
    const outcome = await bookkeeping(async (tx) => {
      if (handler?.onFailed && ctx) await handler.onFailed(tx, ctx, error);
      const run = await lockRun(tx, lease.runId);
      // Annotations first: a finished attempt is immutable (trigger).
      if (ctx) await annotateAttempt(tx, lease, annotationsOf(ctx));
      if (!run || !(await mark(tx))) throw new LeaseLostError(lease);
      let runState = run.state;
      if ((handler?.onFailure ?? 'fail_run') === 'fail_run') {
        // A running or paused run fails; a finished one keeps its state. Pending steps stay
        // pending (not claimable while the run isn't running) so a retry resumes them.
        if (run.state === 'running' || run.state === 'paused') {
          await transitionRun(tx, run, 'failed', { error: error.message });
          runState = 'failed';
        }
      } else {
        runState = await settleRun(tx, run);
      }
      return { status: 'failed' as const, runState, error: error.message, from: run.state };
    });
    const { from, ...result } = outcome;
    if (from !== result.runState) logRunChange(ctx?.log ?? log, lease.runId, from, result.runState);
    return result;
  }

  function logRunChange(target: Logger, runId: string, from: string, to: string) {
    target.info({ event: 'run.state_changed', runId, from, to }, `workflow run ${to}`);
  }

  function stepContext(
    step: {
      runId: string;
      stepId: string;
      key: string;
      handler: string;
      workflow: string;
      input: unknown;
      runIdempotencyKey: string;
      correlationId?: string | null;
    },
    lease: Lease,
    signal: AbortSignal,
  ): StepContext {
    const correlationId = step.correlationId ?? step.runId;
    const annotations: Record<string, JsonValue> = {};
    const ctx: StepContext = {
      runId: step.runId,
      stepId: step.stepId,
      stepKey: step.key,
      workflow: step.workflow,
      input: step.input,
      attempt: lease.attempt,
      idempotencyKey: `${step.workflow}/${step.runIdempotencyKey}/${step.key}`,
      signal,
      correlationId,
      annotate: (metadata) => void Object.assign(annotations, metadata),
      log: log.child({
        workflow: step.workflow,
        runId: step.runId,
        stepId: step.stepId,
        stepKey: step.key,
        handler: step.handler,
        attempt: lease.attempt,
        leaseVersion: lease.leaseVersion,
        workerId,
        correlationId,
      }),
    };
    annotationStore.set(ctx, annotations);
    return ctx;
  }

  function annotationsOf(ctx: StepContext): Record<string, JsonValue> {
    return annotationStore.get(ctx) ?? {};
  }

  /**
   * Executes one attempt of a claimed step: checks the lease is still ours, runs `perform`
   * (heartbeating, with a timeout), then `commit` + completion + continuations + run settlement
   * in one transaction fenced by the lease version. `shutdown` releases the step instead.
   */
  async function runLease(lease: Lease, shutdown?: AbortSignal): Promise<ExecuteOutcome> {
    const step = await db.workflowStep.findUnique({
      where: { id: lease.stepId },
      include: { run: true },
    });
    if (!step) return { status: 'lease_lost' };
    const definition = byType.get(step.run.type);
    const handler = definition?.handlers[step.handler];
    const abort = new AbortController();
    const ctx = stepContext(
      {
        runId: step.runId,
        stepId: step.id,
        key: step.key,
        handler: step.handler,
        workflow: step.run.type,
        input: step.input,
        runIdempotencyKey: step.run.idempotencyKey,
        correlationId: step.run.correlationId,
      },
      lease,
      abort.signal,
    );
    const stepLog = ctx.log;
    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);
    const failPermanently = (message: string) =>
      recordFailure(lease, handler, ctx, { message, outcome: 'permanent_error' }, (tx) =>
        failStep(tx, lease, 'permanent_error', message),
      );

    if (!definition || !handler) {
      const message = `no handler "${step.handler}" for workflow "${step.run.type}"`;
      stepLog.error({ event: 'step.no_handler' }, message);
      return withLeaseLost(() => failPermanently(message));
    }

    // Still ours? A worker that stalled after claiming must not start the work at all.
    if (!(await db.$transaction((tx) => renewLease(tx, lease, leaseMs)))) {
      stepLog.warn({ event: 'step.lease_lost' }, 'lease lost before the attempt started');
      return { status: 'lease_lost' };
    }

    // Heartbeat: renew while the attempt runs. A renewal that finds the lease gone, or a
    // database we can't reach until the lease would have expired, aborts the attempt.
    let lastRenewal = Date.now();
    const heartbeat = setInterval(() => {
      db.$transaction((tx) => renewLease(tx, lease, leaseMs)).then(
        (held) => {
          if (held) lastRenewal = Date.now();
          else abort.abort(new LeaseLostError(lease));
        },
        (err: unknown) => {
          stepLog.warn({ event: 'lease.renewal_failed', err }, 'lease renewal failed');
          if (Date.now() - lastRenewal >= leaseMs - heartbeatMs) {
            abort.abort(new LeaseLostError(lease));
          }
        },
      );
    }, heartbeatMs);
    const timeoutMs = handler.timeoutMs ?? defaultTimeoutMs;
    const timer = setTimeout(() => abort.abort(new StepTimeoutError(timeoutMs)), timeoutMs);
    const onShutdown = () => abort.abort(new ShutdownError());
    if (shutdown?.aborted) onShutdown();
    shutdown?.addEventListener('abort', onShutdown);
    const aborted = new Promise<never>((_, reject) => {
      if (abort.signal.aborted) reject(abort.signal.reason);
      abort.signal.addEventListener('abort', () => reject(abort.signal.reason));
    });
    aborted.catch(() => {}); // observed below; avoid an unhandled rejection when unused

    const policy = policyOf(definition.type, step.handler);
    const retryState = { failures: step.failures, maxAttempts: step.maxAttempts };
    let performStarted = false;
    let performDone = false;
    try {
      await faults?.afterClaim?.(lease);
      performStarted = Boolean(handler.perform);
      // `perform` may ignore the signal; the attempt doesn't wait for it once aborted.
      const performed = handler.perform
        ? await Promise.race([handler.perform(ctx), aborted])
        : undefined;
      if (abort.signal.aborted) throw abort.signal.reason;
      performDone = true;
      await faults?.afterPerform?.(lease);
      const { runState, announced, from } = await db.$transaction(async (tx) => {
        const decision = (await handler.commit(tx, ctx, performed)) ?? {};
        const run = await lockRun(tx, lease.runId);
        if (!run) throw new LeaseLostError(lease);
        await annotateAttempt(tx, lease, annotationsOf(ctx));
        if (!(await completeStep(tx, lease, decision.output))) throw new LeaseLostError(lease);
        const next = decision.next ?? [];
        let state: WorkflowRunState = run.state;
        let written = 0;
        if (run.state === 'cancelled') {
          // Cancelled while this step ran: its own commit stands (it may record an external
          // call), its continuations don't.
          if (next.length > 0) {
            stepLog.warn(
              { event: 'step.continuations_dropped', dropped: next.map((s) => s.key) },
              'run cancelled; next steps dropped',
            );
          }
        } else {
          // Running, or paused/failed meanwhile: continuations are kept (a paused or failed
          // run's pending steps wait for resume or retry, which announce them).
          checkSteps(definition, next);
          const ready = await insertSteps(tx, run.id, next, maxAttemptsFor(definition));
          state = await settleRun(tx, run, decision.result);
          if (state === 'running') written = await announce(tx, run.id, ready);
        }
        await faults?.beforeCommit?.(lease);
        return { runState: state, announced: written, from: run.state };
      });
      notifyIf(announced);
      stepLog.info({ event: 'step.completed', runState, durationMs: elapsed() }, 'step completed');
      if (from !== runState) logRunChange(stepLog, lease.runId, from, runState);
      await faults?.afterCommit?.(lease);
      return { status: 'completed', runState };
    } catch (err) {
      abort.abort(err);
      if (err instanceof SimulatedCrash) {
        // As if the process died here: no release, no failure record; the lease expires.
        stepLog.warn({ event: 'step.crashed', point: err.message }, 'simulated crash');
        return { status: 'crashed' };
      }
      if (err instanceof LeaseLostError) {
        stepLog.warn(
          { event: 'step.lease_lost', durationMs: elapsed() },
          'lease lost; nothing committed',
        );
        return { status: 'lease_lost' };
      }
      if (err instanceof ShutdownError) {
        const released = await bookkeeping(async (tx) => {
          await annotateAttempt(tx, lease, annotationsOf(ctx));
          const row = await rescheduleStep(tx, lease, {
            delayMs: 0,
            outcome: 'released',
            chargeBudget: false,
          });
          if (!row) return null;
          return announce(tx, lease.runId, [{ stepId: lease.stepId, ...row }]);
        });
        if (released === null) return { status: 'lease_lost' };
        notifyIf(released);
        stepLog.info(
          { event: 'step.released', durationMs: elapsed() },
          'step released on shutdown',
        );
        return { status: 'released' };
      }
      if (err instanceof StepTimeoutError) {
        stepLog.warn(
          { event: 'step.timed_out', timeoutMs: err.timeoutMs, durationMs: elapsed() },
          'step timed out',
        );
        return withLeaseLost(() =>
          retryOrFail(lease, handler, ctx, policy, retryState, {
            outcome: 'timed_out',
            message: err.message,
            outcomeUnknown: performStarted,
          }),
        );
      }
      const message = errorMessage(err);
      const verdict = (handler.classify ?? defaultClassify)(err);
      // Thrown by `commit` (or a fault hook) after `perform` returned: the external call
      // happened, its record didn't commit.
      const outcomeUnknown = performStarted && performDone;
      if (verdict === 'permanent') {
        stepLog.error(
          { event: 'step.attempt_failed', err, verdict: 'permanent', durationMs: elapsed() },
          'step failed permanently',
        );
        return withLeaseLost(() => failPermanently(message));
      }
      stepLog.warn(
        {
          event: 'step.attempt_failed',
          err,
          verdict: typeof verdict === 'object' ? 'rate_limited' : verdict,
          outcomeUnknown,
          durationMs: elapsed(),
        },
        'step attempt failed',
      );
      return withLeaseLost(() =>
        retryOrFail(lease, handler, ctx, policy, retryState, {
          outcome: 'retryable_error',
          message,
          outcomeUnknown,
          ...(typeof verdict === 'object' && { retryAfterMs: verdict.retryAfterMs }),
        }),
      );
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timer);
      shutdown?.removeEventListener('abort', onShutdown);
    }
  }

  /**
   * A failed attempt with the lease still held: rescheduled (rate limited: after its wait, no
   * budget charged; otherwise with backoff while budget is left), or the step fails terminally
   * (budget exhausted, or an unknown external outcome the handler won't repeat).
   */
  async function retryOrFail(
    lease: Lease,
    handler: StepHandler,
    ctx: StepContext,
    policy: RetryPolicy,
    step: { failures: number; maxAttempts: number },
    failure: {
      outcome: 'retryable_error' | 'timed_out';
      message: string;
      outcomeUnknown: boolean;
      retryAfterMs?: number;
    },
  ): Promise<ExecuteOutcome> {
    const reschedule = async (
      delayMs: number,
      outcome: 'retryable_error' | 'timed_out' | 'rate_limited',
      chargeBudget: boolean,
    ): Promise<ExecuteOutcome> => {
      const announced = await bookkeeping(async (tx) => {
        await annotateAttempt(tx, lease, annotationsOf(ctx));
        const row = await rescheduleStep(tx, lease, {
          delayMs,
          outcome,
          chargeBudget,
          error: failure.message,
          outcomeUnknown: failure.outcomeUnknown,
        });
        if (!row) throw new LeaseLostError(lease);
        return announce(tx, lease.runId, [{ stepId: lease.stepId, ...row }]);
      });
      notifyIf(announced);
      ctx.log.info(
        { event: 'step.rescheduled', delayMs, outcome, chargeBudget, failures: step.failures },
        'step rescheduled',
      );
      return { status: 'rescheduled', reason: outcome, delayMs };
    };
    if (failure.retryAfterMs !== undefined) {
      return reschedule(Math.max(0, failure.retryAfterMs), 'rate_limited', false);
    }
    const failures = step.failures + 1;
    const notRepeatable = failure.outcomeUnknown && handler.onUnknownOutcome === 'fail';
    if (!notRepeatable && hasAttemptsLeft(step, failures)) {
      return reschedule(retryDelayMs(policy, failures, random), failure.outcome, true);
    }
    const message = notRepeatable
      ? `${failure.message}; external outcome unknown and the step is not repeatable`
      : `${failure.message} (attempt ${failures} of ${step.maxAttempts})`;
    ctx.log.error(
      { event: 'step.failed', outcome: failure.outcome, outcomeUnknown: failure.outcomeUnknown },
      'step failed: ' + message,
    );
    return recordFailure(lease, handler, ctx, { message, outcome: failure.outcome }, (tx) =>
      failStep(tx, lease, failure.outcome, message, failure.outcomeUnknown),
    );
  }

  async function withLeaseLost(fn: () => Promise<ExecuteOutcome>): Promise<ExecuteOutcome> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof LeaseLostError) return { status: 'lease_lost' };
      throw err;
    }
  }

  /** Claims the step by id (if it's claimable) and executes one attempt. */
  async function executeStep(stepId: string, shutdown?: AbortSignal): Promise<ExecuteOutcome> {
    const lease = await claim(stepId);
    if (!lease) return { status: 'not_claimable' };
    return runLease(lease, shutdown);
  }

  /**
   * Stale-execution recovery: every leased step (of a handler this engine has) whose lease
   * expired by the database clock (its worker crashed, hung, or lost the database) is
   * reassigned (back to pending, charging the budget), failed (budget exhausted), or cancelled
   * (its run was cancelled). Each one in its own fenced transaction that re-checks the expiry,
   * so a lease renewed meanwhile is kept and concurrent reapers handle each step once. For a
   * step with `perform`, the outcome of an external call made by the lost attempt is unknown.
   */
  async function reapExpiredLeases(limit = 100): Promise<ReapResult> {
    const result: ReapResult = { reassigned: 0, failed: 0, cancelled: 0, deferred: 0 };
    const expired = await db.$transaction((tx) => findExpiredLeases(tx, limit, handlerKeys));
    for (const row of expired) {
      const outcome = await reapOne(row).catch((err: unknown) => deferPoison(row, err));
      if (outcome) result[outcome]++;
    }
    return result;
  }

  /**
   * The expired lease couldn't be ended (the failure transaction threw, e.g. a failure hook):
   * leave the step alone for `poisonDeferMs` instead of retrying it on every pass (ADR 0011).
   */
  async function deferPoison(row: ExpiredLease, err: unknown): Promise<'deferred' | null> {
    const fields = {
      event: 'lease.reap_failed',
      err,
      workflow: row.workflow,
      runId: row.runId,
      stepId: row.stepId,
      handler: row.handler,
      deferMs: poisonDeferMs,
    };
    const deferred = await db
      .$transaction((tx) =>
        deferExpiredLease(tx, row, poisonDeferMs, POISON_MARKER + errorMessage(err)),
      )
      .catch((deferErr: unknown) => {
        log.error({ ...fields, deferErr }, 'lease reap failed; could not defer the step');
        return false;
      });
    if (deferred) log.error(fields, 'lease reap failed; step deferred');
    return deferred ? 'deferred' : null;
  }

  async function reapOne(row: ExpiredLease): Promise<keyof ReapResult | null> {
    const handler = byType.get(row.workflow)?.handlers[row.handler];
    const lease: Lease = row;
    const ctx = stepContext(
      {
        runId: row.runId,
        stepId: row.stepId,
        key: row.stepKey,
        handler: row.handler,
        workflow: row.workflow,
        input: row.input,
        runIdempotencyKey: row.runIdempotencyKey,
        correlationId: row.correlationId,
      },
      lease,
      AbortSignal.abort(),
    );
    const outcomeUnknown = Boolean(handler?.perform);
    const details = {
      event: 'lease.expired',
      expiredAt: row.leaseExpiresAt,
      owner: row.workerId,
      outcomeUnknown,
    };
    const notRepeatable = outcomeUnknown && handler?.onUnknownOutcome === 'fail';
    const to =
      row.runState === 'cancelled'
        ? 'cancelled'
        : !notRepeatable && hasAttemptsLeft(row, row.failures + 1)
          ? 'pending'
          : 'failed';
    try {
      if (to === 'failed') {
        const message =
          `lease expired (worker ${row.workerId}, attempt ${row.attempt}); ` +
          (notRepeatable ? 'external outcome unknown, not repeatable' : 'no attempts left');
        await recordFailure(lease, handler, ctx, { message, outcome: 'lease_expired' }, (tx) =>
          expireLease(tx, lease, 'failed', { outcomeUnknown }).then(Boolean),
        );
        ctx.log.error({ ...details, to: 'failed' }, 'lease expired; step failed');
        return 'failed';
      }
      const delayMs =
        to === 'pending'
          ? retryDelayMs(policyOf(row.workflow, row.handler), row.failures + 1, random)
          : 0;
      const done = await db.$transaction(async (tx) => {
        if (!(await lockRun(tx, row.runId))) return null;
        const expired = await expireLease(tx, lease, to, { delayMs, outcomeUnknown });
        if (!expired) return null;
        return to === 'pending' ? announce(tx, row.runId, [{ stepId: row.stepId, ...expired }]) : 0;
      });
      if (done === null) return null;
      notifyIf(done);
      if (to === 'pending') {
        ctx.log.warn({ ...details, to: 'pending', delayMs }, 'lease expired; step reassigned');
        return 'reassigned';
      }
      ctx.log.info(
        { ...details, to: 'cancelled' },
        'lease expired in a cancelled run; step cancelled',
      );
      return 'cancelled';
    } catch (err) {
      // Renewed or handled by another reaper since we read it.
      if (err instanceof LeaseLostError) return null;
      throw err;
    }
  }

  async function changeRun(
    runId: string,
    to: WorkflowRunState,
    tx: Tx | undefined,
    apply: (tx: Tx, run: { id: string; state: WorkflowRunState }) => Promise<WorkflowRunState>,
  ): Promise<RunChange> {
    return inTx(tx, async (t) => {
      const run = await lockRun(t, runId);
      if (!run) throw new Error(`workflow run ${runId} not found`);
      if (run.state === to) return { changed: false, state: run.state };
      assertRunTransition(run.id, run.state, to);
      const state = await apply(t, run);
      log.info(
        { event: 'run.state_changed', workflow: run.type, runId, from: run.state, to: state },
        'workflow run changed',
      );
      return { changed: true, state };
    });
  }

  /**
   * Cancels a running or paused run: its pending steps are cancelled; a leased step finishes
   * (its record of any external call is kept) and its continuations are dropped.
   */
  function cancel(runId: string, reason: string, tx?: Tx) {
    return changeRun(runId, 'cancelled', tx, async (t, run) => {
      await transitionRun(t, run, 'cancelled', { error: reason });
      await cancelPendingSteps(t, run.id);
      return 'cancelled';
    });
  }

  /** Pauses a running run: no step of it is claimed until it's resumed. */
  function pause(runId: string, tx?: Tx) {
    return changeRun(runId, 'paused', tx, async (t, run) => {
      await transitionRun(t, run, 'paused');
      return 'paused';
    });
  }

  /** Resumes a paused run; its pending steps are announced (overdue ones run at once). */
  async function resume(runId: string, tx?: Tx) {
    let announced = 0;
    const change = await changeRun(runId, 'running', tx, async (t, run) => {
      if (run.state !== 'paused') {
        throw new InvalidTransitionError('run', run.id, run.state, 'running');
      }
      await transitionRun(t, run, 'running');
      const state = await settleRun(t, { id: run.id, state: 'running' });
      if (state === 'running')
        announced = await announce(t, run.id, await refreshPendingSteps(t, run.id));
      return state;
    });
    if (!tx) notifyIf(announced);
    return change;
  }

  /** Operator retry of a failed run: its failed steps get a fresh budget and run again. */
  async function retry(runId: string, tx?: Tx) {
    let announced = 0;
    const change = await changeRun(runId, 'running', tx, async (t, run) => {
      if (run.state !== 'failed') {
        throw new InvalidTransitionError('run', run.id, run.state, 'running');
      }
      await transitionRun(t, run, 'running', { error: null });
      await reopenFailedSteps(t, run.id);
      const state = await settleRun(t, { id: run.id, state: 'running' });
      // Reopened steps, and steps that stayed pending while the run was failed.
      if (state === 'running')
        announced = await announce(t, run.id, await refreshPendingSteps(t, run.id));
      return state;
    });
    if (!tx) notifyIf(announced);
    return change;
  }

  return {
    workerId,
    leaseMs,
    /** Workflow types this engine can execute. */
    workflowTypes: [...byType.keys()],
    handlerKeys,
    start,
    getRun,
    findRun,
    claim,
    claimDue,
    runLease,
    executeStep,
    reapExpiredLeases,
    cancel,
    pause,
    resume,
    retry,
  };
}

export type WorkflowEngine = ReturnType<typeof createWorkflowEngine>;
