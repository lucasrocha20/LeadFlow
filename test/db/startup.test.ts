// Startup checks against the real Postgres and Redis (`npm run test:integration`), and
// against ports nothing listens on.
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '../../src/db.js';
import { StartupError, checkPostgres, checkRedis, postgresError } from '../../src/startup.js';

const databaseUrl = process.env['DATABASE_URL'];
const redisUrl = process.env['REDIS_URL'];

/** The same URL pointed at a port where nothing listens. */
function closedPort(url: string) {
  const u = new URL(url);
  u.port = '1';
  return u.toString();
}

describe.skipIf(!databaseUrl || !redisUrl)('startup checks (database and redis)', () => {
  const clients: { disconnect(): unknown }[] = [];
  afterAll(async () => {
    for (const client of clients) await client.disconnect();
  });

  function db(url: string) {
    const client = createDb(url);
    clients.push({ disconnect: () => client.$disconnect() });
    return client;
  }

  function redis(url: string) {
    const client = new Redis(url, { enableOfflineQueue: false });
    client.on('error', () => {});
    clients.push(client);
    return client;
  }

  it('passes against the configured services', async () => {
    await checkPostgres(db(databaseUrl!), databaseUrl!);
    await checkRedis(redis(redisUrl!), redisUrl!);
  });

  it('explains an unreachable Postgres', async () => {
    const url = closedPort(databaseUrl!);
    const failure = await checkPostgres(db(url), url).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(StartupError);
    expect((failure as Error).message).toMatch(/server not reachable[\s\S]*Is PostgreSQL running/);
  });

  it('explains a database that does not exist', async () => {
    const u = new URL(databaseUrl!);
    u.pathname = '/leadflow_missing_database_for_test';
    const failure = await checkPostgres(db(u.toString()), u.toString()).catch((e: unknown) => e);
    expect((failure as Error).message).toMatch(/does not exist[\s\S]*createdb/);
  });

  it('explains missing tables as missing migrations', async () => {
    const client = db(databaseUrl!);
    const failure = await client.$queryRaw`SELECT 1 FROM "LeadflowNoSuchTable"`.catch(
      (e: unknown) => e,
    );
    expect(postgresError(failure, databaseUrl!).message).toMatch(/npm run db:setup/);
  });

  it('explains an unreachable Redis', async () => {
    const url = closedPort(redisUrl!);
    const failure = await checkRedis(redis(url), url, 1_500).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(StartupError);
    expect((failure as Error).message).toMatch(/ECONNREFUSED[\s\S]*Is Redis running/);
  });
});
