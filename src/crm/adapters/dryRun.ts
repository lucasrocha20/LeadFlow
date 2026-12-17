import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import { createFailurePlan, type FailurePlan } from '../../dryRun/failures.js';
import { noopRecorder, type DryRunRecorder } from '../../dryRun/recorder.js';
import {
  CrmPermanentError,
  CrmRateLimitError,
  type CrmActivity,
  type CrmAdapter,
  type CrmContact,
} from '../types.js';

/** How long a simulated CRM rate limit asks the caller to wait. */
export const DRY_RUN_RATE_LIMIT_MS = 1_000;

export interface DryRunCrmOptions {
  /** Simulated failures (DRY_RUN_CRM_FAILURE). */
  failures?: FailurePlan;
  /** Where every call is recorded (DRY_RUN_RECORD_PATH). */
  recorder?: DryRunRecorder;
  /** Simulated provider latency before each call resolves (DRY_RUN_LATENCY_MS). */
  latencyMs?: number;
  now?: () => Date;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);

/** Same contact (email, else phone) → same CRM id, like an upsert by email in a real CRM. */
export function dryRunContactId(contact: CrmContact): string {
  return `dry-run-contact-${hash(contact.email ?? contact.phone ?? JSON.stringify(contact))}`;
}

/**
 * Development adapter: records/logs every CRM call instead of making it. Never makes a
 * network call. Can simulate failures with the same error classes a real adapter throws
 * (`CrmPermanentError`, `CrmRateLimitError`, or a plain Error for retryable ones), so the
 * sync job's retry, rate-limit and dead-letter handling runs exactly as in production.
 */
export function dryRunCrmAdapter(
  log: Pick<Logger, 'info'>,
  {
    failures = createFailurePlan(),
    recorder = noopRecorder,
    latencyMs = 0,
    now = () => new Date(),
  }: DryRunCrmOptions = {},
): CrmAdapter {
  async function call(
    operation: string,
    subject: string,
    request: Record<string, unknown>,
    result?: string,
  ) {
    // Failures count per contact: `temporary:1` fails the first CRM call for a contact, and
    // the retried sync then goes through, as after a real outage.
    const key = subject;
    if (latencyMs > 0) await new Promise((r) => setTimeout(r, latencyMs));
    const { kind, attempt } = failures.next(key);
    const base = { integration: 'crm' as const, operation, key, attempt };
    if (kind) {
      const error = `dry-run crm ${operation}: simulated ${kind.replace('_', ' ')}`;
      const outcome =
        kind === 'permanent'
          ? 'permanent_failure'
          : kind === 'rate_limit'
            ? 'rate_limited'
            : 'temporary_failure';
      await recorder.record({ at: now().toISOString(), ...base, outcome, request, error });
      log.info({ ...base, outcome: kind }, 'dry-run crm call failed');
      if (kind === 'permanent') throw new CrmPermanentError(error);
      if (kind === 'rate_limit') throw new CrmRateLimitError(error, DRY_RUN_RATE_LIMIT_MS);
      throw new Error(error);
    }
    await recorder.record({
      at: now().toISOString(),
      ...base,
      outcome: 'success',
      request,
      ...(result && { externalId: result }),
    });
    // The full request is in the record file; the log line carries ids only.
    log.info({ ...base, ...(result && { crmId: result }) }, `dry-run crm: ${operation}`);
  }

  return {
    provider: 'dry-run',
    async upsertContact(contact, crmId) {
      const id = crmId ?? dryRunContactId(contact);
      await call('upsertContact', id, { crmId, created: !crmId, contact }, id);
      return id;
    },
    async updateStage(crmId, stage) {
      await call('updateStage', crmId, { crmId, stage });
    },
    async assignOwner(crmId, ownerId) {
      await call('assignOwner', crmId, { crmId, ownerId });
    },
    async deleteContact(crmId) {
      await call('deleteContact', crmId, { crmId });
    },
    async logActivity(crmId, activity: CrmActivity) {
      await call('logActivity', crmId, {
        crmId,
        ...activity,
      });
    },
  };
}
