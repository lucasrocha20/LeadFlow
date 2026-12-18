// The workflow engine's state machine (src/workflow/transitions.ts), checked over every
// from × to pair against an independent list taken from docs/architecture/state-machine.md.
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { createWorkflowEngine } from '../src/workflow/engine.js';
import {
  ATTEMPT_OUTCOMES,
  ATTEMPT_TRANSITIONS,
  InvalidTransitionError,
  RUN_STATES,
  STEP_STATES,
  assertRunTransition,
  assertStepTransition,
  canTransitionRun,
  canTransitionStep,
  isTerminalRun,
  isTerminalStep,
  settledRunState,
} from '../src/workflow/transitions.js';
import { defineWorkflow } from '../src/workflow/types.js';

// Transitions between different states, as documented; same-state updates are listed apart.
const RUN_ALLOWED = [
  'running>paused',
  'paused>running',
  'running>completed',
  'running>failed',
  'paused>failed',
  'running>cancelled',
  'paused>cancelled',
  'failed>running',
];
const RUN_SAME_STATE = ['running', 'paused'];
const STEP_ALLOWED = [
  'pending>leased',
  'pending>cancelled',
  'leased>completed',
  'leased>pending',
  'leased>failed',
  'leased>cancelled',
  'failed>pending',
];
const STEP_SAME_STATE = ['pending', 'leased'];

describe('run transitions', () => {
  for (const from of RUN_STATES) {
    for (const to of RUN_STATES) {
      const allowed =
        from === to ? RUN_SAME_STATE.includes(from) : RUN_ALLOWED.includes(`${from}>${to}`);
      it(`${from} -> ${to} is ${allowed ? 'allowed' : 'rejected'}`, () => {
        expect(canTransitionRun(from, to)).toBe(allowed);
        if (allowed) expect(() => assertRunTransition('r1', from, to)).not.toThrow();
        else expect(() => assertRunTransition('r1', from, to)).toThrow(InvalidTransitionError);
      });
    }
  }

  it('names the run and both states in the error', () => {
    expect(() => assertRunTransition('run-7', 'completed', 'running')).toThrow(
      'invalid workflow run transition completed -> running (run run-7)',
    );
  });

  it('marks completed, failed and cancelled as terminal', () => {
    expect(RUN_STATES.filter(isTerminalRun)).toEqual(['completed', 'failed', 'cancelled']);
  });
});

describe('step transitions', () => {
  for (const from of STEP_STATES) {
    for (const to of STEP_STATES) {
      const allowed =
        from === to ? STEP_SAME_STATE.includes(from) : STEP_ALLOWED.includes(`${from}>${to}`);
      it(`${from} -> ${to} is ${allowed ? 'allowed' : 'rejected'}`, () => {
        expect(canTransitionStep(from, to)).toBe(allowed);
        if (allowed) expect(() => assertStepTransition('s1', from, to)).not.toThrow();
        else expect(() => assertStepTransition('s1', from, to)).toThrow(InvalidTransitionError);
      });
    }
  }

  it('never leaves completed or cancelled', () => {
    for (const to of STEP_STATES) {
      expect(canTransitionStep('completed', to)).toBe(false);
      expect(canTransitionStep('cancelled', to)).toBe(false);
    }
  });

  it('marks completed, failed and cancelled as terminal', () => {
    expect(STEP_STATES.filter(isTerminalStep)).toEqual(['completed', 'failed', 'cancelled']);
  });
});

describe('attempt outcomes', () => {
  it('only leave running, to any outcome, once', () => {
    for (const from of ATTEMPT_OUTCOMES) {
      const expected = from === 'running' ? ATTEMPT_OUTCOMES.filter((o) => o !== 'running') : [];
      expect(ATTEMPT_TRANSITIONS[from]).toEqual(expected);
    }
  });
});

describe('settledRunState', () => {
  it('completes a running run once every step is terminal', () => {
    expect(settledRunState('running', ['completed', 'failed', 'cancelled'])).toBe('completed');
    expect(settledRunState('running', [])).toBe('completed');
  });

  it('keeps a running run running while a step is pending or leased', () => {
    expect(settledRunState('running', ['completed', 'pending'])).toBe('running');
    expect(settledRunState('running', ['leased'])).toBe('running');
  });

  it('never changes a paused or terminal run', () => {
    for (const state of ['paused', 'completed', 'failed', 'cancelled'] as const) {
      expect(settledRunState(state, ['completed'])).toBe(state);
    }
  });
});

describe('engine definitions', () => {
  const log = pino({ enabled: false });
  const db = {} as Db; // never reached: validation fails before any query
  const flow = defineWorkflow<{ n: number }>({
    type: 'unit-flow',
    version: 1,
    start: (input) => [
      { key: 'a', handler: 'work', input: { n: input.n } },
      ...(input.n > 1 ? [{ key: 'a', handler: 'work' }] : []),
      ...(input.n > 2 ? [{ key: 'b', handler: 'missing' }] : []),
    ],
    handlers: { work: { commit: async () => {} } },
  });

  it('rejects a workflow type defined twice', () => {
    expect(() => createWorkflowEngine({ db, log, definitions: [flow, flow] })).toThrow(
      'workflow "unit-flow" is defined twice',
    );
  });

  it('rejects starting an unknown workflow', async () => {
    const engine = createWorkflowEngine({ db, log, definitions: [flow] });
    await expect(engine.start('nope', { idempotencyKey: 'k', input: {} })).rejects.toThrow(
      'unknown workflow "nope"',
    );
  });

  it('rejects duplicate step keys and unknown handlers before writing anything', async () => {
    const engine = createWorkflowEngine({ db, log, definitions: [flow] });
    await expect(
      engine.start('unit-flow', { idempotencyKey: 'k', input: { n: 2 } }),
    ).rejects.toThrow('step key "a" is used twice');
    const three = defineWorkflow({ ...flow, start: () => [{ key: 'b', handler: 'missing' }] });
    const other = createWorkflowEngine({ db, log, definitions: [three] });
    await expect(other.start('unit-flow', { idempotencyKey: 'k', input: {} })).rejects.toThrow(
      'workflow "unit-flow" has no handler "missing"',
    );
  });
});
