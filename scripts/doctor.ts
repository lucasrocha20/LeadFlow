// Checks that this machine can run LeadFlow: configuration, PostgreSQL (reachable, migrated,
// seeded), Redis, and which providers would make network calls. Read-only.
// Run with `npm run doctor`; exits 1 when something needs fixing.
import { readdirSync } from 'node:fs';
import { Redis } from 'ioredis';
import { loadConfig, type Config } from '../src/config.js';
import { loadContactConfig } from '../src/contact/config.js';
import { createDb, type Db } from '../src/db.js';
import {
  checkPostgres,
  checkRedis,
  describeTarget,
  findMissingWorkerData,
  postgresError,
} from '../src/startup.js';

let failed = false;
const ok = (msg: string) => console.log(`  ok    ${msg}`);
const warn = (msg: string) => console.log(`  warn  ${msg}`);
const fail = (msg: string) => {
  failed = true;
  console.log(`  FAIL  ${msg.replaceAll('\n', '\n        ')}`);
};

console.log('LeadFlow doctor\n');

const [major = 0] = process.versions.node.split('.').map(Number);
if (major >= 20) ok(`Node.js ${process.versions.node}`);
else fail(`Node.js ${process.versions.node}: version 20 or later is required (22 recommended)`);

let config: Config;
try {
  config = loadConfig();
  ok('environment configuration is valid');
} catch (err) {
  fail((err as Error).message);
  process.exit(1);
}

const providers = {
  MESSAGING_PROVIDER: config.MESSAGING_PROVIDER,
  EMAIL_PROVIDER: config.EMAIL_PROVIDER,
  CRM_PROVIDER: config.CRM_PROVIDER,
};
for (const [key, value] of Object.entries(providers)) {
  if (value === 'dry-run') ok(`${key}=dry-run (no network calls)`);
  else warn(`${key}=${value}: calls the real provider API`);
}
if (config.ALERT_WEBHOOK_URL) warn('ALERT_WEBHOOK_URL is set: alerts are posted to it');
if (config.OFFLINE_MODE) ok('OFFLINE_MODE=true (non-loopback requests are blocked)');
const simulated = {
  DRY_RUN_EMAIL_FAILURE: config.DRY_RUN_EMAIL_FAILURE,
  DRY_RUN_WHATSAPP_FAILURE: config.DRY_RUN_WHATSAPP_FAILURE,
  DRY_RUN_CRM_FAILURE: config.DRY_RUN_CRM_FAILURE,
};
for (const [key, value] of Object.entries(simulated)) {
  if (value !== 'none') warn(`${key}=${value}: dry-run calls will fail on purpose`);
}
if (config.DRY_RUN_RECORD_PATH) ok(`dry-run calls are recorded to ${config.DRY_RUN_RECORD_PATH}`);

const db = createDb(config.DATABASE_URL);
const redis = new Redis(config.REDIS_URL, { enableOfflineQueue: false });
redis.on('error', () => {}); // reported by checkRedis

try {
  await checkPostgresSetup(db, config);
  try {
    await checkRedis(redis, config.REDIS_URL);
    const info = await redis.info('server');
    const version = /redis_version:(\S+)/.exec(info)?.[1] ?? 'unknown version';
    ok(`Redis ${version} at ${describeTarget(config.REDIS_URL)}`);
  } catch (err) {
    fail((err as Error).message);
  }
} finally {
  redis.disconnect();
  await db.$disconnect();
}

console.log(failed ? '\nSome checks failed; see the hints above.' : '\nAll checks passed.');
process.exit(failed ? 1 : 0);

async function checkPostgresSetup(db: Db, config: Config) {
  try {
    await checkPostgres(db, config.DATABASE_URL);
    const [row] = await db.$queryRaw<{ server_version: string }[]>`SHOW server_version`;
    ok(`PostgreSQL ${row?.server_version ?? ''} at ${describeTarget(config.DATABASE_URL)}`);
  } catch (err) {
    fail((err as Error).message);
    return;
  }

  // Migrations: every directory under prisma/migrations must be applied.
  const expected = readdirSync('prisma/migrations', { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  let applied: string[];
  try {
    const rows = await db.$queryRaw<{ migration_name: string }[]>`
      SELECT migration_name FROM _prisma_migrations
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
    applied = rows.map((r) => r.migration_name);
  } catch (err) {
    fail(postgresError(err, config.DATABASE_URL).message);
    return;
  }
  const pending = expected.filter((name) => !applied.includes(name));
  if (pending.length === 0) ok(`${expected.length} migrations applied`);
  else {
    fail(
      `${pending.length} pending migration(s): ${pending.join(', ')}\n` +
        'Hint: run `npm run db:setup` (or `npm run db:deploy`).',
    );
    return;
  }

  // Seed: the worker refuses to start without the templates and sequences it refers to.
  const problems = await findMissingWorkerData(db, loadContactConfig(config.CONTACT_CONFIG_PATH));
  if (problems.length === 0) ok('templates and follow-up sequences are seeded');
  else {
    fail(
      `${config.CONTACT_CONFIG_PATH} needs data the database lacks:\n- ${problems.join('\n- ')}\n` +
        'Hint: run `npm run db:seed`.',
    );
  }
}
