import { Redis } from 'ioredis';
import { createApi } from './api.js';
import { loadConfig } from './config.js';
import { loadContactConfig } from './contact/config.js';
import { loadCrmConfig } from './crm/config.js';
import { createDb } from './db.js';
import { installOfflineFetchGuard } from './dryRun/offline.js';
import { checkPostgres, checkRedis, gracefulShutdown } from './startup.js';

const config = loadConfig();
// No request may leave the machine; config validation already refused real providers.
if (config.OFFLINE_MODE) installOfflineFetchGuard();
const db = createDb(config.DATABASE_URL);
// Fail fast instead of buffering commands while Redis is down, so webhooks return an error
// (and the provider retries) rather than hanging.
const redis = new Redis(config.REDIS_URL, { enableOfflineQueue: false });

const api = await createApi({
  config,
  db,
  contactConfig: loadContactConfig(config.CONTACT_CONFIG_PATH),
  crmConfig: loadCrmConfig(config.CRM_CONFIG_PATH),
  redis,
});
const { app } = api;

async function closeClients() {
  redis.disconnect();
  await db.$disconnect();
}

const shutdown = gracefulShutdown({
  log: app.log,
  timeoutMs: config.SHUTDOWN_TIMEOUT_MS,
  close: async () => {
    await api.close();
    await closeClients();
  },
});
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ host: config.HOST, port: config.PORT });
  app.log.info(api.enabled, 'webhooks enabled');
} catch (err) {
  app.log.error(err);
  await api.close();
  await closeClients();
  process.exit(1);
}

// The API keeps running without Postgres or Redis (/health/ready reports 503 until they're
// back), but says up front what is wrong and how to fix it.
const checks = await Promise.allSettled([
  checkPostgres(db, config.DATABASE_URL),
  checkRedis(redis, config.REDIS_URL),
]);
for (const check of checks) {
  if (check.status === 'rejected') {
    app.log.warn((check.reason as Error).message);
  }
}
if (checks.every((c) => c.status === 'fulfilled')) app.log.info('postgres and redis reachable');
