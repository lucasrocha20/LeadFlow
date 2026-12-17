import type { Logger } from 'pino';
import type { Config } from '../../config.js';
import { createFailurePlan, parseFailureSpec } from '../../dryRun/failures.js';
import { createDryRunRecorder, type DryRunRecorder } from '../../dryRun/recorder.js';
import type { Channel } from '../../generated/prisma/client.js';
import { dryRunAdapter } from './dryRun.js';
import { resendAdapter } from './resend.js';
import type { MessageAdapter } from './types.js';
import { whatsappAdapter } from './whatsapp.js';

type AdapterConfig = Pick<
  Config,
  | 'MESSAGING_PROVIDER'
  | 'WHATSAPP_ACCESS_TOKEN'
  | 'WHATSAPP_PHONE_NUMBER_ID'
  | 'EMAIL_PROVIDER'
  | 'EMAIL_FROM'
  | 'RESEND_API_KEY'
> &
  Partial<
    Pick<
      Config,
      | 'DRY_RUN_RECORD_PATH'
      | 'DRY_RUN_EMAIL_FAILURE'
      | 'DRY_RUN_WHATSAPP_FAILURE'
      | 'DRY_RUN_LATENCY_MS'
    >
  >;

export type MessageAdapters = Partial<Record<Channel, MessageAdapter>>;

/**
 * Adapters per channel, per the configured providers. SMS has no provider yet. A real adapter
 * is only built when its provider is selected explicitly; anything else is dry-run.
 */
export function createMessageAdapters(
  config: AdapterConfig,
  log: Logger,
  recorder: DryRunRecorder = createDryRunRecorder(config.DRY_RUN_RECORD_PATH),
): MessageAdapters {
  return {
    email:
      config.EMAIL_PROVIDER === 'resend'
        ? resendAdapter({ apiKey: config.RESEND_API_KEY!, from: config.EMAIL_FROM! })
        : dryRunAdapter(log, {
            integration: 'email',
            failures: createFailurePlan(parseFailureSpec(config.DRY_RUN_EMAIL_FAILURE ?? 'none')),
            recorder,
            latencyMs: config.DRY_RUN_LATENCY_MS ?? 0,
          }),
    whatsapp:
      config.MESSAGING_PROVIDER === 'whatsapp'
        ? whatsappAdapter({
            accessToken: config.WHATSAPP_ACCESS_TOKEN!,
            phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID!,
          })
        : dryRunAdapter(log, {
            integration: 'whatsapp',
            failures: createFailurePlan(
              parseFailureSpec(config.DRY_RUN_WHATSAPP_FAILURE ?? 'none'),
            ),
            recorder,
            latencyMs: config.DRY_RUN_LATENCY_MS ?? 0,
          }),
  };
}
