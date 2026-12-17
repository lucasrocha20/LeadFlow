// The engine-free migration runner (src/migrations.ts) against the real PostgreSQL test
// database. Each case runs in a throwaway schema (search_path), so it never touches the tables
// the other tests use. See docs/meridian/OFFLINE_INSTALL.md.
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { MigrationError, applyMigrations, readMigrations } from '../../src/migrations.js';

const databaseUrl = process.env['DATABASE_URL']!;
const schemas: string[] = [];
const dirs: string[] = [];

/** A connection URL whose search_path is a new, empty schema. */
async function freshSchema() {
  const schema = `migtest_${randomUUID().slice(0, 8)}`;
  schemas.push(schema);
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await admin.end();
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return { schema, url: url.toString() };
}

async function query<T extends pg.QueryResultRow>(url: string, sql: string) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(sql)).rows;
  } finally {
    await client.end();
  }
}

/** A copy of the real migrations directory, to alter. */
async function migrationsCopy() {
  const dir = await mkdtemp(join(tmpdir(), 'leadflow-migrations-'));
  dirs.push(dir);
  await cp('prisma/migrations', dir, { recursive: true });
  return dir;
}

afterAll(async () => {
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  for (const schema of schemas) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.end();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

describe('applyMigrations (engine-free runner)', () => {
  it('applies every migration to an empty schema, then nothing on a second run', async () => {
    const { url } = await freshSchema();
    const migrations = await readMigrations();
    expect(migrations.length).toBeGreaterThan(0);

    const first = await applyMigrations(url);
    expect(first.applied).toEqual(migrations.map((m) => m.name));
    expect(first.alreadyApplied).toEqual([]);

    const second = await applyMigrations(url);
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual(migrations.map((m) => m.name));

    // The application's tables exist in that schema.
    const tables = await query<{ table_name: string }>(
      url,
      `SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()`,
    );
    expect(tables.map((t) => t.table_name)).toEqual(
      expect.arrayContaining(['Lead', 'LeadEvent', 'Enrollment', '_prisma_migrations']),
    );
  });

  it("records Prisma's bookkeeping: SHA-256 checksums, finished rows, one step each", async () => {
    const { url } = await freshSchema();
    await applyMigrations(url);
    const rows = await query<{
      migration_name: string;
      checksum: string;
      finished_at: Date | null;
      applied_steps_count: number;
    }>(url, 'SELECT * FROM "_prisma_migrations" ORDER BY migration_name');
    const migrations = await readMigrations();
    expect(rows.map((r) => r.migration_name)).toEqual(migrations.map((m) => m.name));
    for (const [i, row] of rows.entries()) {
      const sha = createHash('sha256').update(migrations[i]!.sql).digest('hex');
      expect(row.checksum).toBe(sha);
      expect(row.finished_at).not.toBeNull();
      expect(row.applied_steps_count).toBe(1);
    }
  });

  it('warns about an applied migration that was edited afterwards', async () => {
    const { url } = await freshSchema();
    const dir = await migrationsCopy();
    await applyMigrations(url, { dir });
    const [first] = await readMigrations(dir);
    await appendFile(join(dir, first!.name, 'migration.sql'), '\n-- edited later\n');
    const result = await applyMigrations(url, { dir });
    expect(result.applied).toEqual([]);
    expect(result.modified).toEqual([first!.name]);
  });

  it('rolls back a failing migration completely and records nothing for it', async () => {
    const { url } = await freshSchema();
    const dir = await migrationsCopy();
    await applyMigrations(url, { dir });
    const name = '99990101000000_broken';
    await cp(join(dir, (await readMigrations(dir))[0]!.name), join(dir, name), {
      recursive: true,
    });
    await writeFile(
      join(dir, name, 'migration.sql'),
      'CREATE TABLE "HalfDone" (id int);\nSELECT this_is_not_valid_sql(;\n',
    );
    await expect(applyMigrations(url, { dir })).rejects.toThrow(
      new RegExp(`${name} failed and was rolled back`),
    );
    expect(
      await query(url, `SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '${name}'`),
    ).toEqual([]);
    expect(await query(url, `SELECT to_regclass('"HalfDone"') AS t`)).toEqual([{ t: null }]);
  });

  it('refuses to continue past a migration Prisma recorded as failed', async () => {
    const { url } = await freshSchema();
    await applyMigrations(url);
    await query(
      url,
      `INSERT INTO "_prisma_migrations" (id, checksum, migration_name, started_at)
       VALUES ('${randomUUID()}', 'x', '99990101000000_failed_in_prisma', now())`,
    );
    await expect(applyMigrations(url)).rejects.toBeInstanceOf(MigrationError);
    await expect(applyMigrations(url)).rejects.toThrow(/recorded as failed.*failed_in_prisma/);
  });
});
