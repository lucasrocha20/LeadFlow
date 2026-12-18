// LeadFlow's processes on the workflow engine (Phase 6, ADR 0010) against the real PostgreSQL
// test database, with fake providers: capture → intake run (in the capture transaction) →
// scoring → first contact → follow-up sequence, the CRM sync, failure handling, the boundaries
// with the legacy pipeline (reconcile sweeps, replays, resume) and erasure.
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getLeadWorkflows } from '../../src/admin/leads.js';
import { createCaptureLead } from '../../src/capture/captureLead.js';
import type { LeadInput } from '../../src/capture/types.js';
import { PermanentSendError, type MessageAdapter } from '../../src/contact/adapters/types.js';
import { parseContactConfig } from '../../src/contact/config.js';
import { firstContactKey } from '../../src/contact/planFirstContact.js';
import { parseCrmConfig } from '../../src/crm/config.js';
import { SYNC_LAG_MS, createSyncLead, requeueDeadLetters } from '../../src/crm/syncLead.js';
import { CrmPermanentError, CrmRateLimitError, type CrmAdapter } from '../../src/crm/types.js';
import { createDb } from '../../src/db.js';
import {
  CRM_SYNC_FLOW,
  FOLLOW_UP_FLOW,
  LEADFLOW_WORKFLOWS,
  LEAD_INTAKE,
  SEND_MESSAGE_FLOW,
  createLeadflowEngine,
  intakeOrchestration,
  leadflowStarters,
  type FlowRuntime,
} from '../../src/flows/leadflow.js';
import {
  pauseEnrollment,
  reconcileEnrollments,
  resumeEnrollment,
} from '../../src/followup/enrollment.js';
import { eraseLeads } from '../../src/privacy/erasure.js';
import { loadScoringRules } from '../../src/qualification/rules.js';
import { findStuckLeads } from '../../src/reconcileLeads.js';
import { checkConsistency } from '../../src/workflow/consistency.js';
import { SimulatedCrash, type FaultHooks } from '../../src/workflow/types.js';
import { fakeQueue } from '../helpers.js';

const db = createDb(process.env['DATABASE_URL']!);
const log = pino({ enabled: false });
const suffix = randomUUID().slice(0, 8);
const names = {
  email: `flow_email_${suffix}`,
  whatsapp: `flow_wa_${suffix}`,
  alert: `flow_alert_${suffix}`,
  follow: `flow_follow_${suffix}`,
  sequence: `flow_seq_${suffix}`,
};
const SALES = 'sales-team@example.com';
const SOURCE = 'flow-test';
const leadIds = new Set<string>();
const workerIds: string[] = [];

const contactConfig = parseContactConfig({
  quietHours: { start: '21:00', end: '08:00', channels: [], defaultTimezone: 'America/Sao_Paulo' },
  tiers: {
    hot: {
      messages: [
        { channel: 'whatsapp', template: names.whatsapp },
        { channel: 'email', template: names.email },
      ],
      repAlertTemplate: names.alert,
      followUpSequence: names.sequence,
    },
    warm: { messages: [{ channel: 'email', template: names.email }] },
    cold: { messages: [{ channel: 'email', template: names.email }] },
  },
  replies: { optOutKeywords: ['STOP'] },
});
const crmConfig = parseCrmConfig({
  syncDisqualified: false,
  stages: {
    new: { hs_lead_status: 'NEW' },
    qualified: { hs_lead_status: 'OPEN' },
    contacted: { hs_lead_status: 'ATTEMPTED_TO_CONTACT' },
    engaged: { hs_lead_status: 'CONNECTED' },
    unresponsive: { hs_lead_status: 'BAD_TIMING' },
    disqualified: { hs_lead_status: 'UNQUALIFIED' },
    do_not_contact: { hs_lead_status: 'UNQUALIFIED' },
    converted: { lifecyclestage: 'customer' },
  },
  owners: {},
  inbound: [],
});
const rules = loadScoringRules('config/scoring.json');

beforeAll(async () => {
  // These tests use LeadFlow's own workflow types, so the reaper in `drain` sees every LeadFlow
  // run. A test process killed mid-way leaves its leads and runs behind (expired leases that
  // would be reaped in every drain): remove them. Only this file creates `flow-test` leads, and
  // runs whose lead is gone are leftovers too.
  const leftovers = await db.lead.findMany({ where: { source: SOURCE }, select: { id: true } });
  await db.workflowRun.deleteMany({
    where: { subjectType: 'lead', subjectId: { in: leftovers.map((l) => l.id) } },
  });
  await db.lead.deleteMany({ where: { source: SOURCE } });
  await db.$executeRaw`
    DELETE FROM "WorkflowRun" r
    WHERE r.type = ANY(${LEADFLOW_WORKFLOWS}) AND r."subjectType" = 'lead'
      AND NOT EXISTS (SELECT 1 FROM "Lead" l WHERE l.id = r."subjectId")`;
  await db.template.createMany({
    data: [
      {
        name: names.whatsapp,
        channel: 'whatsapp',
        locale: 'en_US',
        body: 'Hi {{firstName|there}}',
      },
      { name: names.email, channel: 'email', subject: 'Hi', body: 'Hello {{firstName|there}}' },
      { name: names.alert, channel: 'email', subject: 'Hot lead', body: 'Score {{score}}' },
      { name: names.follow, channel: 'email', subject: 'Following up', body: 'Still there?' },
    ],
  });
  await db.sequence.create({
    data: {
      name: names.sequence,
      tier: 'hot',
      finalWaitMinutes: 0,
      steps: {
        create: [
          {
            order: 1,
            offsetMinutes: 0,
            channel: 'email',
            template: { connect: { name: names.follow } },
          },
          {
            order: 2,
            offsetMinutes: 0,
            channel: 'email',
            template: { connect: { name: names.follow } },
          },
        ],
      },
    },
  });
});

afterAll(async () => {
  const ids = [...leadIds];
  await db.workflowRun.deleteMany({ where: { subjectType: 'lead', subjectId: { in: ids } } });
  await db.lead.deleteMany({ where: { id: { in: ids } } });
  await db.sequence.deleteMany({ where: { name: names.sequence } });
  await db.template.deleteMany({ where: { name: { in: Object.values(names) } } });
  await db.workflowWorker.deleteMany({ where: { id: { in: workerIds } } });
  await db.$disconnect();
});

function fakeAdapter(impl?: MessageAdapter['send']) {
  return {
    provider: 'fake',
    send: vi.fn<MessageAdapter['send']>(impl ?? (async () => ({ externalId: randomUUID() }))),
  };
}

function fakeCrm(overrides: Partial<CrmAdapter> = {}) {
  return {
    provider: 'fake',
    upsertContact: vi.fn<CrmAdapter['upsertContact']>(
      async (_c, id) => id ?? `crm-${randomUUID()}`,
    ),
    updateStage: vi.fn<CrmAdapter['updateStage']>(async () => {}),
    assignOwner: vi.fn<CrmAdapter['assignOwner']>(async () => {}),
    logActivity: vi.fn<CrmAdapter['logActivity']>(async () => {}),
    deleteContact: vi.fn<CrmAdapter['deleteContact']>(async () => {}),
    ...overrides,
  } as CrmAdapter & Record<string, ReturnType<typeof vi.fn>>;
}

/** A worker-side engine with a runtime of fakes, and capture wired to it. */
function system(
  opts: {
    email?: ReturnType<typeof fakeAdapter>;
    whatsapp?: ReturnType<typeof fakeAdapter>;
    crm?: CrmAdapter;
    faults?: FaultHooks;
    leaseMs?: number;
  } = {},
) {
  const adapters = { email: opts.email ?? fakeAdapter(), whatsapp: opts.whatsapp ?? fakeAdapter() };
  const crm = opts.crm ?? fakeCrm();
  const runtime: { current?: FlowRuntime } = {};
  const engine = createLeadflowEngine({
    db,
    log,
    runtime: () => runtime.current,
    random: () => 0.5,
    ...(opts.faults && { faults: opts.faults }),
    ...(opts.leaseMs && { leaseMs: opts.leaseMs, heartbeatMs: Math.floor(opts.leaseMs / 4) }),
  });
  workerIds.push(engine.workerId);
  runtime.current = {
    db,
    engine,
    rules,
    contactConfig,
    adapters,
    salesAlertEmail: SALES,
    followUpSequences: { hot: names.sequence },
    syncLead: createSyncLead({
      db,
      crm,
      config: crmConfig,
      now: () => new Date(Date.now() + SYNC_LAG_MS + 1_000),
    }),
  };
  const queue = fakeQueue();
  const capture = createCaptureLead(db, queue, intakeOrchestration(engine, true));
  return { engine, adapters, crm, queue, capture, starters: leadflowStarters(engine) };
}

function hotInput(overrides: Partial<LeadInput> = {}): LeadInput {
  return {
    externalId: `flow-${randomUUID()}`,
    firstName: 'Ana',
    lastName: 'Souza',
    email: `flow-${randomUUID().slice(0, 12)}@acme-industries.example`,
    phone: `+55119${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
    company: 'Acme Industries',
    timezone: 'America/Sao_Paulo',
    utm: null,
    fields: { budget: 20000, company_size: '50-200' },
    consentEmail: true,
    consentMessaging: true,
    ...overrides,
  };
}

async function captureHot(s: ReturnType<typeof system>, overrides: Partial<LeadInput> = {}) {
  const input = hotInput(overrides);
  const result = await s.capture({ source: SOURCE, input, rawPayload: {} });
  leadIds.add(result.leadId);
  return { ...result, input };
}

/** Runs due steps of the lead's runs (as the worker's poller and reaper would) until idle. */
async function drain(engine: ReturnType<typeof system>['engine'], leadId: string, rounds = 30) {
  for (let i = 0; i < rounds; i++) {
    await engine.reapExpiredLeases();
    const due = await db.workflowStep.findMany({
      where: {
        state: 'pending',
        availableAt: { lte: new Date() },
        run: { subjectType: 'lead', subjectId: leadId, state: 'running' },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (due.length === 0) return;
    for (const step of due) await engine.executeStep(step.id);
  }
  throw new Error('drain did not settle');
}

const runsOf = (leadId: string) =>
  db.workflowRun.findMany({
    where: { subjectType: 'lead', subjectId: leadId },
    include: { steps: { include: { attemptHistory: true } } },
    orderBy: { createdAt: 'asc' },
  });
const eventTypes = async (leadId: string) =>
  (await db.leadEvent.findMany({ where: { leadId }, orderBy: { createdAt: 'asc' } })).map(
    (e) => e.type,
  );

describe('the lead process on the engine', () => {
  it('runs capture → scoring → first contact → follow-ups → completion, with no BullMQ job', async () => {
    const s = system();
    const { leadId, input } = await captureHot(s);
    expect(s.queue.enqueueLeadCaptured).not.toHaveBeenCalled();
    // The intake run committed with the capture.
    expect((await runsOf(leadId)).map((r) => r.type)).toEqual([LEAD_INTAKE]);

    await drain(s.engine, leadId);

    const lead = await db.lead.findUniqueOrThrow({ where: { id: leadId } });
    expect(lead).toMatchObject({ tier: 'hot', status: 'unresponsive' });
    // Each message once: whatsapp + email first contact, rep alert, two follow-ups.
    expect(s.adapters.whatsapp.send).toHaveBeenCalledTimes(1);
    expect(s.adapters.email.send).toHaveBeenCalledTimes(4);
    const recipients = s.adapters.email.send.mock.calls.map(([m]) => m.to).sort();
    expect(recipients).toEqual([input.email, input.email, input.email, SALES].sort());
    const types = await eventTypes(leadId);
    for (const type of [
      'captured',
      'scored',
      'message_sent',
      'rep_notified',
      'enrolled',
      'sequence_completed',
    ]) {
      expect(types).toContain(type);
    }
    expect(types.filter((t) => t === 'message_sent')).toHaveLength(4);

    const runs = await runsOf(leadId);
    expect(runs.every((r) => r.state === 'completed')).toBe(true);
    expect(runs.filter((r) => r.type === SEND_MESSAGE_FLOW)).toHaveLength(5);
    expect(runs.filter((r) => r.type === FOLLOW_UP_FLOW)).toHaveLength(3);
    // Inputs and outputs carry ids and names only: no address of the lead or of the sales team.
    const stored = JSON.stringify(
      runs.map((r) => [r.input, r.steps.map((x) => [x.input, x.output])]),
    );
    for (const secret of [input.email!, input.phone!, SALES]) expect(stored).not.toContain(secret);
    expect(
      await checkConsistency(db, { runTypes: [LEAD_INTAKE, SEND_MESSAGE_FLOW, FOLLOW_UP_FLOW] }),
    ).toEqual([]);
  });

  it('one capture is one correlation: every run it causes carries the request id', async () => {
    const s = system();
    const requestId = randomUUID();
    const input = hotInput();
    const { leadId } = await s.capture({ source: SOURCE, input, rawPayload: {}, requestId });
    leadIds.add(leadId);
    await drain(s.engine, leadId);
    const runs = await runsOf(leadId);
    expect(runs.length).toBeGreaterThan(5);
    expect(new Set(runs.map((r) => r.correlationId))).toEqual(new Set([requestId]));
    // Each send attempt records what it did, ids only.
    const sendAttempts = runs
      .filter((r) => r.type === SEND_MESSAGE_FLOW)
      .flatMap((r) => r.steps.flatMap((step) => step.attemptHistory));
    expect(sendAttempts.length).toBeGreaterThan(0);
    for (const attempt of sendAttempts) {
      expect(attempt.metadata).toMatchObject({ result: 'sent', provider: 'fake' });
      expect(JSON.stringify(attempt.metadata)).not.toContain(input.email!);
    }
  });

  it('a replayed webhook neither starts another run nor enqueues a legacy job', async () => {
    const s = system();
    const first = await captureHot(s);
    const replay = await s.capture({ source: SOURCE, input: first.input, rawPayload: {} });
    expect(replay).toMatchObject({ leadId: first.leadId, duplicate: true });
    expect(s.queue.enqueueLeadCaptured).not.toHaveBeenCalled();
    expect(await runsOf(first.leadId)).toHaveLength(1);
  });

  it('two captures of one person race to the same first contact: it is sent once', async () => {
    const s = system();
    const a = await captureHot(s);
    // A second submission from the same person (same email): merged into the lead.
    const b = await captureHot(s, { email: a.input.email, phone: a.input.phone });
    expect(b.leadId).toBe(a.leadId);
    // Both intakes plan before either send runs.
    const intakes = (await runsOf(a.leadId)).filter((r) => r.type === LEAD_INTAKE);
    expect(intakes).toHaveLength(2);
    for (const run of intakes) {
      for (let i = 0; i < 2; i++) {
        const step = await db.workflowStep.findFirst({
          where: { runId: run.id, state: 'pending' },
        });
        if (step) await s.engine.executeStep(step.id);
      }
    }
    await drain(s.engine, a.leadId);
    expect(s.adapters.whatsapp.send).toHaveBeenCalledTimes(1);
    const firstContacts = await db.leadEvent.count({
      where: { leadId: a.leadId, dedupeKey: firstContactKey(a.leadId, 'email') },
    });
    expect(firstContacts).toBe(1);
  });

  it('starts nothing when the capture transaction rolls back', async () => {
    const s = system();
    const input = hotInput({ externalId: `flow-rollback-${randomUUID()}` });
    const failing = createCaptureLead(db, s.queue, {
      ...intakeOrchestration(s.engine, true),
      start: async () => {
        throw new Error('database hiccup');
      },
    });
    await expect(failing({ source: SOURCE, input, rawPayload: {} })).rejects.toThrow('hiccup');
    expect(await db.lead.count({ where: { email: input.email } })).toBe(0);
    expect(
      await db.leadEvent.count({ where: { dedupeKey: `${SOURCE}:${input.externalId}` } }),
    ).toBe(0);
  });
});

describe('integration failures', () => {
  it('a permanent send failure records message_failed once; the other messages go out', async () => {
    const s = system({
      whatsapp: fakeAdapter(async () => {
        throw new PermanentSendError('WhatsApp rejected the template');
      }),
    });
    const { leadId } = await captureHot(s);
    await drain(s.engine, leadId);
    expect(s.adapters.whatsapp.send).toHaveBeenCalledTimes(1);
    const failed = await db.leadEvent.findMany({ where: { leadId, type: 'message_failed' } });
    expect(failed).toHaveLength(1);
    expect(failed[0]!.payload).toMatchObject({
      permanent: true,
      error: 'WhatsApp rejected the template',
    });
    expect(await db.leadEvent.count({ where: { leadId, type: 'message_sent' } })).toBeGreaterThan(
      0,
    );
    const sendRuns = (await runsOf(leadId)).filter((r) => r.type === SEND_MESSAGE_FLOW);
    expect(sendRuns.filter((r) => r.state === 'failed')).toHaveLength(1);
  });

  it('retries a provider outage with backoff, then sends once', async () => {
    let calls = 0;
    const email = fakeAdapter(async () => {
      if (++calls === 1) throw new Error('503 from provider');
      return { externalId: 'ok' };
    });
    const s = system({ email });
    const { leadId } = await captureHot(s, { phone: null, consentMessaging: false });
    await drain(s.engine, leadId);
    // The failed email waits out its backoff (5 s).
    const waiting = await db.workflowStep.findFirstOrThrow({
      where: { run: { subjectId: leadId, type: SEND_MESSAGE_FLOW }, failures: 1 },
    });
    expect(waiting.state).toBe('pending');
    // The send budget's first backoff: 5 s after the failed attempt (no jitter at random 0.5).
    const failedAttempt = await db.stepAttempt.findFirstOrThrow({
      where: { stepId: waiting.id, outcome: 'retryable_error' },
    });
    const backoffMs = waiting.availableAt.getTime() - failedAttempt.finishedAt!.getTime();
    expect(Math.abs(backoffMs - 5_000)).toBeLessThan(1_000);
    await db.workflowStep.update({ where: { id: waiting.id }, data: { availableAt: new Date() } });
    await drain(s.engine, leadId);
    expect(
      await db.leadEvent.count({
        where: { leadId, dedupeKey: firstContactKey(leadId, 'email') },
      }),
    ).toBe(1);
    expect(await db.leadEvent.count({ where: { leadId, type: 'message_failed' } })).toBe(0);
  });

  it('a crash after the provider call repeats it with the same idempotency key; recorded once', async () => {
    let crashed = false;
    const s = system({
      leaseMs: 300,
      faults: {
        afterPerform: async (lease) => {
          const step = await db.workflowStep.findUniqueOrThrow({ where: { id: lease.stepId } });
          if (!crashed && step.handler === 'send') {
            crashed = true;
            throw new SimulatedCrash('afterPerform');
          }
        },
      },
    });
    const { leadId } = await captureHot(s, { phone: null, consentMessaging: false });
    // Run intake (qualify, plan), then the first send crashes after calling the provider.
    await drain(s.engine, leadId, 3).catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    // The reaper expires the lease and reschedules the step after its backoff (5 s): skip it.
    await s.engine.reapExpiredLeases();
    const retried = await db.workflowStep.updateMany({
      where: { state: 'pending', failures: { gt: 0 }, run: { subjectId: leadId } },
      data: { availableAt: new Date() },
    });
    expect(retried.count).toBe(1);
    await drain(s.engine, leadId);
    const keys = s.adapters.email.send.mock.calls.map(([m]) => m.idempotencyKey);
    const repeated = keys.filter((k, i) => keys.indexOf(k) !== i);
    expect(repeated).toHaveLength(1);
    expect(await db.leadEvent.count({ where: { leadId, dedupeKey: repeated[0]! } })).toBe(1);
    const unknown = await db.stepAttempt.count({
      where: { outcomeUnknown: true, step: { run: { subjectId: leadId } } },
    });
    expect(unknown).toBe(1);
  });
});

describe('HubSpot (CRM) sync', () => {
  it('syncs the lead; rate limits wait without using up attempts', async () => {
    let limited = 0;
    const crm = fakeCrm({
      upsertContact: vi.fn(async () => {
        if (++limited === 1) throw new CrmRateLimitError('429 from the CRM', 10);
        return 'crm-1';
      }),
    });
    const s = system({ crm });
    const { leadId } = await captureHot(s, { phone: null, consentMessaging: false });
    await drain(s.engine, leadId);
    const { runId } = await s.starters.startCrmSync(leadId);
    const step = await db.workflowStep.findFirstOrThrow({ where: { runId } });
    expect(await s.engine.executeStep(step.id)).toMatchObject({
      status: 'rescheduled',
      reason: 'rate_limited',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(await s.engine.executeStep(step.id)).toMatchObject({ status: 'completed' });
    expect((await db.workflowStep.findUniqueOrThrow({ where: { id: step.id } })).failures).toBe(0);
    const lead = await db.lead.findUniqueOrThrow({ where: { id: leadId } });
    expect(lead.crmId).toBe('crm-1');
    expect(lead.crmSyncedEventId).not.toBeNull();
    // Never two syncs of one lead at once.
    const again = await s.starters.startCrmSync(leadId);
    expect(again.created).toBe(true); // the first one completed
  });

  it('a permanent CRM error parks the lead (the dead letter); requeue starts a new run', async () => {
    const s = system({
      crm: fakeCrm({
        upsertContact: vi.fn(async () => {
          throw new CrmPermanentError('property does not exist');
        }),
      }),
    });
    const { leadId } = await captureHot(s, { phone: null, consentMessaging: false });
    await drain(s.engine, leadId);
    const { runId } = await s.starters.startCrmSync(leadId);
    const step = await db.workflowStep.findFirstOrThrow({ where: { runId } });
    expect(await s.engine.executeStep(step.id)).toMatchObject({ status: 'failed' });
    const parked = await db.lead.findUniqueOrThrow({ where: { id: leadId } });
    expect(parked.crmSyncFailedAt).not.toBeNull();
    expect(parked.crmSyncError).toBe('property does not exist');
    expect(await eventTypes(leadId)).toContain('crm_sync_failed');

    const started: string[] = [];
    await requeueDeadLetters(db, fakeQueue(), [leadId], async (id) => {
      started.push(id);
      return s.starters.startCrmSync(id);
    });
    expect(started).toEqual([leadId]);
    expect((await db.lead.findUniqueOrThrow({ where: { id: leadId } })).crmSyncFailedAt).toBeNull();
    expect((await runsOf(leadId)).filter((r) => r.type === CRM_SYNC_FLOW)).toHaveLength(2);
  });
});

describe('boundaries with the legacy pipeline', () => {
  it('the legacy reconcile sweeps leave engine leads and enrollments alone', async () => {
    const s = system();
    const { leadId, eventId } = await captureHot(s);
    // Captured, not scored yet, and "old": legacy would re-enqueue it, but the run owns it.
    const stuck = await findStuckLeads(db, { olderThan: new Date(Date.now() + 60_000) });
    expect(stuck.unscored.map((j) => j.eventId)).not.toContain(eventId);

    await drain(s.engine, leadId, 4).catch(() => {});
    const enrollment = await db.enrollment.findFirst({ where: { leadId } });
    if (enrollment) {
      const enqueued: string[] = [];
      await reconcileEnrollments(db, async (job) => void enqueued.push(job.enrollmentId), {
        horizonMs: 24 * 3_600_000,
      });
      expect(enqueued).not.toContain(enrollment.id);
    }
  });

  it('pausing skips the step; resuming an engine enrollment starts its step as a run', async () => {
    // A sequence whose first step is far in the future, so the enrollment waits.
    const s = system();
    const { leadId } = await captureHot(s);
    // Intake and the first contacts only (the follow-up runs stay pending).
    for (let i = 0; i < 4; i++) {
      const due = await db.workflowStep.findMany({
        where: {
          state: 'pending',
          availableAt: { lte: new Date() },
          run: { subjectId: leadId, type: { in: [LEAD_INTAKE, SEND_MESSAGE_FLOW] } },
        },
      });
      for (const step of due) await s.engine.executeStep(step.id);
    }
    const enrollment = await db.enrollment.findFirstOrThrow({ where: { leadId } });
    expect(await pauseEnrollment(db, enrollment.id)).toMatchObject({ status: 'paused' });
    await drain(s.engine, leadId);
    expect((await db.enrollment.findUniqueOrThrow({ where: { id: enrollment.id } })).status).toBe(
      'paused',
    );
    const followUpsBefore = (await runsOf(leadId)).filter((r) => r.type === FOLLOW_UP_FLOW).length;

    const resumed = await resumeEnrollment(db, enrollment.id, new Date(), {
      startEngineStep: (tx, job, id) => s.starters.startFollowUp(tx, job, id),
    });
    expect(resumed).toMatchObject({ status: 'resumed', engine: true });
    expect((await runsOf(leadId)).filter((r) => r.type === FOLLOW_UP_FLOW).length).toBe(
      followUpsBefore + 1,
    );
    await drain(s.engine, leadId);
    expect((await db.enrollment.findUniqueOrThrow({ where: { id: enrollment.id } })).status).toBe(
      'completed',
    );
  });

  it('a legacy enrollment resumes on the legacy queue', async () => {
    const lead = await db.lead.create({
      data: { source: SOURCE, rawPayload: {}, email: `legacy-${randomUUID()}@example.com` },
    });
    leadIds.add(lead.id);
    const sequence = await db.sequence.findUniqueOrThrow({ where: { name: names.sequence } });
    const enrollment = await db.enrollment.create({
      data: {
        leadId: lead.id,
        sequenceId: sequence.id,
        currentStep: 1,
        status: 'paused',
        nextRunAt: new Date(),
      },
    });
    const start = vi.fn(async () => {});
    const resumed = await resumeEnrollment(db, enrollment.id, new Date(), {
      startEngineStep: start,
    });
    expect(resumed.engine).toBeUndefined();
    expect(resumed.job).toBeDefined();
    expect(start).not.toHaveBeenCalled();
  });
});

describe('admin execution history', () => {
  it('lists the runs of a lead with their steps and attempts', async () => {
    const s = system();
    const { leadId } = await captureHot(s);
    await drain(s.engine, leadId);
    const history = await getLeadWorkflows(db, leadId);
    expect(history?.truncated).toBe(false);
    expect(history?.runs.map((r) => r.type)).toContain(LEAD_INTAKE);
    const intake = history!.runs.find((r) => r.type === LEAD_INTAKE)!;
    expect(intake.steps.map((step) => step.key)).toEqual(['qualify', 'plan-contact']);
    expect(intake.steps[0]!.attempts).toMatchObject([{ number: 1, outcome: 'succeeded' }]);
    expect(await getLeadWorkflows(db, randomUUID())).toBeNull();
  });
});

describe('erasure', () => {
  it('erasing a lead deletes its runs, steps, attempts and outbox rows', async () => {
    const s = system();
    const { leadId } = await captureHot(s);
    await drain(s.engine, leadId);
    const runIds = (await runsOf(leadId)).map((r) => r.id);
    expect(runIds.length).toBeGreaterThan(3);
    await eraseLeads(db, [leadId], { reason: 'request' });
    expect(await db.workflowRun.count({ where: { id: { in: runIds } } })).toBe(0);
    expect(await db.workflowStep.count({ where: { runId: { in: runIds } } })).toBe(0);
    expect(await db.stepAttempt.count({ where: { runId: { in: runIds } } })).toBe(0);
    expect(await db.outboxMessage.count({ where: { runId: { in: runIds } } })).toBe(0);
  });
});
