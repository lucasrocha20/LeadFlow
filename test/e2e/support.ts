// Shared harness for the E2E tests: the real API (createApi) and pipeline (startPipeline) with
// adapters built from configuration (dry-run, recording to a JSONL file), on their own BullMQ
// prefix in the test Redis database, against the test Postgres database.
import { randomInt, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redis } from 'ioredis';
import { pino } from 'pino';
import { createApi } from '../../src/api.js';
import { WEBSITE_SECRET_HEADER } from '../../src/capture/adapters/website.js';
import { loadConfig, type Config } from '../../src/config.js';
import { loadContactConfig, type ContactConfig } from '../../src/contact/config.js';
import { loadCrmConfig } from '../../src/crm/config.js';
import { SYNC_LAG_MS } from '../../src/crm/syncLead.js';
import { createDb, type Db } from '../../src/db.js';
import type { DryRunRecord } from '../../src/dryRun/recorder.js';
import { REPLY_SECRET_HEADER } from '../../src/inbound/adapters/email.js';
import { startPipeline, type Pipeline } from '../../src/pipeline.js';
import { addressHashes } from '../../src/privacy/suppression.js';
import { loadScoringRules } from '../../src/qualification/rules.js';
import { deleteKeys, testPrefix } from '../db/support.js';

export const FORM_SECRET = 'e2e-form-secret';
export const REPLY_SECRET = 'e2e-reply-secret';

export async function waitFor<T>(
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

/** A synthetic person; every run gets new addresses. */
export function syntheticPerson(overrides: { phone?: string | null } = {}) {
  return {
    email: `e2e-${randomUUID().slice(0, 12)}@acme-industries.example`,
    phone:
      overrides.phone === undefined
        ? `+55119${String(randomInt(10_000_000, 99_999_999))}`
        : overrides.phone,
  };
}

/** A website form submission that scores as hot (business email, budget, company size). */
export function hotSubmission(person: { email: string; phone: string | null }, id = randomUUID()) {
  return {
    submissionId: `e2e-${id}`,
    name: 'Ana Souza',
    email: person.email,
    ...(person.phone && { phone: person.phone }),
    company: 'Acme Industries',
    consentEmail: true,
    consentMessaging: true,
    consent: { text: 'I agree to be contacted about my request.', version: 'e2e-1' },
    fields: { budget: 20000, company_size: '50-200' },
  };
}

export interface SystemOptions {
  env?: Record<string, string>;
  /** Start the pipeline (workers). Default true. */
  pipeline?: boolean;
  /** Shares the queues of another system (several workers on the same queues). */
  prefix?: string;
  /** Passed to startPipeline: how old work must be to count as stranded. */
  stuckAfterMs?: number;
}

/** Owns the connections and the cleanup shared by the systems a test file starts. */
export function e2eContext() {
  const databaseUrl = process.env['DATABASE_URL']!;
  const redisUrl = process.env['REDIS_URL']!;
  const db = createDb(databaseUrl);
  const redis = new Redis(redisUrl, { enableOfflineQueue: false, lazyConnect: true });
  const workerConnection = new Redis(redisUrl, { maxRetriesPerRequest: null, lazyConnect: true });
  const prefixes = new Set<string>();
  const people: { email: string; phone: string | null }[] = [];
  const leadIds: string[] = [];
  const systems: { close(): Promise<void> }[] = [];
  const workflowWorkerIds: string[] = [];
  let dir: string | undefined;
  let contactConfig: ContactConfig;

  async function setup() {
    await redis.connect();
    await workerConnection.connect();
    dir = await mkdtemp(join(tmpdir(), 'leadflow-e2e-'));
    const shipped = loadContactConfig('config/contact.json');
    // No quiet hours, so results don't depend on the time of day.
    contactConfig = { ...shipped, quietHours: { ...shipped.quietHours, channels: [] } };
  }

  async function teardown() {
    for (const system of systems.reverse()) await system.close().catch(() => {});
    for (const { email, phone } of people) {
      const or = [{ email }, ...(phone ? [{ phone }] : [])];
      const ids = (await db.lead.findMany({ where: { OR: or }, select: { id: true } })).map(
        (l) => l.id,
      );
      // Workflow runs reference their lead by subject id (no foreign key).
      await db.workflowRun.deleteMany({ where: { subjectType: 'lead', subjectId: { in: ids } } });
      await db.lead.deleteMany({ where: { OR: or } });
      const hashes = addressHashes({ email, phone });
      await db.suppression.deleteMany({ where: { hash: { in: hashes } } });
      await db.erasure.deleteMany({ where: { subjectHashes: { hasSome: hashes } } });
    }
    if (leadIds.length > 0) {
      await db.workflowRun.deleteMany({
        where: { subjectType: 'lead', subjectId: { in: leadIds } },
      });
      await db.lead.deleteMany({ where: { id: { in: leadIds } } });
    }
    await db.workflowWorker.deleteMany({ where: { id: { in: workflowWorkerIds } } });
    for (const prefix of prefixes) await deleteKeys(workerConnection, prefix);
    redis.disconnect();
    workerConnection.disconnect();
    await db.$disconnect();
    if (dir) await rm(dir, { recursive: true, force: true });
  }

  function person(overrides?: { phone?: string | null }) {
    const p = syntheticPerson(overrides);
    people.push(p);
    return p;
  }

  async function startSystem({
    env = {},
    pipeline: withPipeline = true,
    prefix,
    stuckAfterMs,
  }: SystemOptions = {}) {
    const ownPrefix = prefix ?? testPrefix('e2e');
    prefixes.add(ownPrefix);
    const recordPath = join(dir!, `${ownPrefix}.jsonl`);
    const config: Config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      OFFLINE_MODE: 'true',
      FORM_WEBHOOK_SECRET: FORM_SECRET,
      REPLY_WEBHOOK_SECRET: REPLY_SECRET,
      SALES_ALERT_EMAIL: 'sales@example.com',
      MESSAGING_PROVIDER: 'dry-run',
      EMAIL_PROVIDER: 'dry-run',
      CRM_PROVIDER: 'dry-run',
      DRY_RUN_RECORD_PATH: recordPath,
      DRY_RUN_EMAIL_FAILURE: 'none',
      DRY_RUN_WHATSAPP_FAILURE: 'none',
      DRY_RUN_CRM_FAILURE: 'none',
      DRY_RUN_LATENCY_MS: '0',
      RATE_LIMIT_PER_MINUTE: '0',
      ADMIN_TOKEN: '',
      ALERT_WEBHOOK_URL: '',
      DATA_RETENTION_DAYS: '',
      PUBLIC_BASE_URL: '',
      UNSUBSCRIBE_SECRET: '',
      ...env,
    });
    const crmConfig = loadCrmConfig(config.CRM_CONFIG_PATH);
    const api = await createApi({ config, db, contactConfig, crmConfig, redis, prefix: ownPrefix });
    const pipeline: Pipeline | undefined = withPipeline
      ? startPipeline({
          config,
          db,
          log: pino({ enabled: false }),
          rules: loadScoringRules(config.SCORING_RULES_PATH),
          contactConfig,
          crmConfig,
          redis,
          workerConnection,
          prefix: ownPrefix,
          crmNow: () => new Date(Date.now() + SYNC_LAG_MS + 1_000),
          intervals: false,
          stuckAfterMs,
          // The workflow worker runs in every system (it drains engine work in either mode).
          workflow: {
            poll: { minMs: 50, maxMs: 200 },
            reaperIntervalMs: 200,
            dispatchIntervalMs: 100,
          },
        })
      : undefined;
    if (pipeline) workflowWorkerIds.push(pipeline.workflowWorker.workerId);

    let closed = false;
    const system = {
      config,
      api,
      pipeline,
      prefix: ownPrefix,
      recordPath,
      /** Posts a website form submission. */
      submit: (payload: unknown, headers: Record<string, string> = {}) =>
        api.app.inject({
          method: 'POST',
          url: '/webhooks/forms/website',
          headers: { [WEBSITE_SECRET_HEADER]: FORM_SECRET, ...headers },
          payload: payload as Record<string, unknown>,
        }),
      /** Posts an inbound email reply. */
      reply: (from: string, text: string) =>
        api.app.inject({
          method: 'POST',
          url: '/webhooks/replies/email',
          headers: { [REPLY_SECRET_HEADER]: REPLY_SECRET },
          payload: {
            from: `Ana Souza <${from}>`,
            subject: 'Re: your request',
            text,
            messageId: `<${randomUUID()}@mail.example.com>`,
          },
        }),
      /** The dry-run records written so far. */
      records: async () => {
        const text = await readFile(recordPath, 'utf8').catch(() => '');
        return text
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as DryRunRecord);
      },
      async close() {
        if (closed) return;
        closed = true;
        await pipeline?.close();
        await api.close();
      },
    };
    systems.push(system);
    return system;
  }

  return {
    db,
    redis,
    workerConnection,
    setup,
    teardown,
    person,
    /** Deletes this lead at teardown (for leads without an email or phone). */
    trackLead: (id: string) => void leadIds.push(id),
    startSystem,
    get contactConfig() {
      return contactConfig;
    },
    /** A lead's events in commit order. */
    events: (leadId: string) =>
      db.leadEvent.findMany({ where: { leadId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
  };
}

export type { Db };
export type System = Awaited<ReturnType<ReturnType<typeof e2eContext>['startSystem']>>;
