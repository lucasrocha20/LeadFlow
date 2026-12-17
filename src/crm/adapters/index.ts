import type { Logger } from 'pino';
import type { Config } from '../../config.js';
import { createFailurePlan, parseFailureSpec } from '../../dryRun/failures.js';
import { createDryRunRecorder, type DryRunRecorder } from '../../dryRun/recorder.js';
import type { CrmAdapter } from '../types.js';
import { dryRunCrmAdapter } from './dryRun.js';
import { hubspotAdapter } from './hubspot.js';

/** The real CRM adapter only when it's selected explicitly; anything else is dry-run. */
export function createCrmAdapter(
  config: Pick<Config, 'CRM_PROVIDER' | 'HUBSPOT_ACCESS_TOKEN'> &
    Partial<Pick<Config, 'DRY_RUN_RECORD_PATH' | 'DRY_RUN_CRM_FAILURE' | 'DRY_RUN_LATENCY_MS'>>,
  log: Logger,
  recorder: DryRunRecorder = createDryRunRecorder(config.DRY_RUN_RECORD_PATH),
): CrmAdapter {
  return config.CRM_PROVIDER === 'hubspot'
    ? hubspotAdapter({ accessToken: config.HUBSPOT_ACCESS_TOKEN! })
    : dryRunCrmAdapter(log, {
        failures: createFailurePlan(parseFailureSpec(config.DRY_RUN_CRM_FAILURE ?? 'none')),
        recorder,
        latencyMs: config.DRY_RUN_LATENCY_MS ?? 0,
      });
}
