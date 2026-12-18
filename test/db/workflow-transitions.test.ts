// The database triggers of the workflow_core migration must allow exactly the transitions in
// src/workflow/transitions.ts: every from × to pair is attempted against the real tables.
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '../../src/db.js';
import type { WorkflowRunState, WorkflowStepState } from '../../src/generated/prisma/client.js';
import {
  RUN_STATES,
  STEP_STATES,
  canTransitionRun,
  canTransitionStep,
  isTerminalRun,
  isTerminalStep,
} from '../../src/workflow/transitions.js';

const db = createDb(process.env['DATABASE_URL']!);
const type = `test-transitions-${randomUUID()}`;

afterAll(async () => {
  await db.workflowRun.deleteMany({ where: { type } });
  await db.$disconnect();
});

const runRow = (state: WorkflowRunState) => ({
  type,
  version: 1,
  idempotencyKey: randomUUID(),
  input: {},
  state,
  finishedAt: isTerminalRun(state) ? new Date() : null,
});

// Column values each state requires (CHECK constraints), so only the trigger can reject.
const stepColumns = (state: WorkflowStepState) => ({
  state,
  leaseOwner: state === 'leased' ? 'w' : null,
  leaseExpiresAt: state === 'leased' ? new Date(Date.now() + 60_000) : null,
  finishedAt: isTerminalStep(state) ? new Date() : null,
});

/** Runs the update; returns null if it succeeded, else the database error message. */
async function attempt(update: () => Promise<unknown>): Promise<string | null> {
  try {
    await update();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

describe('run transition trigger', () => {
  for (const from of RUN_STATES) {
    for (const to of RUN_STATES) {
      const allowed = canTransitionRun(from, to);
      it(`${from} -> ${to}: ${allowed ? 'accepted' : 'rejected'} like the code`, async () => {
        const run = await db.workflowRun.create({ data: runRow(from) });
        const error = await attempt(() =>
          db.workflowRun.update({
            where: { id: run.id },
            data: { state: to, finishedAt: isTerminalRun(to) ? new Date() : null },
          }),
        );
        if (allowed) expect(error).toBeNull();
        else expect(error).toContain(`invalid workflow run transition ${from} -> ${to}`);
      });
    }
  }
});

describe('step transition trigger', () => {
  for (const from of STEP_STATES) {
    for (const to of STEP_STATES) {
      const allowed = canTransitionStep(from, to);
      it(`${from} -> ${to}: ${allowed ? 'accepted' : 'rejected'} like the code`, async () => {
        const run = await db.workflowRun.create({ data: runRow('running') });
        const step = await db.workflowStep.create({
          data: {
            runId: run.id,
            key: 's',
            handler: 'h',
            input: {},
            attempts: 1,
            ...stepColumns(from),
          },
        });
        const error = await attempt(() =>
          db.workflowStep.update({ where: { id: step.id }, data: stepColumns(to) }),
        );
        if (allowed) expect(error).toBeNull();
        else expect(error).toContain(`invalid workflow step transition ${from} -> ${to}`);
      });
    }
  }
});

describe('attempt history', () => {
  it('rejects any change to a finished attempt', async () => {
    const run = await db.workflowRun.create({ data: runRow('running') });
    const step = await db.workflowStep.create({
      data: {
        runId: run.id,
        key: 's',
        handler: 'h',
        input: {},
        attempts: 1,
        ...stepColumns('pending'),
      },
    });
    const done = await db.stepAttempt.create({
      data: {
        stepId: step.id,
        runId: run.id,
        number: 1,
        workerId: 'w',
        leaseVersion: 1,
        outcome: 'succeeded',
      },
    });
    const error = await attempt(() =>
      db.stepAttempt.update({ where: { id: done.id }, data: { error: 'rewritten' } }),
    );
    expect(error).toContain('is finished and immutable');
  });

  it('allows at most one running attempt per step', async () => {
    const run = await db.workflowRun.create({ data: runRow('running') });
    const step = await db.workflowStep.create({
      data: {
        runId: run.id,
        key: 's',
        handler: 'h',
        input: {},
        attempts: 2,
        ...stepColumns('pending'),
      },
    });
    const base = { stepId: step.id, runId: run.id, workerId: 'w', leaseVersion: 1 };
    await db.stepAttempt.create({ data: { ...base, number: 1 } });
    const error = await attempt(() => db.stepAttempt.create({ data: { ...base, number: 2 } }));
    expect(error).toMatch(/Unique constraint/i);
  });
});
