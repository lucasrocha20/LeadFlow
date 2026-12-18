import type {
  StepAttemptOutcome,
  WorkflowRunState,
  WorkflowStepState,
} from '../generated/prisma/client.js';

// The workflow engine's state machine (docs/architecture/state-machine.md). Pure: no database.
// The migration's triggers enforce the same tables; test/db/workflow-transitions.test.ts checks
// that the two agree.

export type RunState = WorkflowRunState;
export type StepState = WorkflowStepState;
export type AttemptOutcome = StepAttemptOutcome;

export const RUN_STATES: readonly RunState[] = [
  'running',
  'paused',
  'completed',
  'failed',
  'cancelled',
];
export const STEP_STATES: readonly StepState[] = [
  'pending',
  'leased',
  'completed',
  'failed',
  'cancelled',
];
export const ATTEMPT_OUTCOMES: readonly AttemptOutcome[] = [
  'running',
  'succeeded',
  'retryable_error',
  'permanent_error',
  'timed_out',
  'rate_limited',
  'lease_expired',
  'released',
];

/**
 * Allowed run transitions, including same-state updates (allowed only while not terminal).
 * `failed → running` is an operator retry.
 */
export const RUN_TRANSITIONS: Readonly<Record<RunState, readonly RunState[]>> = {
  running: ['running', 'paused', 'completed', 'failed', 'cancelled'],
  paused: ['paused', 'running', 'failed', 'cancelled'],
  completed: [],
  failed: ['running'],
  cancelled: [],
};

/**
 * Allowed step transitions, including same-state updates (heartbeats, reschedules).
 * `failed → pending` happens only with an operator retry of the run.
 */
export const STEP_TRANSITIONS: Readonly<Record<StepState, readonly StepState[]>> = {
  pending: ['pending', 'leased', 'cancelled'],
  leased: ['leased', 'completed', 'pending', 'failed', 'cancelled'],
  completed: [],
  failed: ['pending'],
  cancelled: [],
};

/** Attempts only move from `running` to an outcome, once. */
export const ATTEMPT_TRANSITIONS: Readonly<Record<AttemptOutcome, readonly AttemptOutcome[]>> = {
  running: ATTEMPT_OUTCOMES.filter((o) => o !== 'running'),
  succeeded: [],
  retryable_error: [],
  permanent_error: [],
  timed_out: [],
  rate_limited: [],
  lease_expired: [],
  released: [],
};

const TERMINAL_RUN: readonly RunState[] = ['completed', 'failed', 'cancelled'];
const TERMINAL_STEP: readonly StepState[] = ['completed', 'failed', 'cancelled'];

export const isTerminalRun = (state: RunState) => TERMINAL_RUN.includes(state);
export const isTerminalStep = (state: StepState) => TERMINAL_STEP.includes(state);

export const canTransitionRun = (from: RunState, to: RunState) =>
  RUN_TRANSITIONS[from].includes(to);
export const canTransitionStep = (from: StepState, to: StepState) =>
  STEP_TRANSITIONS[from].includes(to);

export class InvalidTransitionError extends Error {
  override name = 'InvalidTransitionError';
  constructor(
    readonly entity: 'run' | 'step',
    readonly id: string,
    readonly from: string,
    readonly to: string,
  ) {
    super(`invalid workflow ${entity} transition ${from} -> ${to} (${entity} ${id})`);
  }
}

export function assertRunTransition(id: string, from: RunState, to: RunState) {
  if (!canTransitionRun(from, to)) throw new InvalidTransitionError('run', id, from, to);
}

export function assertStepTransition(id: string, from: StepState, to: StepState) {
  if (!canTransitionStep(from, to)) throw new InvalidTransitionError('step', id, from, to);
}

/**
 * The run's state once one of its steps reached a terminal state (or after a resume): a running
 * run with no pending or leased step left is completed. Paused and terminal runs don't change
 * here; a step failure that fails the run is decided by the engine, not by this function.
 */
export function settledRunState(run: RunState, steps: readonly StepState[]): RunState {
  if (run !== 'running') return run;
  return steps.some((s) => !isTerminalStep(s)) ? 'running' : 'completed';
}
