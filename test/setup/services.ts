// Vitest global setup for the integration and E2E projects (see vitest.config.ts). Runs once
// before any test file:
//   1. refuses anything but a dedicated test database and Redis database (./guard.ts);
//   2. checks both are reachable, with the same actionable messages as the app's startup;
//   3. applies the migrations and seeds the default templates/sequences, so the tests never
//      depend on whatever state a development database happens to be in.
// Each test file still creates and deletes its own rows and Redis keys.
import { execFileSync } from 'node:child_process';
import { Redis } from 'ioredis';
import { seedDefaults } from '../../prisma/defaults.js';
import { createDb } from '../../src/db.js';
import { checkPostgres, checkRedis } from '../../src/startup.js';
import { resolveTestTargets } from './guard.js';

export default async function setup() {
  const { testDatabaseUrl, testRedisUrl } = resolveTestTargets(process.env);

  const db = createDb(testDatabaseUrl);
  const redis = new Redis(testRedisUrl, { enableOfflineQueue: false });
  redis.on('error', () => {}); // reported by checkRedis
  try {
    const checks = await Promise.allSettled([
      checkPostgres(db, testDatabaseUrl, 10_000, 'TEST_DATABASE_URL'),
      checkRedis(redis, testRedisUrl, 10_000, 'TEST_REDIS_URL'),
    ]);
    const failures = checks.flatMap((c) =>
      c.status === 'rejected' ? [(c.reason as Error).message] : [],
    );
    if (failures.length > 0) {
      throw new Error(`Test services are not ready:\n\n${failures.join('\n\n')}`);
    }

    // Safe to run unattended: the guard above only lets a *_test database through.
    try {
      execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
        env: { ...process.env, DATABASE_URL: testDatabaseUrl, CHECKPOINT_DISABLE: '1' },
        stdio: 'pipe',
      });
    } catch (err) {
      const output = (err as { stdout?: Buffer; stderr?: Buffer }).stderr?.toString() ?? '';
      throw new Error(`Applying migrations to the test database failed:\n${output}`, {
        cause: err,
      });
    }
    await seedDefaults(db);
  } finally {
    redis.disconnect();
    await db.$disconnect();
  }
}
