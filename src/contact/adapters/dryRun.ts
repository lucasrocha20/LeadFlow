import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import { createFailurePlan, type FailurePlan } from '../../dryRun/failures.js';
import { noopRecorder, type DryRunRecorder } from '../../dryRun/recorder.js';
import { maskAddress } from '../../logger.js';
import { renderTemplate } from '../templates.js';
import { PermanentSendError, type MessageAdapter } from './types.js';

export interface DryRunAdapterOptions {
  /** Which integration the records are filed under; defaults to the template's channel. */
  integration?: 'email' | 'whatsapp';
  /** Simulated failures (DRY_RUN_EMAIL_FAILURE / DRY_RUN_WHATSAPP_FAILURE). */
  failures?: FailurePlan;
  /** Where every attempt is recorded (DRY_RUN_RECORD_PATH). */
  recorder?: DryRunRecorder;
  /** Simulated provider latency before each call resolves (DRY_RUN_LATENCY_MS). */
  latencyMs?: number;
  now?: () => Date;
}

/** Same message (idempotency key) → same id, so dry-run output is reproducible. */
export function dryRunMessageId(idempotencyKey: string): string {
  return `dry-run-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24)}`;
}

/**
 * Development adapter: renders the message and records/logs it instead of sending it. Never
 * makes a network call. Can simulate provider failures, raised as the same errors a real
 * adapter throws (`PermanentSendError`, or a plain Error for retryable ones), so the send
 * job's retry and failure handling runs exactly as in production.
 */
export function dryRunAdapter(
  log: Pick<Logger, 'info'>,
  {
    integration,
    failures = createFailurePlan(),
    recorder = noopRecorder,
    latencyMs = 0,
    now = () => new Date(),
  }: DryRunAdapterOptions = {},
): MessageAdapter {
  return {
    provider: 'dry-run',
    async send({ to, template, vars, idempotencyKey }) {
      const channel = integration ?? (template.channel === 'whatsapp' ? 'whatsapp' : 'email');
      const subject = template.subject ? renderTemplate(template.subject, vars) : undefined;
      const body = renderTemplate(template.body, vars);
      const request = { channel: template.channel, to, template: template.name, subject, body };
      if (latencyMs > 0) await new Promise((r) => setTimeout(r, latencyMs));
      const { kind, attempt } = failures.next(idempotencyKey);
      const base = { integration: channel, operation: 'send', key: idempotencyKey, attempt };

      if (kind) {
        const permanent = kind === 'permanent';
        const error = permanent
          ? `dry-run ${channel}: simulated permanent failure`
          : `dry-run ${channel}: simulated temporary failure`;
        await recorder.record({
          at: now().toISOString(),
          ...base,
          outcome: permanent ? 'permanent_failure' : 'temporary_failure',
          request,
          error,
        });
        log.info({ ...base, outcome: kind, template: template.name }, 'dry-run message failed');
        throw permanent ? new PermanentSendError(error) : new Error(error);
      }

      const externalId = dryRunMessageId(idempotencyKey);
      await recorder.record({
        at: now().toISOString(),
        ...base,
        outcome: 'success',
        request,
        externalId,
      });
      // The full message is in the record file; the log line carries no personal data.
      log.info(
        {
          externalId,
          attempt,
          channel: template.channel,
          template: template.name,
          recipient: maskAddress(to),
        },
        'dry-run message',
      );
      return { externalId };
    },
  };
}
