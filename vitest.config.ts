import { configDefaults, defineConfig } from 'vitest/config';

// Three test categories (docs/meridian/TESTING.md):
//   unit         test/*.test.ts       no services, no network; runs anywhere
//   integration  test/db/*.test.ts    real Postgres and Redis (TEST_DATABASE_URL, TEST_REDIS_URL)
//   e2e          test/e2e/*.test.ts   the real API + worker pipeline on Postgres and Redis
// Integration and E2E share a global setup that refuses non-test databases, then migrates and
// seeds the test database. Inside those projects the app's DATABASE_URL/REDIS_URL are the test
// ones, so code under test can never reach the development database.
const serviceEnv = {
  ...(process.env['TEST_DATABASE_URL'] && { DATABASE_URL: process.env['TEST_DATABASE_URL'] }),
  ...(process.env['TEST_REDIS_URL'] && { REDIS_URL: process.env['TEST_REDIS_URL'] }),
};

const serviceProject = (name: string, include: string[], testTimeout: number) => ({
  extends: true as const,
  test: {
    name,
    include,
    exclude: [...configDefaults.exclude, 'test/db/support.ts'],
    globalSetup: ['test/setup/services.ts'],
    env: serviceEnv,
    // Files share one database and Redis; run them one at a time.
    fileParallelism: false,
    testTimeout,
  },
});

export default defineConfig({
  test: {
    environment: 'node',
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['test/*.test.ts'],
          // Unit tests must not see service URLs from the shell or .env.
          env: { DATABASE_URL: '', REDIS_URL: '' },
        },
      },
      serviceProject('integration', ['test/db/*.test.ts'], 20_000),
      serviceProject('e2e', ['test/e2e/*.test.ts'], 60_000),
    ],
  },
});
