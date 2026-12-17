// Generates the Prisma Client (`npm run db:generate`, and `postinstall`).
//
// The client is committed in src/generated/prisma. It is plain TypeScript: no engine, no paths,
// no platform-specific content, and byte-identical whenever it's regenerated (the app talks to
// PostgreSQL through the pure-JS `pg` adapter). Committing it lets LeadFlow install where
// `prisma generate` can't run: the Prisma 7 CLI downloads its native schema engine from
// binaries.prisma.sh before generating, and that host isn't on any npm mirror
// (docs/meridian/OFFLINE_INSTALL.md).
//
// So this script:
//   1. runs `prisma generate`; on success it records what the client was generated from
//      (stamp.json: Prisma version + SHA-256 of prisma/schema.prisma);
//   2. if generation can't run, it checks that the committed client was generated from the
//      current schema with the installed Prisma version, says so explicitly, and continues;
//   3. if the committed client is missing or out of date, it fails.
// Nothing is skipped silently. CI regenerates and fails if the committed client differs.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const SCHEMA = 'prisma/schema.prisma';
const CLIENT_DIR = 'src/generated/prisma';
const STAMP = `${CLIENT_DIR}/stamp.json`;
const DOC = 'docs/meridian/OFFLINE_INSTALL.md';

const require = createRequire(import.meta.url);
const prismaVersion = require('prisma/package.json').version;
const expected = {
  prisma: prismaVersion,
  schemaSha256: createHash('sha256').update(readFileSync(SCHEMA)).digest('hex'),
};

const run = spawnSync(process.execPath, [require.resolve('prisma/build/index.js'), 'generate'], {
  stdio: 'inherit',
  env: { CHECKPOINT_DISABLE: '1', ...process.env },
});

if (run.status === 0) {
  writeFileSync(STAMP, `${JSON.stringify(expected, null, 2)}\n`);
  process.exit(0);
}

let stamp = null;
try {
  stamp = JSON.parse(readFileSync(STAMP, 'utf8'));
} catch {
  // missing or unreadable: handled below
}
const current =
  existsSync(`${CLIENT_DIR}/client.ts`) &&
  stamp?.prisma === expected.prisma &&
  stamp?.schemaSha256 === expected.schemaSha256;

if (current) {
  console.warn(
    [
      '',
      `prisma generate could not run (Prisma ${prismaVersion} needs its schema engine, downloaded`,
      'from binaries.prisma.sh, which is unreachable here). The committed client in',
      `${CLIENT_DIR} was generated from this exact ${SCHEMA} (sha256 ${expected.schemaSha256.slice(0, 12)}…)`,
      `with Prisma ${prismaVersion}, so it is up to date and is used as is. See ${DOC}.`,
      '',
    ].join('\n'),
  );
  process.exit(0);
}

console.error(
  [
    '',
    `prisma generate failed, and the committed client in ${CLIENT_DIR} does not match`,
    `${SCHEMA} and Prisma ${prismaVersion} (stamp: ${stamp ? JSON.stringify(stamp) : 'missing'}).`,
    'Regenerate it where the Prisma schema engine is available (`npm run db:generate`) and commit',
    `the result. See ${DOC}.`,
    '',
  ].join('\n'),
);
process.exit(1);
