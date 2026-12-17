// Reconciliation of stranded leads (src/reconcileLeads.ts) against the real PostgreSQL test
// database: which leads count as stuck, and that they are re-enqueued under their original job
// ids. Assertions are limited to each test's own leads, since the sweep covers the whole table.
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '../../src/db.js';
import type { LeadEventType, Prisma } from '../../src/generated/prisma/client.js';
import { STUCK_AFTER_MS, findStuckLeads, reconcileStuckLeads } from '../../src/reconcileLeads.js';
import { fakeQueue } from '../helpers.js';

const db = createDb(process.env['DATABASE_URL']!);
const leadIds: string[] = [];
const now = new Date();
const old = new Date(now.getTime() - STUCK_AFTER_MS - 60_000);
const fresh = new Date(now.getTime() - 60_000);

afterAll(async () => {
  await db.lead.deleteMany({ where: { id: { in: leadIds } } });
  await db.$disconnect();
});

async function lead(data: Partial<Prisma.LeadCreateInput> = {}) {
  const created = await db.lead.create({
    data: {
      source: 'test',
      rawPayload: {},
      email: `lead-${randomUUID()}@example.com`,
      consentEmail: true,
      ...data,
    },
  });
  leadIds.push(created.id);
  return created;
}

async function event(leadId: string, type: LeadEventType, createdAt: Date, dedupeKey?: string) {
  return db.leadEvent.create({
    data: { leadId, type, createdAt, payload: {}, ...(dedupeKey && { dedupeKey }) },
  });
}

/** A lead that was captured and scored `when`, as the pipeline leaves it before first contact. */
async function qualifiedLead(when: Date, data: Partial<Prisma.LeadCreateInput> = {}) {
  const l = await lead({ status: 'qualified', tier: 'warm', score: 40, ...data });
  const captured = await event(l.id, 'captured', when, `test:${randomUUID()}`);
  const scored = await event(l.id, 'scored', when, `scored:${captured.id}`);
  return { lead: l, captured, scored };
}

const mine = (ids: { leadId: string }[], ...expected: string[]) =>
  ids.filter((j) => expected.includes(j.leadId));

describe('findStuckLeads', () => {
  it('finds a capture that was never scored, once it is old enough', async () => {
    const stuck = await lead();
    const stuckCapture = await event(stuck.id, 'captured', old, `test:${randomUUID()}`);
    const inFlight = await lead();
    await event(inFlight.id, 'captured', fresh, `test:${randomUUID()}`);
    const scored = await lead();
    const c = await event(scored.id, 'captured', old, `test:${randomUUID()}`);
    await event(scored.id, 'scored', old, `scored:${c.id}`);

    const result = await findStuckLeads(db, {
      olderThan: new Date(now.getTime() - STUCK_AFTER_MS),
    });
    expect(mine(result.unscored, stuck.id, inFlight.id, scored.id)).toEqual([
      { leadId: stuck.id, eventId: stuckCapture.id },
    ]);
  });

  it('finds a qualified, contactable lead that was never contacted', async () => {
    const stuck = await qualifiedLead(old);
    const inFlight = await qualifiedLead(fresh);
    const contacted = await qualifiedLead(old);
    await event(contacted.lead.id, 'message_sent', old, `first-contact:${randomUUID()}`);
    const failed = await qualifiedLead(old);
    await event(failed.lead.id, 'message_failed', old, `first-contact:${randomUUID()}:failed`);
    const noConsent = await qualifiedLead(old, { consentEmail: false });
    const disqualified = await qualifiedLead(old, { tier: 'disqualified', status: 'disqualified' });
    const movedOn = await qualifiedLead(old, { status: 'engaged' });

    const result = await findStuckLeads(db, {
      olderThan: new Date(now.getTime() - STUCK_AFTER_MS),
    });
    const ids = [stuck, inFlight, contacted, failed, noConsent, disqualified, movedOn].map(
      (x) => x.lead.id,
    );
    expect(mine(result.unplanned, ...ids)).toEqual([
      { leadId: stuck.lead.id, eventId: stuck.scored.id, score: 40, tier: 'warm' },
    ]);
  });

  it('uses the latest scoring of a re-scored lead, and waits if that one is fresh', async () => {
    const l = await lead({ status: 'qualified', tier: 'hot', score: 90 });
    const c1 = await event(l.id, 'captured', old, `test:${randomUUID()}`);
    await event(l.id, 'scored', old, `scored:${c1.id}`);
    const c2 = await event(l.id, 'captured', fresh, `test:${randomUUID()}`);
    await event(l.id, 'scored', fresh, `scored:${c2.id}`);

    const result = await findStuckLeads(db, {
      olderThan: new Date(now.getTime() - STUCK_AFTER_MS),
    });
    expect(mine(result.unplanned, l.id)).toEqual([]);
  });
});

describe('reconcileStuckLeads', () => {
  it('re-enqueues under the original job ids, so repeating it adds nothing new', async () => {
    const unscored = await lead();
    const capture = await event(unscored.id, 'captured', old, `test:${randomUUID()}`);
    const unplanned = await qualifiedLead(old);
    const queue = fakeQueue();

    await reconcileStuckLeads(db, queue, { now });
    await reconcileStuckLeads(db, queue, { now });

    const captured = queue.enqueueLeadCaptured.mock.calls
      .map(([job]) => job)
      .filter((j) => j.leadId === unscored.id);
    const qualified = queue.enqueueLeadQualified.mock.calls
      .map(([job]) => job)
      .filter((j) => j.leadId === unplanned.lead.id);
    // Twice the same job (same event id = same BullMQ job id), which the queue deduplicates.
    expect(captured).toEqual([
      { leadId: unscored.id, eventId: capture.id },
      { leadId: unscored.id, eventId: capture.id },
    ]);
    expect(new Set(qualified.map((j) => j.eventId))).toEqual(new Set([unplanned.scored.id]));
  });
});
