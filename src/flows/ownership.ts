import type { Prisma } from '../generated/prisma/client.js';
import { FOLLOW_UP_FLOW } from './names.js';

/**
 * Whether an enrollment is driven by the workflow engine: its first step was started as a run in
 * the transaction that enrolled the lead, so any engine enrollment has one (ADR 0010).
 */
export async function isEngineEnrollment(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  enrollmentId: string,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ found: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM "WorkflowRun"
      WHERE type = ${FOLLOW_UP_FLOW} AND "idempotencyKey" LIKE ${`followup-${enrollmentId}-%`}
    ) AS found`;
  return rows[0]?.found ?? false;
}
