// LeadFlow on the workflow engine (WORKFLOW_ENGINE=engine, Phase 6, ADR 0010), end to end: the
// real API and worker pipeline, dry-run providers from configuration, the shipped templates and
// sequences. Also the switch between modes: work started in one mode finishes after the other
// takes over, since every worker runs both the BullMQ consumers and the workflow worker.
import { Queue } from 'bullmq';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  CRM_SYNC_FLOW,
  FOLLOW_UP_FLOW,
  LEAD_INTAKE,
  SEND_MESSAGE_FLOW,
} from '../../src/flows/names.js';
import { LEAD_CAPTURED } from '../../src/queue.js';
import { reconcileStuckLeads } from '../../src/reconcileLeads.js';
import { checkConsistency } from '../../src/workflow/consistency.js';
import { fakeQueue } from '../helpers.js';
import { e2eContext, hotSubmission, waitFor, type System } from './support.js';

const ctx = e2eContext();
const ENGINE = { WORKFLOW_ENGINE: 'engine' };

// Workflow workers claim any due LeadFlow step in the database, whatever their BullMQ prefix:
// a system left running would execute (and record) the next test's steps. Close each test's.
const started: System[] = [];
const start = async (...args: Parameters<typeof ctx.startSystem>) => {
  const system = await ctx.startSystem(...args);
  started.push(system);
  return system;
};
beforeAll(() => ctx.setup());
afterEach(async () => {
  for (const system of started.splice(0).reverse()) await system.close();
});
afterAll(() => ctx.teardown());

const runsOf = (leadId: string) =>
  ctx.db.workflowRun.findMany({
    where: { subjectType: 'lead', subjectId: leadId },
    include: { steps: true },
    orderBy: { createdAt: 'asc' },
  });

async function capture(system: System, person = ctx.person()) {
  const res = await system.submit(hotSubmission(person));
  expect(res.statusCode).toBe(200);
  return { leadId: (res.json() as { leadId: string }).leadId, person };
}

/** Waits until the lead's first contacts and rep alert are recorded (three for a hot lead with a phone). */
const firstContacted = (leadId: string, expected = 3) =>
  waitFor('first contact', async () => {
    const events = await ctx.events(leadId);
    const sends = events.filter((e) => e.type === 'message_sent' || e.type === 'rep_notified');
    return sends.length >= expected && events.some((e) => e.type === 'enrolled') ? events : null;
  });

describe('engine mode', () => {
  it(
    'capture → scoring → first contact → follow-up scheduled → CRM, on the engine only',
    { timeout: 60_000 },
    async () => {
      const system = await start({ env: ENGINE });
      const { leadId, person } = await capture(system);
      const events = await firstContacted(leadId);

      // No lead.captured job: the intake run committed with the capture.
      const captured = new Queue(LEAD_CAPTURED, {
        connection: ctx.workerConnection,
        prefix: system.prefix,
      });
      try {
        expect(await captured.getJobCounts()).toMatchObject({ completed: 0, waiting: 0 });
      } finally {
        await captured.close();
      }

      // Each message once, recorded by the dry-run providers once.
      const sends = (await system.records()).filter((r) => r.operation === 'send');
      expect(sends).toHaveLength(3);
      expect(new Set(sends.map((r) => r.key)).size).toBe(3);
      expect(events.filter((e) => e.type === 'message_sent')).toHaveLength(2);
      expect(events.filter((e) => e.type === 'rep_notified')).toHaveLength(1);

      // The first follow-up waits as a run scheduled at the enrollment's nextRunAt.
      const enrollment = await ctx.db.enrollment.findFirstOrThrow({ where: { leadId } });
      const runs = await runsOf(leadId);
      expect(runs.filter((r) => r.type === LEAD_INTAKE && r.state === 'completed')).toHaveLength(1);
      expect(
        runs.filter((r) => r.type === SEND_MESSAGE_FLOW && r.state === 'completed'),
      ).toHaveLength(3);
      const followUp = runs.find((r) => r.type === FOLLOW_UP_FLOW);
      expect(followUp?.state).toBe('running');
      expect(followUp?.steps[0]?.availableAt.getTime()).toBe(enrollment.nextRunAt!.getTime());

      // The CRM sweep starts a crm-sync run; it pushes the contact and its activities.
      await system.pipeline!.crmSweep();
      await waitFor('CRM synced', async () => {
        const lead = await ctx.db.lead.findUniqueOrThrow({ where: { id: leadId } });
        return lead.crmId !== null && lead.crmSyncedEventId !== null;
      });
      const crmRun = (await runsOf(leadId)).find((r) => r.type === CRM_SYNC_FLOW);
      await waitFor('CRM run completed', async () => {
        const run = await ctx.db.workflowRun.findUniqueOrThrow({ where: { id: crmRun!.id } });
        return run.state === 'completed';
      });
      const crmCalls = (await system.records()).filter((r) => r.integration === 'crm');
      expect(crmCalls.some((r) => r.operation === 'upsertContact')).toBe(true);

      // Runs store ids and names only.
      const stored = JSON.stringify(
        (await runsOf(leadId)).map((r) => [r.input, r.steps.map((s) => [s.input, s.output])]),
      );
      expect(stored).not.toContain(person.email);
      expect(stored).not.toContain(person.phone);
      expect(
        await checkConsistency(ctx.db, {
          runTypes: [LEAD_INTAKE, SEND_MESSAGE_FLOW, FOLLOW_UP_FLOW, CRM_SYNC_FLOW],
        }),
      ).toEqual([]);
    },
  );

  it(
    'a reply stops the sequence: the scheduled follow-up run sends nothing',
    { timeout: 60_000 },
    async () => {
      const system = await start({ env: ENGINE });
      const { leadId, person } = await capture(system, ctx.person({ phone: null }));
      await firstContacted(leadId, 2); // email first contact + rep alert
      expect((await system.reply(person.email, 'Yes, call me tomorrow')).statusCode).toBe(200);
      await waitFor('engaged', async () => {
        const lead = await ctx.db.lead.findUniqueOrThrow({ where: { id: leadId } });
        return lead.status === 'engaged';
      });

      // Bring the scheduled follow-up forward: it runs, sees the stopped enrollment, sends nothing.
      const followUp = (await runsOf(leadId)).find((r) => r.type === FOLLOW_UP_FLOW)!;
      await ctx.db.workflowStep.updateMany({
        where: { runId: followUp.id, state: 'pending' },
        data: { availableAt: new Date() },
      });
      await waitFor('follow-up run finished', async () => {
        const run = await ctx.db.workflowRun.findUniqueOrThrow({ where: { id: followUp.id } });
        return run.state === 'completed';
      });
      // First contact + rep alert, no follow-up. (The reply's own rep alert, still a BullMQ job,
      // is left out.)
      const sends = (await system.records()).filter(
        (r) => r.operation === 'send' && !r.key.startsWith('rep-reply:'),
      );
      expect(sends.map((r) => r.key.split(':')[0])).toEqual(
        expect.arrayContaining(['first-contact', 'rep-alert']),
      );
      expect(sends).toHaveLength(2);
      expect((await runsOf(leadId)).filter((r) => r.type === FOLLOW_UP_FLOW)).toHaveLength(1);
    },
  );
});

describe('switching modes', () => {
  it(
    'a lead captured in legacy mode finishes on a worker that runs in engine mode',
    { timeout: 60_000 },
    async () => {
      const legacyApi = await start({ pipeline: false });
      const { leadId } = await capture(legacyApi);
      // The engine-mode worker on the same queues drains the legacy job.
      await start({ env: ENGINE, prefix: legacyApi.prefix });
      await firstContacted(leadId);
      expect(await runsOf(leadId)).toEqual([]);
    },
  );

  it(
    'a lead captured in engine mode finishes on a worker that runs in legacy mode',
    { timeout: 60_000 },
    async () => {
      const engineApi = await start({ env: ENGINE, pipeline: false });
      const { leadId } = await capture(engineApi);
      // Still unscored, and "stranded" for any age: the legacy sweep must leave it to its run.
      const queue = fakeQueue();
      await reconcileStuckLeads(ctx.db, queue, { stuckAfterMs: -60_000 });
      expect(queue.enqueueLeadCaptured.mock.calls.map(([job]) => job.leadId)).not.toContain(leadId);
      // The legacy-mode worker still runs the workflow worker: the run finishes there.
      await start({ prefix: engineApi.prefix });
      await firstContacted(leadId);
      const runs = await runsOf(leadId);
      expect(runs.some((r) => r.type === LEAD_INTAKE && r.state === 'completed')).toBe(true);
    },
  );
});
