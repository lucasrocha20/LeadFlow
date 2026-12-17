// Reconciliation after Redis data loss (milestone "Event reconciliation", .claude/PLAN.md):
// a lead whose queued job disappeared is found from PostgreSQL and processed exactly once, and
// running reconciliation again changes nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteKeys } from '../db/support.js';
import { e2eContext, hotSubmission, waitFor } from './support.js';

const ctx = e2eContext();
beforeAll(ctx.setup);
afterAll(ctx.teardown);

describe('stranded-lead reconciliation', () => {
  it('contacts a lead whose job was lost with Redis, exactly once', async () => {
    // Capture with no workers running: the lead and its `captured` event are committed and
    // its lead.captured job waits in Redis.
    const api = await ctx.startSystem({ pipeline: false });
    const person = ctx.person();
    const res = await api.submit(hotSubmission(person));
    expect(res.statusCode).toBe(200);
    const { leadId } = res.json() as { leadId: string };

    // Redis loses the queue data.
    await deleteKeys(ctx.workerConnection, api.prefix);

    // Workers start on the same queues: nothing happens, the job is gone.
    const worker = await ctx.startSystem({ prefix: api.prefix, stuckAfterMs: 0 });
    await new Promise((r) => setTimeout(r, 1_500));
    expect((await ctx.events(leadId)).map((e) => e.type)).toEqual(['captured']);

    // Reconciliation finds it in PostgreSQL and re-enqueues it under its original job id.
    const first = await worker.pipeline!.reconcileLeads();
    expect(first.captured).toBeGreaterThanOrEqual(1);
    const contacted = await waitFor('first contact after reconciliation', async () => {
      const list = await ctx.events(leadId);
      const sent = list.filter((e) => e.type === 'message_sent').length;
      return sent === 2 && list.some((e) => e.type === 'rep_notified') && list;
    });

    // Running it again (and again) changes nothing: no new events, no new provider calls.
    await worker.pipeline!.reconcileLeads();
    await worker.pipeline!.reconcileLeads();
    await new Promise((r) => setTimeout(r, 1_500));
    const after = await ctx.events(leadId);
    expect(after.map((e) => e.id)).toEqual(contacted.map((e) => e.id));
    expect(after.filter((e) => e.type === 'scored')).toHaveLength(1);
    const records = (await worker.records()).filter((r) => r.integration !== 'crm');
    expect(records).toHaveLength(3);
    expect(new Set(records.map((r) => r.key)).size).toBe(3);
  });
});
