// Applies the committed migrations without Prisma's schema engine: `npm run db:migrate:apply`
// (also part of `npm run db:setup`). Equivalent to `prisma migrate deploy` and compatible with
// it; see src/migrations.ts and docs/meridian/OFFLINE_INSTALL.md.
import { MigrationError, applyMigrations } from '../src/migrations.js';
import { describeTarget } from '../src/startup.js';

const url = process.env['DATABASE_URL'];
if (!url) {
  console.error('DATABASE_URL is not set (see .env.example).');
  process.exit(1);
}

try {
  const result = await applyMigrations(url, { log: (m) => console.log(`  ${m}`) });
  console.log(
    `Migrations at ${describeTarget(url)}: ${result.applied.length} applied, ` +
      `${result.alreadyApplied.length} already applied.`,
  );
  if (result.modified.length > 0) {
    console.warn(
      `Warning: changed since they were applied: ${result.modified.join(', ')}. ` +
        'Applied migrations must not be edited; create a new migration instead.',
    );
  }
} catch (err) {
  console.error(err instanceof MigrationError ? err.message : err);
  process.exit(1);
}
