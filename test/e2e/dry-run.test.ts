// Dry-run mode through the real API and pipeline (createApi + startPipeline) with the adapters
// built from configuration, not injected: proves that a hot lead's whole first contact and CRM
// sync happen without a single network request, that every simulated call is recorded, and
// that simulated failures go through BullMQ's real retry and failure handling.
// Run with `npm run test:e2e` (TEST_DATABASE_URL and TEST_REDIS_URL; see docs/meridian/TESTING.md).
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApi } from '../../src/api.js';
import { WEBSITE_SECRET_HEADER } from '../../src/capture/adapters/website.js';
import { loadConfig } from '../../src/config.js';
import { loadContactConfig, type ContactConfig } from '../../src/contact/config.js';
import { loadCrmConfig } from '../../src/crm/config.js';
import { SYNC_LAG_MS } from '../../src/crm/syncLead.js';
import { createDb } from '../../src/db.js';
import type { DryRunRecord } from '../../src/dryRun/recorder.js';
import { startPipeline } from '../../src/pipeline.js';
import { addressHashes } from '../../src/privacy/suppression.js';
import { loadScoringRules } from '../../src/qualification/rules.js';

const databaseUrl = process.env['DATABASE_URL'];
const redisUrl = process.env['REDIS_URL'];

async function waitFor<T>(
  what: string,
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 30_000,
): Promise<T> {
  // Monotonic: a wall-clock step (NTP, or the VM syncing with its host) must not end the wait.
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (performance.now() > deadline) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!databaseUrl || !redisUrl)('dry-run mode (database and redis)', () => {
  const db = createDb(databaseUrl ?? '');
  const redis = new Redis(redisUrl ?? '', { enableOfflineQueue: false, lazyConnect: true });
  const workerConnection = new Redis(redisUrl ?? '', {
    maxRetriesPerRequest: null,
    lazyConnect: true,
  });
  const fetchTrap = vi.fn(async (input: unknown) => {
    throw new Error(`unexpected network request: ${String(input)}`);
  });
  const prefixes: string[] = [];
  const people: { email: string; phone: string }[] = [];
  let dir: string;
  let contactConfig: ContactConfig;

  beforeAll(async () => {
    vi.stubGlobal('fetch', fetchTrap);
    dir = await mkdtemp(join(tmpdir(), 'leadflow-dry-run-db-'));
    await redis.connect();
    await workerConnection.connect();
    const shipped = loadContactConfig('config/contact.json');
    // No quiet hours, so the result doesn't depend on the time of day.
    contactConfig = { ...shipped, quietHours: { ...shipped.quietHours, channels: [] } };
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    for (const { email, phone } of people) {
      await db.lead.deleteMany({ where: { OR: [{ email }, { phone }] } });
      await db.suppression.deleteMany({ where: { hash: { in: addressHashes({ email, phone }) } } });
    }
    for (const prefix of prefixes) {
      let cursor = '0';
      do {
        const [next, keys] = await workerConnection.scan(cursor, 'MATCH', `${prefix}:*`);
        cursor = next;
        if (keys.length > 0) await workerConnection.del(...keys);
      } while (cursor !== '0');
    }
    redis.disconnect();
    workerConnection.disconnect();
    await db.$disconnect();
    await rm(dir, { recursive: true, force: true });
  });

  /** Starts the real API and pipeline with this dry-run configuration; captures a hot lead. */
  async function run(env: Record<string, string>) {
    const prefix = `leadflow-dryrun-${randomUUID().slice(0, 8)}`;
    prefixes.push(prefix);
    const recordPath = join(dir, `${prefix}.jsonl`);
    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      OFFLINE_MODE: 'true',
      FORM_WEBHOOK_SECRET: 'dry-run-form-secret',
      SALES_ALERT_EMAIL: 'sales@example.com',
      MESSAGING_PROVIDER: 'dry-run',
      EMAIL_PROVIDER: 'dry-run',
      CRM_PROVIDER: 'dry-run',
      DRY_RUN_RECORD_PATH: recordPath,
      DRY_RUN_EMAIL_FAILURE: 'none',
      DRY_RUN_WHATSAPP_FAILURE: 'none',
      DRY_RUN_CRM_FAILURE: 'none',
      RATE_LIMIT_PER_MINUTE: '0',
      ADMIN_TOKEN: '',
      ALERT_WEBHOOK_URL: '',
      DATA_RETENTION_DAYS: '',
      PUBLIC_BASE_URL: '',
      UNSUBSCRIBE_SECRET: '',
      ...env,
    });
    const crmConfig = loadCrmConfig(config.CRM_CONFIG_PATH);
    const api = await createApi({ config, db, contactConfig, crmConfig, redis, prefix });
    const pipeline = startPipeline({
      config,
      db,
      log: pino({ enabled: false }),
      rules: loadScoringRules(config.SCORING_RULES_PATH),
      contactConfig,
      crmConfig,
      redis,
      workerConnection,
      prefix,
      crmNow: () => new Date(Date.now() + SYNC_LAG_MS + 1_000),
      intervals: false,
    });

    // A synthetic hot lead: business email, budget and company size above the thresholds.
    const person = {
      email: `dry-run-${randomUUID().slice(0, 8)}@acme-industries.example`,
      phone: `+55119${String(randomInt(10_000_000, 99_999_999))}`,
    };
    people.push(person);
    const res = await api.app.inject({
      method: 'POST',
      url: '/webhooks/forms/website',
      headers: { [WEBSITE_SECRET_HEADER]: 'dry-run-form-secret' },
      payload: {
        submissionId: `dry-run-${randomUUID()}`,
        name: 'Ana Souza',
        ...person,
        company: 'Acme Industries',
        consentEmail: true,
        consentMessaging: true,
        consent: { text: 'I agree to be contacted about my request.', version: 'test-1' },
        fields: { budget: 20000, company_size: '50-200' },
      },
    });
    expect(res.statusCode).toBe(200);
    const { leadId } = res.json() as { leadId: string };

    const records = async () => {
      const text = await readFile(recordPath, 'utf8').catch(() => '');
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as DryRunRecord);
    };
    const events = () =>
      db.leadEvent.findMany({ where: { leadId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const close = async () => {
      await pipeline.close();
      await api.close();
    };
    return { leadId, records, events, pipeline, close };
  }

  it(
    'contacts a hot lead and syncs the CRM without any network request',
    { timeout: 60_000 },
    async () => {
      const { records, events, pipeline, close } = await run({});
      try {
        const sent = await waitFor('first contact on both channels and the rep alert', async () => {
          const list = (await events()).filter((e) => e.type === 'message_sent');
          return list.length >= 2 && (await events()).some((e) => e.type === 'rep_notified');
        });
        expect(sent).toBe(true);
        await pipeline.crmSweep();
        const all = await waitFor('crm records', async () => {
          const list = await records();
          return list.some((r) => r.operation === 'logActivity') && list;
        });

        const messages = all.filter((r) => r.integration !== 'crm');
        expect(messages.map((r) => r.integration).sort()).toEqual(['email', 'email', 'whatsapp']);
        expect(messages.every((r) => r.outcome === 'success' && r.attempt === 1)).toBe(true);
        expect(all.some((r) => r.integration === 'crm' && r.operation === 'upsertContact')).toBe(
          true,
        );

        // The audit trail carries the same deterministic ids the records do.
        const sentEvents = (await events()).filter((e) => e.type === 'message_sent');
        for (const event of sentEvents) {
          const { externalId } = event.payload as { externalId: string };
          expect(messages.some((r) => r.externalId === externalId)).toBe(true);
        }
        expect(fetchTrap).not.toHaveBeenCalled();
      } finally {
        await close();
      }
    },
  );

  it(
    'retries a temporary failure through BullMQ and records a permanent one',
    { timeout: 60_000 },
    async () => {
      const { records, events, close } = await run({
        DRY_RUN_EMAIL_FAILURE: 'temporary:1',
        DRY_RUN_WHATSAPP_FAILURE: 'permanent',
      });
      try {
        // message.send backs off 5 s before the first retry.
        const list = await waitFor(
          'email delivered on retry and whatsapp failed',
          async () => {
            const all = await events();
            const emailSent = all.some((e) => e.type === 'message_sent' && e.channel === 'email');
            const whatsappFailed = all.some(
              (e) => e.type === 'message_failed' && e.channel === 'whatsapp',
            );
            return emailSent && whatsappFailed && all;
          },
          30_000,
        );

        const failed = list.find((e) => e.type === 'message_failed')!;
        expect(failed.channel).toBe('whatsapp');
        expect(failed.payload).toMatchObject({ permanent: true });
        // The temporary failure was retried, so it never became a failure event.
        expect(
          list.filter((e) => e.type === 'message_failed' && e.channel === 'email'),
        ).toHaveLength(0);

        const all = await records();
        const firstContactEmail = all.filter(
          (r) => r.integration === 'email' && r.key.startsWith('first-contact:'),
        );
        expect(firstContactEmail.map((r) => [r.attempt, r.outcome])).toEqual([
          [1, 'temporary_failure'],
          [2, 'success'],
        ]);
        const whatsapp = all.filter((r) => r.integration === 'whatsapp');
        // Permanent: one attempt, no retry.
        expect(whatsapp.map((r) => r.outcome)).toEqual(['permanent_failure']);
        expect(fetchTrap).not.toHaveBeenCalled();
      } finally {
        await close();
      }
    },
  );
});
