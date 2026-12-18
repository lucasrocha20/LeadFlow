import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnrecoverableError, type Job } from 'bullmq';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { dryRunAdapter, dryRunMessageId } from '../src/contact/adapters/dryRun.js';
import { createMessageAdapters } from '../src/contact/adapters/index.js';
import { PermanentSendError, type MessageTemplate } from '../src/contact/adapters/types.js';
import { DRY_RUN_RATE_LIMIT_MS, dryRunCrmAdapter } from '../src/crm/adapters/dryRun.js';
import { createCrmAdapter } from '../src/crm/adapters/index.js';
import { runCrmSyncJob } from '../src/crm/syncLead.js';
import { CrmPermanentError, CrmRateLimitError, type CrmContact } from '../src/crm/types.js';
import { createFailurePlan, parseFailureSpec } from '../src/dryRun/failures.js';
import {
  OfflineNetworkError,
  installOfflineFetchGuard,
  isLoopbackUrl,
  offlineFetch,
} from '../src/dryRun/offline.js';
import { fileRecorder, memoryRecorder } from '../src/dryRun/recorder.js';
import type { CrmSyncJob } from '../src/queue.js';
import { PHONES } from './fixtures/synthetic.js';

const silent = pino({ enabled: false });
const quiet = { info: () => {} };

const emailTemplate: MessageTemplate = {
  name: 'first_contact_email',
  channel: 'email',
  subject: 'Hi {{firstName}}',
  body: 'Hello {{firstName}}',
  locale: null,
};
const request = (idempotencyKey: string) => ({
  to: 'ana@example.com',
  template: emailTemplate,
  vars: { firstName: 'Ana' },
  idempotencyKey,
});
const contact: CrmContact = {
  email: 'ana@example.com',
  phone: null,
  firstName: 'Ana',
  lastName: null,
  company: null,
};

const env = {
  DATABASE_URL: 'postgresql://leadflow@localhost:5432/leadflow',
  REDIS_URL: 'redis://localhost:6379',
};

/** A fetch that fails the test if anything calls it. */
function fetchTrap() {
  return vi.fn(async (input: unknown) => {
    throw new Error(`unexpected network request: ${String(input)}`);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('failure specs', () => {
  it('parses every form', () => {
    expect(parseFailureSpec('none')).toEqual({ kind: 'none' });
    expect(parseFailureSpec('permanent')).toEqual({ kind: 'permanent' });
    expect(parseFailureSpec('temporary:3')).toEqual({ kind: 'temporary', times: 3 });
    expect(parseFailureSpec('rate_limit')).toEqual({ kind: 'rate_limit' });
  });

  it('fails the first N calls per key, then succeeds', () => {
    const plan = createFailurePlan({ kind: 'temporary', times: 2 });
    expect(plan.next('a')).toEqual({ kind: 'temporary', attempt: 1 });
    expect(plan.next('a')).toEqual({ kind: 'temporary', attempt: 2 });
    expect(plan.next('b')).toEqual({ kind: 'temporary', attempt: 1 });
    expect(plan.next('a')).toEqual({ kind: null, attempt: 3 });
  });

  it('fails every call without a count', () => {
    const plan = createFailurePlan({ kind: 'permanent' });
    for (let i = 0; i < 5; i++) expect(plan.next('a').kind).toBe('permanent');
  });
});

describe('dry-run message adapter', () => {
  it('returns the same id for the same message', async () => {
    const adapter = dryRunAdapter(quiet);
    const first = await adapter.send(request('first-contact:lead-1:email'));
    const again = await adapter.send(request('first-contact:lead-1:email'));
    const other = await adapter.send(request('first-contact:lead-2:email'));
    expect(first.externalId).toBe(dryRunMessageId('first-contact:lead-1:email'));
    expect(again.externalId).toBe(first.externalId);
    expect(other.externalId).not.toBe(first.externalId);
  });

  it('records each attempt with what would have been sent', async () => {
    const recorder = memoryRecorder();
    const now = () => new Date('2026-01-01T00:00:00Z');
    await dryRunAdapter(quiet, { integration: 'email', recorder, now }).send(request('k1'));
    expect(recorder.records).toEqual([
      {
        at: '2026-01-01T00:00:00.000Z',
        integration: 'email',
        operation: 'send',
        key: 'k1',
        attempt: 1,
        outcome: 'success',
        externalId: dryRunMessageId('k1'),
        request: {
          channel: 'email',
          to: 'ana@example.com',
          template: 'first_contact_email',
          subject: 'Hi Ana',
          body: 'Hello Ana',
        },
      },
    ]);
  });

  it('simulates temporary failures as retryable errors, then succeeds', async () => {
    const recorder = memoryRecorder();
    const adapter = dryRunAdapter(quiet, {
      failures: createFailurePlan({ kind: 'temporary', times: 2 }),
      recorder,
    });
    for (let i = 0; i < 2; i++) {
      const err = await adapter.send(request('k')).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(PermanentSendError);
    }
    await expect(adapter.send(request('k'))).resolves.toEqual({ externalId: dryRunMessageId('k') });
    expect(recorder.records.map((r) => [r.attempt, r.outcome])).toEqual([
      [1, 'temporary_failure'],
      [2, 'temporary_failure'],
      [3, 'success'],
    ]);
  });

  it('waits DRY_RUN_LATENCY_MS before answering', async () => {
    vi.useFakeTimers();
    try {
      const recorder = memoryRecorder();
      const result = dryRunAdapter(quiet, { latencyMs: 2_000, recorder }).send(request('slow'));
      await vi.advanceTimersByTimeAsync(1_999);
      expect(recorder.records).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toEqual({ externalId: dryRunMessageId('slow') });
      const crm = dryRunCrmAdapter(quiet, { latencyMs: 500, recorder });
      const upsert = crm.upsertContact(contact, null);
      await vi.advanceTimersByTimeAsync(500);
      await expect(upsert).resolves.toMatch(/^dry-run-contact-/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('simulates permanent failures as PermanentSendError', async () => {
    const recorder = memoryRecorder();
    const adapter = dryRunAdapter(quiet, {
      failures: createFailurePlan({ kind: 'permanent' }),
      recorder,
    });
    await expect(adapter.send(request('k'))).rejects.toBeInstanceOf(PermanentSendError);
    expect(recorder.records[0]).toMatchObject({ outcome: 'permanent_failure' });
  });
});

describe('dry-run CRM adapter', () => {
  it('derives the contact id from the contact, and keeps a known id', async () => {
    const crm = dryRunCrmAdapter(quiet);
    const id = await crm.upsertContact(contact, null);
    expect(await crm.upsertContact(contact, null)).toBe(id);
    expect(await crm.upsertContact({ ...contact, email: 'bia@example.com' }, null)).not.toBe(id);
    expect(await crm.upsertContact(contact, 'existing-id')).toBe('existing-id');
  });

  it('records every call', async () => {
    const recorder = memoryRecorder();
    const crm = dryRunCrmAdapter(quiet, { recorder });
    const id = await crm.upsertContact(contact, null);
    await crm.updateStage(id, { lifecyclestage: 'lead' });
    await crm.logActivity(id, { title: 'Captured', body: '', occurredAt: new Date(0) });
    await crm.deleteContact(id);
    expect(recorder.records.map((r) => [r.integration, r.operation, r.outcome])).toEqual([
      ['crm', 'upsertContact', 'success'],
      ['crm', 'updateStage', 'success'],
      ['crm', 'logActivity', 'success'],
      ['crm', 'deleteContact', 'success'],
    ]);
  });

  it('counts temporary:N per contact, so a retried sync goes through', async () => {
    const crm = dryRunCrmAdapter(quiet, {
      failures: createFailurePlan({ kind: 'temporary', times: 1 }),
    });
    const sync = async () => {
      const id = await crm.upsertContact(contact, null);
      await crm.updateStage(id, { lifecyclestage: 'lead' });
      await crm.logActivity(id, { title: 'Captured', body: '', occurredAt: new Date(0) });
    };
    await expect(sync()).rejects.toThrow(/simulated temporary/);
    await expect(sync()).resolves.toBeUndefined();
    // Another contact gets its own first failure.
    await expect(crm.upsertContact({ ...contact, email: 'bia@example.com' }, null)).rejects.toThrow(
      /simulated temporary/,
    );
  });

  it.each([
    ['temporary', Error, 'temporary_failure'],
    ['permanent', CrmPermanentError, 'permanent_failure'],
    ['rate_limit', CrmRateLimitError, 'rate_limited'],
  ] as const)('simulates %s failures with the real error class', async (kind, cls, outcome) => {
    const recorder = memoryRecorder();
    const crm = dryRunCrmAdapter(quiet, { failures: createFailurePlan({ kind }), recorder });
    const err = await crm.upsertContact(contact, null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(cls);
    if (kind === 'temporary') {
      expect(err).not.toBeInstanceOf(CrmPermanentError);
      expect(err).not.toBeInstanceOf(CrmRateLimitError);
    }
    if (err instanceof CrmRateLimitError) expect(err.retryAfterMs).toBe(DRY_RUN_RATE_LIMIT_MS);
    expect(recorder.records[0]).toMatchObject({ outcome });
  });
});

describe('dry-run failures drive the real job handling', () => {
  const job = (attemptsMade: number): Pick<Job<CrmSyncJob>, 'data' | 'attemptsMade' | 'opts'> => ({
    data: { leadId: 'lead-1' },
    attemptsMade,
    opts: { attempts: 8 },
  });

  async function runWith(kind: 'temporary' | 'permanent' | 'rate_limit', attemptsMade = 0) {
    const crm = dryRunCrmAdapter(quiet, { failures: createFailurePlan({ kind }) });
    const deadLetter = vi.fn(async () => {});
    const rateLimit = vi.fn(async () => new Error('rate limited'));
    const syncLead = async () => {
      await crm.upsertContact(contact, null);
      return { status: 'synced' as const, events: 0 };
    };
    const result = await runCrmSyncJob(syncLead as never, job(attemptsMade), {
      deadLetter,
      rateLimit,
    }).catch((e: unknown) => e);
    return { result, deadLetter, rateLimit };
  }

  it('a temporary failure is retried (rethrown, not dead-lettered)', async () => {
    const { result, deadLetter } = await runWith('temporary');
    expect(result).toBeInstanceOf(Error);
    expect(result).not.toBeInstanceOf(UnrecoverableError);
    expect(deadLetter).not.toHaveBeenCalled();
  });

  it('a temporary failure on the last attempt is dead-lettered', async () => {
    const { result, deadLetter } = await runWith('temporary', 7);
    expect(result).toBeInstanceOf(UnrecoverableError);
    expect(deadLetter).toHaveBeenCalledTimes(1);
  });

  it('a permanent failure is dead-lettered right away', async () => {
    const { result, deadLetter } = await runWith('permanent');
    expect(result).toBeInstanceOf(UnrecoverableError);
    expect(deadLetter).toHaveBeenCalledTimes(1);
  });

  it('a rate limit pauses the queue for the requested time', async () => {
    const { rateLimit, deadLetter } = await runWith('rate_limit');
    expect(rateLimit).toHaveBeenCalledWith(DRY_RUN_RATE_LIMIT_MS);
    expect(deadLetter).not.toHaveBeenCalled();
  });
});

describe('file recorder', () => {
  it('appends one JSON line per record, creating the directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leadflow-dry-run-'));
    try {
      const path = join(dir, 'nested', 'dry-run.jsonl');
      const adapter = dryRunAdapter(quiet, { recorder: fileRecorder(path) });
      await adapter.send(request('a'));
      await adapter.send(request('b'));
      const lines = (await readFile(path, 'utf8')).trim().split('\n');
      expect(lines.map((l) => (JSON.parse(l) as { key: string }).key)).toEqual(['a', 'b']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('dry-run makes no network requests', () => {
  it('through the factories with the default (dry-run) configuration', async () => {
    const trap = fetchTrap();
    vi.stubGlobal('fetch', trap);
    const config = loadConfig({ ...env, DRY_RUN_RECORD_PATH: '' });
    const recorder = memoryRecorder();
    const adapters = createMessageAdapters(config, silent, recorder);
    const crm = createCrmAdapter(config, silent, recorder);

    expect(adapters.email?.provider).toBe('dry-run');
    expect(adapters.whatsapp?.provider).toBe('dry-run');
    expect(crm.provider).toBe('dry-run');
    await adapters.email!.send(request('e'));
    await adapters.whatsapp!.send({
      ...request('w'),
      to: PHONES.sp.e164,
      template: { ...emailTemplate, channel: 'whatsapp', subject: null, locale: 'en_US' },
    });
    const id = await crm.upsertContact(contact, null);
    await crm.updateStage(id, { lifecyclestage: 'lead' });
    await crm.logActivity(id, { title: 't', body: 'b', occurredAt: new Date(0) });
    await crm.deleteContact(id);

    expect(trap).not.toHaveBeenCalled();
    expect(recorder.records.map((r) => r.integration)).toEqual([
      'email',
      'whatsapp',
      'crm',
      'crm',
      'crm',
      'crm',
    ]);
  });

  it('even when simulating failures', async () => {
    const trap = fetchTrap();
    vi.stubGlobal('fetch', trap);
    const config = loadConfig({
      ...env,
      DRY_RUN_EMAIL_FAILURE: 'permanent',
      DRY_RUN_CRM_FAILURE: 'rate_limit',
    });
    const adapters = createMessageAdapters(config, silent, memoryRecorder());
    const crm = createCrmAdapter(config, silent, memoryRecorder());
    await expect(adapters.email!.send(request('e'))).rejects.toBeInstanceOf(PermanentSendError);
    await expect(crm.upsertContact(contact, null)).rejects.toBeInstanceOf(CrmRateLimitError);
    expect(trap).not.toHaveBeenCalled();
  });
});

describe('configuration', () => {
  it('defaults to no simulated failures and offline mode off', () => {
    expect(loadConfig(env)).toMatchObject({
      OFFLINE_MODE: false,
      DRY_RUN_EMAIL_FAILURE: 'none',
      DRY_RUN_WHATSAPP_FAILURE: 'none',
      DRY_RUN_CRM_FAILURE: 'none',
    });
    expect(loadConfig({ ...env, OFFLINE_MODE: 'true' }).OFFLINE_MODE).toBe(true);
  });

  it('rejects malformed failure specs', () => {
    expect(() => loadConfig({ ...env, DRY_RUN_EMAIL_FAILURE: 'sometimes' })).toThrow(
      /DRY_RUN_EMAIL_FAILURE/,
    );
    // Rate limits are a CRM concept here.
    expect(() => loadConfig({ ...env, DRY_RUN_WHATSAPP_FAILURE: 'rate_limit' })).toThrow(
      /DRY_RUN_WHATSAPP_FAILURE/,
    );
    expect(loadConfig({ ...env, DRY_RUN_CRM_FAILURE: 'rate_limit:2' }).DRY_RUN_CRM_FAILURE).toBe(
      'rate_limit:2',
    );
  });

  it('refuses a simulated failure for a real provider', () => {
    expect(() =>
      loadConfig({
        ...env,
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 'test-key',
        EMAIL_FROM: 'sales@example.com',
        DRY_RUN_EMAIL_FAILURE: 'permanent',
      }),
    ).toThrow(/EMAIL_PROVIDER=dry-run[\s\S]*DRY_RUN_EMAIL_FAILURE/);
  });

  it('refuses real providers and remote alert webhooks in offline mode', () => {
    const offline = { ...env, OFFLINE_MODE: 'true' };
    expect(() =>
      loadConfig({ ...offline, CRM_PROVIDER: 'hubspot', HUBSPOT_ACCESS_TOKEN: 'test-token' }),
    ).toThrow(/OFFLINE_MODE=true[\s\S]*CRM_PROVIDER/);
    expect(() =>
      loadConfig({
        ...offline,
        MESSAGING_PROVIDER: 'whatsapp',
        WHATSAPP_ACCESS_TOKEN: 'test-token',
        WHATSAPP_PHONE_NUMBER_ID: '123',
      }),
    ).toThrow(/MESSAGING_PROVIDER/);
    expect(() =>
      loadConfig({ ...offline, ALERT_WEBHOOK_URL: 'https://hooks.example.com/x' }),
    ).toThrow(/ALERT_WEBHOOK_URL/);
    expect(
      loadConfig({ ...offline, ALERT_WEBHOOK_URL: 'http://127.0.0.1:9000/alerts' })
        .ALERT_WEBHOOK_URL,
    ).toBe('http://127.0.0.1:9000/alerts');
  });
});

describe('offline fetch guard', () => {
  it('recognizes loopback URLs', () => {
    expect(isLoopbackUrl('http://localhost:3000/x')).toBe(true);
    expect(isLoopbackUrl('http://127.0.0.1/x')).toBe(true);
    expect(isLoopbackUrl('http://127.8.9.10/x')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:8080/')).toBe(true);
    expect(isLoopbackUrl('https://api.hubapi.com/crm')).toBe(false);
    expect(isLoopbackUrl('http://localhost.example.com/')).toBe(false);
    expect(isLoopbackUrl('not a url')).toBe(false);
  });

  it('blocks every provider host and lets loopback through', async () => {
    const inner = vi.fn(async () => new Response('ok'));
    const guarded = offlineFetch(inner as unknown as typeof fetch);
    for (const url of [
      'https://graph.facebook.com/v23.0/123/messages',
      'https://api.resend.com/emails',
      'https://api.hubapi.com/crm/v3/objects/contacts',
      'https://hooks.slack.com/services/x',
    ]) {
      await expect(guarded(url)).rejects.toBeInstanceOf(OfflineNetworkError);
      await expect(guarded(new URL(url))).rejects.toBeInstanceOf(OfflineNetworkError);
      await expect(guarded(new Request(url))).rejects.toBeInstanceOf(OfflineNetworkError);
    }
    expect(inner).not.toHaveBeenCalled();
    await guarded('http://127.0.0.1:9000/alerts');
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('installs on the global fetch once', async () => {
    const inner = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', inner);
    installOfflineFetchGuard();
    const guarded = globalThis.fetch;
    installOfflineFetchGuard();
    expect(globalThis.fetch).toBe(guarded);
    await expect(fetch('https://api.resend.com/emails')).rejects.toBeInstanceOf(
      OfflineNetworkError,
    );
    expect(inner).not.toHaveBeenCalled();
  });
});
