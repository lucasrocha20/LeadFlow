// Failure and concurrency scenarios around the workflow (docs/meridian/END_TO_END_VALIDATION.md,
// section 2): duplicate webhook delivery, duplicate job delivery, concurrent workers, invalid
// payloads, provider failures with dead-letter recovery, and database/queue failures in the
// middle of a capture. Real API and pipeline, dry-run providers, test databases.
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import type { InjectOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createFormAdapters } from '../../src/capture/adapters/index.js';
import { WEBSITE_SECRET_HEADER } from '../../src/capture/adapters/website.js';
import { createCaptureLead } from '../../src/capture/captureLead.js';
import { dryRunAdapter } from '../../src/contact/adapters/dryRun.js';
import { createSendMessage } from '../../src/contact/sendMessage.js';
import { findLeadsToSync, requeueDeadLetters } from '../../src/crm/syncLead.js';
import { memoryRecorder } from '../../src/dryRun/recorder.js';
import type { Db } from '../../src/db.js';
import {
  CRM_SYNC_DEAD,
  LEAD_CAPTURED,
  SEND_MESSAGE,
  createJobQueue,
  messageJobId,
  type JobQueue,
} from '../../src/queue.js';
import { testAppDeps } from '../helpers.js';
import { FORM_SECRET, e2eContext, hotSubmission, waitFor } from './support.js';

const ctx = e2eContext();
beforeAll(ctx.setup);
afterAll(ctx.teardown);

/** Waits until a lead got its whole first contact: two sends and the rep alert. */
async function contacted(leadId: string) {
  return waitFor(`first contact of ${leadId}`, async () => {
    const list = await ctx.events(leadId);
    const sent = list.filter((e) => e.type === 'message_sent').length;
    const alerts = list.filter((e) => e.type === 'rep_notified').length;
    return sent === 2 && alerts === 1 && list;
  });
}

const leadsWithEmail = (email: string) => ctx.db.lead.findMany({ where: { email } });

describe('duplicate delivery', () => {
  it('a burst of identical concurrent webhooks creates one lead and contacts it once', async () => {
    const system = await ctx.startSystem();
    const person = ctx.person();
    const payload = hotSubmission(person);

    const responses = await Promise.all(Array.from({ length: 10 }, () => system.submit(payload)));
    expect(responses.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
    const bodies = responses.map((r) => r.json() as { leadId: string; duplicate: boolean });
    expect(bodies.filter((b) => !b.duplicate)).toHaveLength(1);
    expect(new Set(bodies.map((b) => b.leadId)).size).toBe(1);

    const leadId = bodies[0]!.leadId;
    const list = await contacted(leadId);
    expect(await leadsWithEmail(person.email)).toHaveLength(1);
    expect(list.filter((e) => e.type === 'captured')).toHaveLength(1);
    expect(list.filter((e) => e.type === 'scored')).toHaveLength(1);
    const records = await system.records();
    expect(records).toHaveLength(3);
    expect(new Set(records.map((r) => r.key)).size).toBe(3);
  });

  it('a redelivered job (new job id, same data) does not score or send twice', async () => {
    const system = await ctx.startSystem();
    const person = ctx.person();
    const res = await system.submit(hotSubmission(person));
    const { leadId, eventId } = res.json() as { leadId: string; eventId: string };
    const before = await contacted(leadId);

    // As if Redis handed the same work out again after the original job record was gone.
    const conn = { connection: ctx.workerConnection, prefix: system.prefix };
    const captured = new Queue(LEAD_CAPTURED, conn);
    const send = new Queue(SEND_MESSAGE, conn);
    try {
      const email = before.find((e) => e.type === 'message_sent' && e.channel === 'email')!;
      const original = await send.getJob(messageJobId(email.dedupeKey!));
      const again = [
        await captured.add(LEAD_CAPTURED, { leadId, eventId }, { jobId: `redelivery-${eventId}` }),
        await send.add(SEND_MESSAGE, original!.data, { jobId: `redelivery-${email.id}` }),
      ];
      for (const job of again) {
        await waitFor(`redelivered ${job.name} done`, async () => job.isCompleted());
      }
    } finally {
      await captured.close();
      await send.close();
    }

    const after = await ctx.events(leadId);
    expect(after.map((e) => e.id)).toEqual(before.map((e) => e.id));
    expect(await system.records()).toHaveLength(3);
  });
});

describe('concurrent processing', () => {
  it('two workers on the same queues process 20 leads, each exactly once', async () => {
    const a = await ctx.startSystem();
    // A second, independent set of workers competing for the same jobs.
    await ctx.startSystem({ prefix: a.prefix });
    const people = Array.from({ length: 20 }, () => ctx.person());

    const responses = await Promise.all(people.map((p) => a.submit(hotSubmission(p))));
    expect(responses.every((r) => r.statusCode === 200)).toBe(true);
    const leadIds = responses.map((r) => (r.json() as { leadId: string }).leadId);

    for (const leadId of leadIds) {
      const list = await contacted(leadId);
      expect(list.filter((e) => e.type === 'scored')).toHaveLength(1);
      expect(list.filter((e) => e.type === 'enrolled')).toHaveLength(1);
      expect(await ctx.db.enrollment.count({ where: { leadId } })).toBe(1);
    }
    // Both systems write the same record file (it is per prefix): one success per message.
    const records = await a.records();
    expect(records).toHaveLength(20 * 3);
    expect(new Set(records.map((r) => r.key)).size).toBe(20 * 3);
    expect(records.every((r) => r.outcome === 'success' && r.attempt === 1)).toBe(true);
  });
});

describe('invalid payloads', () => {
  it('rejects bad requests with a specific status and persists or enqueues nothing', async () => {
    const system = await ctx.startSystem({ pipeline: false });
    const captured = new Queue(LEAD_CAPTURED, {
      connection: ctx.workerConnection,
      prefix: system.prefix,
    });
    const person = ctx.person();
    const valid = hotSubmission(person);
    const inject = (opts: InjectOptions) => system.api.app.inject(opts);
    try {
      const cases = [
        // Wrong secret.
        { res: await system.submit(valid, { [WEBSITE_SECRET_HEADER]: 'wrong' }), status: 401 },
        // No secret at all.
        {
          res: await inject({ method: 'POST', url: '/webhooks/forms/website', payload: valid }),
          status: 401,
        },
        // Unknown provider.
        {
          res: await inject({ method: 'POST', url: '/webhooks/forms/nope', payload: valid }),
          status: 404,
        },
        // Malformed JSON.
        {
          res: await inject({
            method: 'POST',
            url: '/webhooks/forms/website',
            headers: { [WEBSITE_SECRET_HEADER]: FORM_SECRET, 'content-type': 'application/json' },
            payload: '{"submissionId": "x", ',
          }),
          status: 400,
        },
        // Schema violations: wrong types.
        { res: await system.submit({ ...valid, consentEmail: 'yes please' }), status: 400 },
        { res: await system.submit({ ...valid, fields: 'not an object' }), status: 400 },
        { res: await system.submit({ ...valid, consent: { at: 'yesterday' } }), status: 400 },
        // Larger than the body limit.
        {
          res: await system.submit({ ...valid, fields: { blob: 'x'.repeat(2 * 1024 * 1024) } }),
          status: 413,
        },
        // Reply webhook with a wrong secret.
        {
          res: await inject({
            method: 'POST',
            url: '/webhooks/replies/email',
            headers: { 'x-webhook-secret': 'wrong' },
            payload: { from: person.email, text: 'hi', messageId: '<x@y>' },
          }),
          status: 401,
        },
      ];
      expect(cases.map((c) => c.res.statusCode)).toEqual(cases.map((c) => c.status));
      // Validation errors say what was wrong.
      expect(cases[4]!.res.json()).toMatchObject({ error: 'invalid_payload' });
      expect(cases[4]!.res.json()).toHaveProperty('details');

      expect(await leadsWithEmail(person.email)).toHaveLength(0);
      expect(await captured.count()).toBe(0);

      // The same submission, valid, goes through.
      expect((await system.submit(valid)).statusCode).toBe(200);
      expect(await leadsWithEmail(person.email)).toHaveLength(1);
    } finally {
      await captured.close();
    }
  });
});

describe('submissions without usable contact data', () => {
  it('are kept (never lost), disqualified by the rules, and never contacted', async () => {
    // Deliberate (test/normalize.test.ts, PLAN.md capture policy): an invalid email or phone is
    // dropped during normalization rather than rejecting the submission, which the form
    // provider would not resend. Such a lead must end in a consistent, uncontacted state.
    const system = await ctx.startSystem();
    const res = await system.submit({
      submissionId: `no-contact-${randomUUID()}`,
      name: 'No Contact',
      email: 'not-an-email',
      phone: 'call me',
      company: 'Acme Industries',
      consentEmail: true,
      consentMessaging: true,
    });
    expect(res.statusCode).toBe(200);
    const { leadId } = res.json() as { leadId: string };
    ctx.trackLead(leadId);
    const lead = await ctx.db.lead.findUniqueOrThrow({ where: { id: leadId } });
    expect(lead).toMatchObject({ email: null, phone: null });

    const scored = await waitFor('scored', async () =>
      (await ctx.events(leadId)).find((e) => e.type === 'scored'),
    );
    // The `no-valid-contact` disqualifier in config/scoring.json applies.
    expect(scored.payload).toMatchObject({ tier: 'disqualified' });
    expect(JSON.stringify(scored.payload)).toContain('no-valid-contact');
    expect(await ctx.db.lead.findUniqueOrThrow({ where: { id: leadId } })).toMatchObject({
      status: 'disqualified',
    });
    // Give any first contact time to happen; none may.
    await new Promise((r) => setTimeout(r, 1_500));
    const list = await ctx.events(leadId);
    expect(list.filter((e) => e.type === 'message_sent' || e.type === 'message_failed')).toEqual(
      [],
    );
    expect(await ctx.db.enrollment.count({ where: { leadId } })).toBe(0);
    expect((await system.records()).filter((r) => r.integration !== 'crm')).toEqual([]);
  });
});

describe('provider failures', () => {
  it('a permanently failing CRM dead-letters the lead; requeueing after recovery syncs it', async () => {
    const failing = await ctx.startSystem({ env: { DRY_RUN_CRM_FAILURE: 'permanent' } });
    const person = ctx.person();
    const { leadId } = (await failing.submit(hotSubmission(person))).json() as { leadId: string };
    await contacted(leadId);

    await failing.pipeline!.crmSweep();
    const parked = await waitFor('dead-lettered', async () => {
      const lead = await ctx.db.lead.findUniqueOrThrow({ where: { id: leadId } });
      return lead.crmSyncFailedAt && lead;
    });
    expect(parked.crmId).toBeNull();
    expect(parked.crmSyncError).toMatch(/simulated permanent/);
    const dead = new Queue(CRM_SYNC_DEAD, {
      connection: ctx.workerConnection,
      prefix: failing.prefix,
    });
    try {
      expect((await dead.getJobs(['wait'])).map((j) => j.data.leadId)).toContain(leadId);
      // Parked leads are left alone by later sweeps.
      expect(
        await findLeadsToSync(ctx.db, {
          syncDisqualified: false,
          now: new Date(Date.now() + 60_000),
        }),
      ).not.toContain(leadId);
      await failing.close();

      // The CRM is back: requeue (what `npm run crm:requeue` does) and the sync goes through.
      const healthy = await ctx.startSystem({ prefix: failing.prefix });
      const queue = createJobQueue(ctx.redis, undefined, { prefix: failing.prefix });
      try {
        expect(await requeueDeadLetters(ctx.db, queue, [leadId])).toBe(1);
      } finally {
        await queue.close();
      }
      const synced = await waitFor('synced', async () => {
        const lead = await ctx.db.lead.findUniqueOrThrow({ where: { id: leadId } });
        return lead.crmId ? lead : null;
      });
      expect(synced.crmSyncFailedAt).toBeNull();
      expect(synced.crmId).toMatch(/^dry-run-contact-/);
      // This lead's dead letter is cleared (the sweep above may have parked other test leads).
      expect((await dead.getJobs(['wait'])).map((j) => j.data.leadId)).not.toContain(leadId);
      const crm = (await healthy.records()).filter((r) => r.integration === 'crm');
      expect(crm.some((r) => r.operation === 'upsertContact' && r.outcome === 'success')).toBe(
        true,
      );
    } finally {
      await dead.close();
    }
  });
});

describe('failures in the middle of a capture', () => {
  /** A database whose capture transaction fails once, after the lead row was written. */
  function failingOnceInTransaction(db: Db) {
    let armed = true;
    const wrapTx = (tx: Db) =>
      new Proxy(tx, {
        get(target, prop) {
          const value = Reflect.get(target, prop) as unknown;
          if (prop !== 'leadEvent' || !armed) return value;
          return new Proxy(value as object, {
            get(delegate, method) {
              const fn = Reflect.get(delegate, method) as unknown;
              if (method !== 'create' || !armed) return fn;
              return async () => {
                armed = false;
                throw new Error('simulated database failure inside the capture transaction');
              };
            },
          });
        },
      });
    return new Proxy(db, {
      get(target, prop) {
        if (prop !== '$transaction') return Reflect.get(target, prop);
        return (fn: (tx: Db) => Promise<unknown>, opts?: unknown) =>
          target.$transaction((tx) => fn(wrapTx(tx as Db)), opts as never);
      },
    });
  }

  async function appWith(captureDb: Db, queue: JobQueue) {
    return buildApp(
      testAppDeps({
        formAdapters: createFormAdapters({
          DEFAULT_PHONE_COUNTRY: 'BR',
          FORM_WEBHOOK_SECRET: FORM_SECRET,
          TYPEFORM_WEBHOOK_SECRET: undefined,
        }),
        captureLead: createCaptureLead(captureDb, queue),
      }),
    );
  }

  const post = (app: Awaited<ReturnType<typeof appWith>>, payload: unknown) =>
    app.inject({
      method: 'POST',
      url: '/webhooks/forms/website',
      headers: { [WEBSITE_SECRET_HEADER]: FORM_SECRET },
      payload: payload as Record<string, unknown>,
    });

  it('a database failure mid-transaction rolls back everything; the retry captures once', async () => {
    const system = await ctx.startSystem();
    const queue = createJobQueue(ctx.redis, undefined, { prefix: system.prefix });
    const app = await appWith(failingOnceInTransaction(ctx.db), queue);
    const person = ctx.person();
    const payload = hotSubmission(person);
    try {
      const failed = await post(app, payload);
      expect(failed.statusCode).toBe(500);
      // The lead row was inserted before the failure, and rolled back with it.
      expect(await leadsWithEmail(person.email)).toHaveLength(0);
      expect(await ctx.db.consentRecord.count({ where: { lead: { email: person.email } } })).toBe(
        0,
      );

      // The provider retries the webhook.
      const retried = await post(app, payload);
      expect(retried.statusCode).toBe(200);
      expect(retried.json()).toMatchObject({ duplicate: false });
      const [lead] = await leadsWithEmail(person.email);
      await contacted(lead!.id);
    } finally {
      await app.close();
      await queue.close();
    }
  });

  it('a queue failure after commit loses nothing: the retry re-enqueues the same job', async () => {
    const system = await ctx.startSystem();
    const queue = createJobQueue(ctx.redis, undefined, { prefix: system.prefix });
    let failNext = true;
    const flaky: JobQueue = {
      ...queue,
      async enqueueLeadCaptured(job) {
        if (failNext) {
          failNext = false;
          throw new Error('simulated Redis failure');
        }
        return queue.enqueueLeadCaptured(job);
      },
    };
    const app = await appWith(ctx.db, flaky);
    const person = ctx.person();
    const payload = hotSubmission(person, randomUUID());
    try {
      const failed = await post(app, payload);
      expect(failed.statusCode).toBe(500);
      // Committed before the enqueue failed: the lead and its event exist, nothing is queued.
      const [lead] = await leadsWithEmail(person.email);
      expect(lead).toMatchObject({ status: 'new' });
      expect((await ctx.events(lead!.id)).map((e) => e.type)).toEqual(['captured']);

      // The provider retries: recognized as a duplicate, and the job is enqueued this time.
      const retried = await post(app, payload);
      expect(retried.statusCode).toBe(200);
      expect(retried.json()).toMatchObject({ leadId: lead!.id, duplicate: true });
      const list = await contacted(lead!.id);
      expect(list.filter((e) => e.type === 'captured')).toHaveLength(1);
      expect(await leadsWithEmail(person.email)).toHaveLength(1);
    } finally {
      await app.close();
      await queue.close();
    }
  });

  it('a database failure after the provider accepted a message: the retry calls the provider again', async () => {
    // Characterizes the known at-least-once window (docs/next-steps.md §2.2): the provider call
    // succeeds, then recording `rep_notified`/`message_sent` fails, so BullMQ retries and the
    // provider is called a second time with the same idempotency key. Resend drops such a
    // repeat; WhatsApp has no equivalent. The audit trail still ends with exactly one event.
    const system = await ctx.startSystem({ pipeline: false });
    const person = ctx.person();
    const { leadId } = (await system.submit(hotSubmission(person))).json() as { leadId: string };
    const recorder = memoryRecorder();
    const send = createSendMessage({
      db: failingOnceInTransaction(ctx.db),
      adapters: { email: dryRunAdapter({ info: () => {} }, { integration: 'email', recorder }) },
      queue: { enqueueFollowUpStep: async () => {} },
    });
    const job = {
      leadId,
      kind: 'rep_alert' as const,
      channel: 'email' as const,
      template: 'rep_alert_hot_lead',
      to: 'sales@example.com',
      dedupeKey: `rep-alert:${leadId}`,
    };

    await expect(send(job, { final: false })).rejects.toThrow(/simulated database failure/);
    expect((await ctx.events(leadId)).filter((e) => e.type === 'rep_notified')).toEqual([]);
    await expect(send(job, { final: false })).resolves.toMatchObject({ status: 'sent' });
    // A third delivery is recognized as a duplicate before reaching the provider.
    await expect(send(job, { final: false })).resolves.toEqual({ status: 'duplicate' });

    expect((await ctx.events(leadId)).filter((e) => e.type === 'rep_notified')).toHaveLength(1);
    expect(recorder.records.map((r) => [r.key, r.outcome])).toEqual([
      [job.dedupeKey, 'success'],
      [job.dedupeKey, 'success'],
    ]);
  });
});
