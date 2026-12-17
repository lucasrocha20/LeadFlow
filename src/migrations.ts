// Applies the committed Prisma migrations (`prisma/migrations/*/migration.sql`) with the `pg`
// driver, without Prisma's schema engine. Prisma 7's `migrate` commands need that native binary,
// which is downloaded from binaries.prisma.sh rather than npm, so they can't run on a machine
// that only has an npm mirror (docs/meridian/OFFLINE_INSTALL.md).
//
// The bookkeeping is Prisma's own, so the two stay interchangeable: the same
// `_prisma_migrations` table, the same checksum (SHA-256 of `migration.sql`) and the same
// advisory lock, so `prisma migrate status` / `deploy` see these migrations as applied, and
// this runner never races a concurrent `prisma migrate deploy`.
//
// Unlike `prisma migrate deploy`, each migration runs in its own transaction, so a failing one
// leaves nothing behind (no half-applied script, no row) and can simply be fixed and re-run.
// (`ALTER TYPE … ADD VALUE` is allowed in a transaction since PostgreSQL 12, as long as the new
// value isn't used in the same one; enum additions get their own migration, see CLAUDE.md.)
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';

/** The lock `prisma migrate` takes (pg_advisory_lock(72707369) in its schema engine). */
export const PRISMA_MIGRATE_LOCK_ID = 72707369;

/** Prisma's `_prisma_migrations` table, as `prisma migrate deploy` creates it. */
const CREATE_MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
  "id"                  VARCHAR(36) PRIMARY KEY NOT NULL,
  "checksum"            VARCHAR(64) NOT NULL,
  "finished_at"         TIMESTAMPTZ,
  "migration_name"      VARCHAR(255) NOT NULL,
  "logs"                TEXT,
  "rolled_back_at"      TIMESTAMPTZ,
  "started_at"          TIMESTAMPTZ NOT NULL DEFAULT now(),
  "applied_steps_count" INTEGER NOT NULL DEFAULT 0
)`;

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
  /** Applied migrations whose file changed since (Prisma's checksum warning). */
  modified: string[];
}

export class MigrationError extends Error {
  override name = 'MigrationError';
}

/** The migration directories, in order, with Prisma's checksum of each script. */
export async function readMigrations(dir = 'prisma/migrations'): Promise<MigrationFile[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const names = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    let sql: string;
    try {
      sql = await readFile(join(dir, name, 'migration.sql'), 'utf8');
    } catch {
      continue; // not a migration directory
    }
    files.push({ name, sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  return files;
}

/**
 * Applies every migration not yet recorded as finished. Idempotent: a second run applies
 * nothing. Refuses to run past a migration that `prisma migrate` recorded as failed.
 */
export async function applyMigrations(
  databaseUrl: string,
  {
    dir = 'prisma/migrations',
    log = () => {},
  }: { dir?: string; log?: (message: string) => void } = {},
): Promise<MigrationResult> {
  const migrations = await readMigrations(dir);
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const result: MigrationResult = { applied: [], alreadyApplied: [], modified: [] };
  try {
    await client.query('SELECT pg_advisory_lock($1)', [PRISMA_MIGRATE_LOCK_ID]);
    try {
      await client.query(CREATE_MIGRATIONS_TABLE);
      const { rows } = await client.query<{
        migration_name: string;
        checksum: string;
        finished_at: Date | null;
        rolled_back_at: Date | null;
      }>('SELECT migration_name, checksum, finished_at, rolled_back_at FROM "_prisma_migrations"');

      const failed = rows.filter((r) => !r.finished_at && !r.rolled_back_at);
      if (failed.length > 0) {
        throw new MigrationError(
          `Migration(s) recorded as failed: ${failed.map((r) => r.migration_name).join(', ')}. ` +
            'Resolve them first (see `prisma migrate resolve`), then run this again.',
        );
      }

      for (const migration of migrations) {
        const done = rows.find(
          (r) => r.migration_name === migration.name && r.finished_at && !r.rolled_back_at,
        );
        if (done) {
          result.alreadyApplied.push(migration.name);
          if (done.checksum !== migration.checksum) result.modified.push(migration.name);
          continue;
        }
        log(`applying ${migration.name}`);
        try {
          await client.query('BEGIN');
          const id = randomUUID();
          await client.query(
            `INSERT INTO "_prisma_migrations" (id, checksum, migration_name, started_at)
             VALUES ($1, $2, $3, now())`,
            [id, migration.checksum, migration.name],
          );
          await client.query(migration.sql);
          await client.query(
            `UPDATE "_prisma_migrations" SET finished_at = now(), applied_steps_count = 1
             WHERE id = $1`,
            [id],
          );
          await client.query('COMMIT');
          result.applied.push(migration.name);
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw new MigrationError(
            `Migration ${migration.name} failed and was rolled back: ${(err as Error).message}`,
          );
        }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [PRISMA_MIGRATE_LOCK_ID]);
    }
  } finally {
    await client.end();
  }
  return result;
}
