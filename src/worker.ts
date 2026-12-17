import { Redis } from 'ioredis';
import { pino } from 'pino';
import { loadConfig } from './config.js';
import { loadContactConfig } from './contact/config.js';
import { loadCrmConfig } from './crm/config.js';
import { createDb } from './db.js';
import { installOfflineFetchGuard } from './dryRun/offline.js';
import { loggerOptions } from './logger.js';
import { startPipeline } from './pipeline.js';
import { loadScoringRules } from './qualification/rules.js';
import {
  StartupError,
  checkPostgres,
  checkRedis,
  findMissingWorkerData,
  gracefulShutdown,
  postgresError,
} from './startup.js';

// Background worker: consumes pipeline jobs. Runs as its own process, next to the API.
const config = loadConfig();
// No request may leave the machine; config validation already refused real providers.
if (config.OFFLINE_MODE) installOfflineFetchGuard();
const log = pino(loggerOptions(config) || { enabled: false });
const rules = loadScoringRules(config.SCORING_RULES_PATH);
const contactConfig = loadContactConfig(config.CONTACT_CONFIG_PATH);
const crmConfig = loadCrmConfig(config.CRM_CONFIG_PATH);
const db = createDb(config.DATABASE_URL);
// Producer connection: fail fast so the job fails and BullMQ retries it later.
const redis = new Redis(config.REDIS_URL, { enableOfflineQueue: false });
// Workers use blocking commands, which BullMQ requires to retry indefinitely.
const workerConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
// Without a listener, ioredis prints every failed reconnect to stderr. Connection errors are
// reported by the startup check below and, once running, by the pipeline's throttled logger.
for (const connection of [redis, workerConnection]) connection.on('error', () => {});

async function closeClients() {
  redis.disconnect();
  workerConnection.disconnect();
  await db.$disconnect();
}

// Fail at startup, with a message that says what to fix, instead of failing every job later.
try {
  const checks = await Promise.allSettled([
    checkPostgres(db, config.DATABASE_URL),
    checkRedis(redis, config.REDIS_URL),
  ]);
  const failures = checks.flatMap((c) => (c.status === 'rejected' ? [c.reason as Error] : []));
  if (failures.length > 0) {
    if (failures.every((f) => f instanceof StartupError)) {
      throw new StartupError(failures.map((f) => f.message).join('\n\n'));
    }
    throw failures[0];
  }

  let problems: string[];
  try {
    problems = await findMissingWorkerData(db, contactConfig);
  } catch (err) {
    throw postgresError(err, config.DATABASE_URL);
  }
  if (problems.length > 0) {
    throw new StartupError(
      `${config.CONTACT_CONFIG_PATH} refers to templates or sequences that don't match the ` +
        `database (\`npm run db:seed\` creates the defaults):\n- ${problems.join('\n- ')}`,
    );
  }
} catch (err) {
  await closeClients();
  if (err instanceof StartupError) {
    // Plain stderr, not the logger: it must be readable and flushed before exiting.
    console.error(`Worker startup failed.\n\n${err.message}`);
    process.exit(1);
  }
  throw err;
}

const pipeline = startPipeline({
  config,
  db,
  log,
  rules,
  contactConfig,
  crmConfig,
  redis,
  workerConnection,
});
const shutdown = gracefulShutdown({
  log,
  timeoutMs: config.SHUTDOWN_TIMEOUT_MS,
  close: async () => {
    await pipeline.close();
    await closeClients();
  },
});
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
