import { describe, expect, it } from 'vitest';
import { resolveTestTargets } from './setup/guard.js';
import { withCredentials } from './fixtures/synthetic.js';

const ok = {
  TEST_DATABASE_URL: 'postgresql://leadflow@localhost:5432/leadflow_test',
  TEST_REDIS_URL: 'redis://localhost:6379/1',
  DATABASE_URL: 'postgresql://leadflow@localhost:5432/leadflow',
  REDIS_URL: 'redis://localhost:6379',
};

describe('integration/E2E test guard', () => {
  it('accepts a *_test database and a separate Redis database', () => {
    expect(resolveTestTargets(ok)).toEqual({
      testDatabaseUrl: ok.TEST_DATABASE_URL,
      testRedisUrl: ok.TEST_REDIS_URL,
    });
    // No app URLs at all (e.g. CI) is fine too.
    expect(() =>
      resolveTestTargets({ TEST_DATABASE_URL: ok.TEST_DATABASE_URL, TEST_REDIS_URL: 'redis://x' }),
    ).not.toThrow();
  });

  it('requires both test URLs, and says how to set them', () => {
    expect(() => resolveTestTargets({})).toThrow(
      /TEST_DATABASE_URL is not set[\s\S]*TEST_REDIS_URL is not set[\s\S]*TESTING\.md/,
    );
  });

  it('refuses a database whose name does not end in _test', () => {
    expect(() =>
      resolveTestTargets({ ...ok, TEST_DATABASE_URL: 'postgresql://u@localhost/leadflow' }),
    ).toThrow(/database "leadflow"[\s\S]*_test/);
    expect(() =>
      resolveTestTargets({ ...ok, TEST_DATABASE_URL: 'postgresql://u@localhost/test_leadflow' }),
    ).toThrow(/_test/);
  });

  it('refuses the same database as the app, even if it ends in _test', () => {
    expect(() =>
      resolveTestTargets({
        ...ok,
        DATABASE_URL: 'postgresql://other@localhost:5432/leadflow_test',
      }),
    ).toThrow(/same database \(localhost:5432\/leadflow_test\)/);
  });

  it('refuses the app Redis database, including the implicit /0', () => {
    expect(() => resolveTestTargets({ ...ok, TEST_REDIS_URL: 'redis://localhost:6379/0' })).toThrow(
      /same Redis database \(localhost:6379\/0\)/,
    );
    expect(() => resolveTestTargets({ ...ok, TEST_REDIS_URL: 'redis://localhost:6379' })).toThrow(
      /same Redis database/,
    );
    // Another port is another server.
    expect(() =>
      resolveTestTargets({ ...ok, TEST_REDIS_URL: 'redis://localhost:6380' }),
    ).not.toThrow();
  });

  it('refuses non-postgres/redis URLs and production', () => {
    expect(() => resolveTestTargets({ ...ok, TEST_DATABASE_URL: 'mysql://x/y_test' })).toThrow(
      /not a postgresql:\/\/ URL/,
    );
    expect(() => resolveTestTargets({ ...ok, TEST_REDIS_URL: 'http://x' })).toThrow(
      /not a redis:\/\/ URL/,
    );
    expect(() => resolveTestTargets({ ...ok, NODE_ENV: 'production' })).toThrow(/production/);
  });

  it('never echoes credentials', () => {
    const err = (() => {
      try {
        resolveTestTargets({
          ...ok,
          DATABASE_URL: withCredentials('postgresql://localhost/leadflow_test', 'u', 's3cret'),
          TEST_DATABASE_URL: withCredentials('postgresql://localhost/leadflow_test', 'u', 's3cret'),
        });
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err?.message).toBeDefined();
    expect(err?.message).not.toContain('s3cret');
  });
});
