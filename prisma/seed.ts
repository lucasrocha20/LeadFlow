// Default message templates and follow-up sequences (see prisma/defaults.ts). Creates missing
// ones only, so edits made in the database are kept.
// Run with `npm run db:seed` (also runs after `prisma migrate reset`).
import 'dotenv/config';
import { createDb } from '../src/db.js';
import { seedDefaults } from './defaults.js';

const url = process.env['DATABASE_URL'];
if (!url) throw new Error('DATABASE_URL is not set');
const db = createDb(url);
try {
  const r = await seedDefaults(db);
  console.log(`Templates: ${r.templatesCreated} created, ${r.templatesPresent} already present`);
  console.log(`Sequences: ${r.sequencesCreated} created, ${r.sequencesPresent} already present`);
} finally {
  await db.$disconnect();
}
