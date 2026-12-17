// The integration/E2E projects must run the code under test against the test services only:
// vitest.config.ts maps TEST_DATABASE_URL/TEST_REDIS_URL onto DATABASE_URL/REDIS_URL, and the
// global setup (test/setup/services.ts) has already refused anything but a *_test database.
import { describe, expect, it } from 'vitest';
import { createDb } from '../../src/db.js';

describe('test isolation', () => {
  it('points DATABASE_URL and REDIS_URL at the test services', () => {
    expect(process.env['DATABASE_URL']).toBe(process.env['TEST_DATABASE_URL']);
    expect(process.env['REDIS_URL']).toBe(process.env['TEST_REDIS_URL']);
  });

  it('is connected to a database whose name ends in _test, migrated and seeded', async () => {
    const db = createDb(process.env['DATABASE_URL']!);
    try {
      const [row] = await db.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
      expect(row?.name).toMatch(/_test$/);
      expect(await db.template.count()).toBeGreaterThan(0);
      expect(await db.sequence.count()).toBeGreaterThan(0);
    } finally {
      await db.$disconnect();
    }
  });
});
