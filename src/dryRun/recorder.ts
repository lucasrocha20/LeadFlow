import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

/** One simulated provider call, as written by the dry-run adapters. */
export interface DryRunRecord {
  at: string;
  integration: 'email' | 'whatsapp' | 'crm';
  /** `send` for messages; the CrmAdapter method for the CRM. */
  operation: string;
  /** The logical operation; retries of the same call share it. */
  key: string;
  /** 1 for the first call with this key in this process, 2 for its first retry… */
  attempt: number;
  outcome: 'success' | 'temporary_failure' | 'permanent_failure' | 'rate_limited';
  /** What the real provider would have received (synthetic data in development). */
  request: Record<string, unknown>;
  /** The simulated provider id, on success. */
  externalId?: string;
  error?: string;
}

/** Where dry-run adapters write their records. */
export interface DryRunRecorder {
  record(entry: DryRunRecord): Promise<void>;
}

/** Keeps records in memory (tests). */
export function memoryRecorder(): DryRunRecorder & { records: DryRunRecord[] } {
  const records: DryRunRecord[] = [];
  return {
    records,
    async record(entry) {
      records.push(entry);
    },
  };
}

/**
 * Appends one JSON line per record (DRY_RUN_RECORD_PATH). Appends from the API and the worker
 * can share one file: each line is a single small append. The file contains whatever the
 * adapters were asked to send, so keep it out of version control (`var/` is gitignored).
 */
export function fileRecorder(path: string): DryRunRecorder {
  let ready: Promise<unknown> | undefined;
  return {
    async record(entry) {
      ready ??= mkdir(dirname(path), { recursive: true });
      await ready;
      await appendFile(path, `${JSON.stringify(entry)}\n`);
    },
  };
}

/** Records nothing; the adapters still log every call. */
export const noopRecorder: DryRunRecorder = { record: async () => {} };

export function createDryRunRecorder(path: string | undefined): DryRunRecorder {
  return path ? fileRecorder(path) : noopRecorder;
}
