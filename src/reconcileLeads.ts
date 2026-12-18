// Reconciliation of leads stranded by lost queue jobs (Redis data loss, a failed enqueue the
// provider never retried). Follow-ups and CRM syncs already rebuild themselves from PostgreSQL
// (src/followup/enrollment.ts, src/crm/syncLead.ts); this covers the two stages before them:
//
//   captured, never scored   → re-enqueue `lead.captured`  (job id = the captured event id)
//   qualified, never planned → re-enqueue `lead.qualified` (job id = the scored event id)
//
// Leads processed by the workflow engine are skipped: their runs are durable (ADR 0010).
//
// Idempotent: the job ids are the ones the pipeline used originally, so while the original job
// (waiting, delayed, active, or completed and retained for 24 h) is still in Redis, re-enqueueing
// is a no-op. Only work whose job is really gone runs again, and every stage it reaches dedupes
// on its own event keys, so nothing is processed twice.
import type { Db } from './db.js';
import { LEAD_INTAKE, LEAD_SUBJECT } from './flows/names.js';
import type { LeadCapturedJob, LeadQualifiedJob, JobQueue } from './queue.js';

/** Work younger than this may still be in flight, so it is never considered stuck. */
export const STUCK_AFTER_MS = 10 * 60_000;
const BATCH = 500;

export interface StuckLeads {
  /** `captured` events with no `scored` event for them. */
  unscored: LeadCapturedJob[];
  /** Qualified, contactable leads with no contact activity since their latest scoring. */
  unplanned: LeadQualifiedJob[];
}

/** Leads whose next stage never ran, with events older than `olderThan`. */
export async function findStuckLeads(
  db: Db,
  { olderThan, limit = BATCH }: { olderThan: Date; limit?: number },
): Promise<StuckLeads> {
  const unscored = await db.$queryRaw<LeadCapturedJob[]>`
    SELECT c."leadId", c.id AS "eventId"
    FROM "LeadEvent" c
    WHERE c.type = 'captured'
      AND c."createdAt" <= ${olderThan}
      AND NOT EXISTS (SELECT 1 FROM "LeadEvent" s WHERE s."dedupeKey" = 'scored:' || c.id)
      -- Captured under the workflow engine: its run carries it (ADR 0010).
      AND NOT EXISTS (
        SELECT 1 FROM "WorkflowRun" w
        WHERE w.type = ${LEAD_INTAKE} AND w."idempotencyKey" = 'captured:' || c.id
      )
    ORDER BY c."createdAt", c.id
    LIMIT ${limit}`;

  // The planner (src/contact/planFirstContact.ts) acts on qualified leads with a contactable
  // tier, and only plans channels with both consent and an address. A lead it skipped for
  // another reason (e.g. a tier whose channels it can't use) is re-planned at most once per job
  // retention period (24 h), and the planner does nothing again.
  const unplanned = await db.$queryRaw<LeadQualifiedJob[]>`
    SELECT DISTINCT ON (l.id) l.id AS "leadId", s.id AS "eventId", l.score, l.tier
    FROM "Lead" l
    JOIN "LeadEvent" s ON s."leadId" = l.id AND s.type = 'scored'
    WHERE l.status = 'qualified'
      AND l.tier IN ('hot', 'warm', 'cold')
      AND l.score IS NOT NULL
      AND ((l."consentEmail" AND l.email IS NOT NULL) OR (l."consentMessaging" AND l.phone IS NOT NULL))
      AND NOT EXISTS (
        SELECT 1 FROM "LeadEvent" e
        WHERE e."leadId" = l.id
          AND e.type IN ('message_sent', 'message_failed', 'rep_notified', 'enrolled', 'opted_out')
      )
      -- Processed by the workflow engine (any capture of it): its runs carry it.
      AND NOT EXISTS (
        SELECT 1 FROM "WorkflowRun" w
        WHERE w.type = ${LEAD_INTAKE} AND w."subjectType" = ${LEAD_SUBJECT} AND w."subjectId" = l.id
      )
    ORDER BY l.id, s."createdAt" DESC, s.id DESC
    LIMIT ${limit}`;

  return {
    unscored,
    // Only leads whose latest scoring is old enough (a fresh one may still be in flight).
    unplanned: await keepOldScorings(db, unplanned, olderThan),
  };
}

async function keepOldScorings(db: Db, jobs: LeadQualifiedJob[], olderThan: Date) {
  if (jobs.length === 0) return jobs;
  const old = await db.leadEvent.findMany({
    where: { id: { in: jobs.map((j) => j.eventId) }, createdAt: { lte: olderThan } },
    select: { id: true },
  });
  const ids = new Set(old.map((e) => e.id));
  return jobs.filter((j) => ids.has(j.eventId));
}

/** Re-enqueues stuck leads under their original job ids. Safe to run any number of times. */
export async function reconcileStuckLeads(
  db: Db,
  queue: Pick<JobQueue, 'enqueueLeadCaptured' | 'enqueueLeadQualified'>,
  { now = new Date(), stuckAfterMs = STUCK_AFTER_MS }: { now?: Date; stuckAfterMs?: number } = {},
): Promise<{ captured: number; qualified: number }> {
  const stuck = await findStuckLeads(db, { olderThan: new Date(now.getTime() - stuckAfterMs) });
  for (const job of stuck.unscored) await queue.enqueueLeadCaptured(job);
  for (const job of stuck.unplanned) await queue.enqueueLeadQualified(job);
  return { captured: stuck.unscored.length, qualified: stuck.unplanned.length };
}
