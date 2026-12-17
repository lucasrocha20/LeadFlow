// Refuses to run integration/E2E tests anywhere but a dedicated test database. The tests write
// and delete rows and Redis keys, so pointing them at a development or production database must
// be impossible by accident. Pure: unit-tested in test/test-guard.test.ts.

export const TESTING_DOC = 'docs/meridian/TESTING.md';

export interface TestTargets {
  testDatabaseUrl: string;
  testRedisUrl: string;
}

interface Env {
  TEST_DATABASE_URL?: string;
  TEST_REDIS_URL?: string;
  DATABASE_URL?: string;
  REDIS_URL?: string;
  NODE_ENV?: string;
}

/** Postgres `host:port/db` (no credentials), or null when it isn't a postgres URL. */
function postgresTarget(url: string) {
  try {
    const u = new URL(url);
    if (!/^postgres(ql)?:$/.test(u.protocol)) return null;
    const database = decodeURIComponent(u.pathname.replace(/^\//, ''));
    return { database, id: `${u.hostname}:${u.port || '5432'}/${database}` };
  } catch {
    return null;
  }
}

/** Redis `host:port/db` (no credentials), or null when it isn't a redis URL. */
function redisTarget(url: string) {
  try {
    const u = new URL(url);
    if (!/^rediss?:$/.test(u.protocol)) return null;
    const db = Number(u.pathname.replace(/^\//, '') || '0');
    return { db, id: `${u.hostname}:${u.port || '6379'}/${db}` };
  } catch {
    return null;
  }
}

/** Checks the test targets; throws one error listing every problem. */
export function resolveTestTargets(env: Env): TestTargets {
  const problems: string[] = [];
  const dbUrl = env.TEST_DATABASE_URL || undefined;
  const redisUrl = env.TEST_REDIS_URL || undefined;

  if (env.NODE_ENV === 'production') problems.push('NODE_ENV is "production".');

  if (!dbUrl) {
    problems.push(
      'TEST_DATABASE_URL is not set. Point it at a dedicated test database, e.g. ' +
        'postgresql://leadflow:leadflow@localhost:5432/leadflow_test',
    );
  } else {
    const target = postgresTarget(dbUrl);
    if (!target) {
      problems.push('TEST_DATABASE_URL is not a postgresql:// URL.');
    } else {
      if (!/_test$/.test(target.database)) {
        problems.push(
          `TEST_DATABASE_URL points at database "${target.database}"; the test database's ` +
            'name must end in "_test" (e.g. leadflow_test).',
        );
      }
      const dev = env.DATABASE_URL ? postgresTarget(env.DATABASE_URL) : null;
      if (dev && dev.id === target.id) {
        problems.push(`TEST_DATABASE_URL and DATABASE_URL are the same database (${target.id}).`);
      }
    }
  }

  if (!redisUrl) {
    problems.push(
      'TEST_REDIS_URL is not set. Point it at a Redis database the app does not use, e.g. ' +
        'redis://localhost:6379/1',
    );
  } else {
    const target = redisTarget(redisUrl);
    if (!target) {
      problems.push('TEST_REDIS_URL is not a redis:// URL.');
    } else {
      const dev = env.REDIS_URL ? redisTarget(env.REDIS_URL) : null;
      if (dev && dev.id === target.id) {
        problems.push(
          `TEST_REDIS_URL and REDIS_URL are the same Redis database (${target.id}); use another ` +
            'database index, e.g. /1.',
        );
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Refusing to run integration/E2E tests:\n- ${problems.join('\n- ')}\nSee ${TESTING_DOC}.`,
    );
  }
  return { testDatabaseUrl: dbUrl!, testRedisUrl: redisUrl! };
}
