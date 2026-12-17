// The complete lead workflow, step by step (docs/meridian/END_TO_END_VALIDATION.md, section 1):
// webhook → validation → persistence → scoring → queue → dry-run contact → recorded operation →
// follow-up scheduled → reply → pending follow-up interrupted → audit history → consistent
// state. Real API and worker pipeline, dry-run providers from configuration, test databases.
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FOLLOW_UP_STEP,
  LEAD_CAPTURED,
  LEAD_QUALIFIED,
  followUpJobId,
  type FollowUpStepJob,
} from '../../src/queue.js';
import { e2eContext, hotSubmission, waitFor } from './support.js';

const ctx = e2eContext();
beforeAll(ctx.setup);
afterAll(ctx.teardown);

describe('complete workflow', () => {
  it('takes a synthetic lead from webhook to an interrupted follow-up', async () => {
    const system = await ctx.startSystem();
    const queue = (name: string) =>
      new Queue(name, { connection: ctx.workerConnection, prefix: system.prefix });
    const person = ctx.person();

    // 1–2. Submit through the ingestion endpoint; the payload is validated and normalized.
    const submission = {
      ...hotSubmission(person),
      email: person.email.toUpperCase(),
      phone: person.phone!.replace('+55', '+55 ').replace(/(\d{5})(\d{4})$/, '$1-$2'),
    };
    const res = await system.submit(submission);
    expect(res.statusCode).toBe(200);
    const { leadId, eventId: capturedEventId } = res.json() as {
      leadId: string;
      eventId: string;
    };

    // 3. Persisted: the normalized lead, its consent ledger and the `captured` event.
    const lead = await ctx.db.lead.findUniqueOrThrow({
      where: { id: leadId },
      include: { consents: true },
    });
    expect(lead).toMatchObject({ email: person.email, phone: person.phone, source: 'website' });
    expect(lead.consents.map((c) => c.purpose).sort()).toEqual(['email', 'messaging']);

    // 4–7. The lead.captured job is processed by BullMQ: scored hot by the rules, handed to
    // lead.qualified, which plans first contact.
    const scored = await waitFor('scored event', async () =>
      (await ctx.events(leadId)).find((e) => e.type === 'scored'),
    );
    expect(scored.payload).toMatchObject({ tier: 'hot' });
    expect((scored.payload as { score: number }).score).toBeGreaterThanOrEqual(60);
    const capturedJob = await queue(LEAD_CAPTURED).getJob(capturedEventId);
    expect(capturedJob?.id).toBe(capturedEventId);
    await waitFor('lead.captured completed', async () => (await capturedJob!.isCompleted()) && 1);
    const qualifiedJob = await queue(LEAD_QUALIFIED).getJob(scored.id);
    await waitFor('lead.qualified completed', async () => (await qualifiedJob!.isCompleted()) && 1);

    // 8–9. First contact through the dry-run providers, recorded with matching ids.
    await waitFor('first contact on both channels, rep alert and enrollment', async () => {
      const list = await ctx.events(leadId);
      return (
        list.filter((e) => e.type === 'message_sent').length === 2 &&
        list.some((e) => e.type === 'rep_notified') &&
        list.some((e) => e.type === 'enrolled')
      );
    });
    const records = await system.records();
    const sent = (await ctx.events(leadId)).filter(
      (e) => e.type === 'message_sent' || e.type === 'rep_notified',
    );
    for (const event of sent) {
      const { externalId, provider } = event.payload as { externalId: string; provider: string };
      expect(provider).toBe('dry-run');
      const record = records.find((r) => r.key === event.dedupeKey);
      expect(record).toMatchObject({ outcome: 'success', externalId });
    }
    expect(records.filter((r) => r.integration === 'whatsapp')).toHaveLength(1);

    // 10. Follow-up scheduled: an active enrollment, and its first step waiting in BullMQ.
    const enrollment = await ctx.db.enrollment.findFirstOrThrow({
      where: { leadId },
      include: { sequence: { include: { steps: { orderBy: { order: 'asc' } } } } },
    });
    expect(enrollment.sequence.name).toBe('hot_follow_up');
    const firstStep = enrollment.sequence.steps[0]!;
    // `currentStep` is the order of the next step to run; it's due `offsetMinutes` after
    // enrollment (the first contact).
    expect(enrollment).toMatchObject({ status: 'active', currentStep: firstStep.order });
    const dueIn = enrollment.nextRunAt!.getTime() - enrollment.createdAt.getTime();
    expect(Math.abs(dueIn - firstStep.offsetMinutes * 60_000)).toBeLessThan(5_000);
    const stepJob: FollowUpStepJob = {
      enrollmentId: enrollment.id,
      step: firstStep.order,
      runAt: enrollment.nextRunAt!.getTime(),
    };
    const followUps = queue(FOLLOW_UP_STEP);
    const pending = await followUps.getJob(followUpJobId(stepJob));
    expect(await pending?.getState()).toBe('delayed');

    // 11. The lead replies.
    const replied = await system.reply(person.email, 'Yes, Thursday works for a call.');
    expect(replied.statusCode).toBe(200);

    // 12. The pending follow-up is interrupted: the enrollment stops at once, and when the
    // delayed job runs anyway (promoted here instead of waiting an hour) it does nothing.
    await waitFor('engaged and sequence stopped', async () => {
      const current = await ctx.db.enrollment.findUniqueOrThrow({ where: { id: enrollment.id } });
      const l = await ctx.db.lead.findUniqueOrThrow({ where: { id: leadId } });
      return current.status === 'stopped' && l.status === 'engaged';
    });
    await pending!.promote();
    await waitFor('promoted follow-up step finished', async () => pending!.isCompleted());
    const afterStep = await ctx.events(leadId);
    expect(
      afterStep.filter(
        (e) => e.type === 'message_sent' && (e.payload as { kind: string }).kind === 'follow_up',
      ),
    ).toEqual([]);
    expect((await system.records()).filter((r) => r.key.startsWith('follow-up:'))).toEqual([]);

    // 13. Audit history: every step left exactly one event, in order, each with its own
    // dedupe key.
    await waitFor('reply alert to the rep', async () => {
      const list = await ctx.events(leadId);
      return list.filter((e) => e.type === 'rep_notified').length === 2;
    });
    const history = await ctx.events(leadId);
    const types = history.map((e) => e.type);
    // Sequential stages in a fixed order…
    expect(types.slice(0, 2)).toEqual(['captured', 'scored']);
    expect(types.slice(-3)).toEqual(['reply_received', 'sequence_stopped', 'rep_notified']);
    // …and first contact in between, whose sends run concurrently (any order).
    expect(types.slice(2, -3).sort()).toEqual([
      'enrolled',
      'message_sent',
      'message_sent',
      'rep_notified',
    ]);
    expect(history.map((e) => e.channel)).toContain('whatsapp');
    // Events derived from an input carry a unique dedupe key derived from it; `enrolled` and
    // `sequence_stopped` are written in the same transaction as the state change they
    // record, which is what makes them happen once.
    const keyed = history.filter((e) => e.dedupeKey !== null);
    expect(new Set(keyed.map((e) => e.dedupeKey)).size).toBe(keyed.length);
    expect(
      history
        .filter((e) => e.dedupeKey === null)
        .map((e) => e.type)
        .sort(),
    ).toEqual(['enrolled', 'sequence_stopped']);
    expect(keyed.map((e) => e.dedupeKey!.split(':')[0])).toEqual(
      expect.arrayContaining([
        'website',
        'scored',
        'first-contact',
        'rep-alert',
        'reply',
        'rep-reply',
      ]),
    );
    // Append-only and causally ordered: nothing is dated before the capture.
    for (const event of history) {
      expect(event.createdAt.getTime()).toBeGreaterThanOrEqual(history[0]!.createdAt.getTime());
    }

    // 14. Consistent final state.
    const final = await ctx.db.lead.findUniqueOrThrow({
      where: { id: leadId },
      include: { enrollments: true },
    });
    expect(final).toMatchObject({ status: 'engaged', tier: 'hot' });
    expect(final.enrollments.map((e) => e.status)).toEqual(['stopped']);
    expect(final.enrollments[0]!.nextRunAt).toBeNull();

    await system.close();
  });
});
