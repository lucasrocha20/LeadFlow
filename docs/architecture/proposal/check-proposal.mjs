// Phase 1 feasibility check for the workflow engine schema proposal. Applies generated.sql
// and extras.sql in a throwaway schema of the *_test database, exercises the core queries
// (idempotent creation, concurrent claims, fencing, lease expiry, transition triggers,
// singleton runs, outbox batches, cascade) and drops the schema.
//
//   node --env-file=.env docs/architecture/proposal/check-proposal.mjs
//
// generated.sql is `prisma migrate diff` from prisma/schema.prisma to that schema plus
// engine.prisma; extras.sql is the hand-written part.
import fs from 'node:fs';
import path from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import pg from 'pg';
const dir = path.dirname(fileURLToPath(import.meta.url));
const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is not set');
if (!/_test(\?|$)/.test(new URL(url).pathname + '?')) throw new Error('not a *_test database');
const schema = `wf_phase1_${Date.now()}`;
const opts = { connectionString: url, options: `-c search_path=${schema}` };
const admin = new pg.Client({ connectionString: url });
await admin.connect();
await admin.query(`CREATE SCHEMA ${schema}`);
const a = new pg.Client(opts),
  b = new pg.Client(opts);
await a.connect();
await b.connect();
const results = [];
const check = (name, ok, detail = '') => {
  results.push([ok ? 'PASS' : 'FAIL', name, detail]);
};
const rejects = async (client, sql, params) => {
  try {
    await client.query(sql, params);
    return null;
  } catch (e) {
    return e.message;
  }
};
try {
  await a.query(fs.readFileSync(`${dir}/generated.sql`, 'utf8'));
  await a.query(fs.readFileSync(`${dir}/extras.sql`, 'utf8'));
  check('DDL applies (generated + hand-written)', true);

  // 1. Idempotent creation.
  const create = `INSERT INTO "WorkflowRun" (id, type, version, "idempotencyKey", input)
    VALUES (gen_random_uuid(), 'lead-intake', 1, $1, '{}') ON CONFLICT (type, "idempotencyKey") DO NOTHING RETURNING id`;
  const r1 = await a.query(create, ['captured:evt-1']);
  const r2 = await a.query(create, ['captured:evt-1']);
  check('duplicate start is a no-op', r1.rowCount === 1 && r2.rowCount === 0);
  const runId = r1.rows[0].id;
  for (const key of ['s1', 's2', 's3']) {
    await a.query(
      `INSERT INTO "WorkflowStep" (id, "runId", key, handler, input, "maxAttempts")
      VALUES (gen_random_uuid(), $1, $2, 'h', '{}', 3) ON CONFLICT ("runId", key) DO NOTHING`,
      [runId, key],
    );
  }
  const dup = await a.query(
    `INSERT INTO "WorkflowStep" (id, "runId", key, handler, input, "maxAttempts")
      VALUES (gen_random_uuid(), $1, 's1', 'h', '{}', 3) ON CONFLICT ("runId", key) DO NOTHING`,
    [runId],
  );
  check('duplicate step registration is a no-op', dup.rowCount === 0);

  // 2. Concurrent claims with SKIP LOCKED: two open transactions get disjoint steps.
  const claim = `WITH due AS (
      SELECT s.id FROM "WorkflowStep" s JOIN "WorkflowRun" r ON r.id = s."runId"
      WHERE s.state = 'pending' AND s."availableAt" <= clock_timestamp() AND r.state = 'running'
      ORDER BY s."availableAt", s.id LIMIT $2 FOR UPDATE OF s SKIP LOCKED),
    claimed AS (
      UPDATE "WorkflowStep" s SET state = 'leased', "leaseOwner" = $1,
        "leaseVersion" = s."leaseVersion" + 1, attempts = s.attempts + 1,
        "leaseExpiresAt" = clock_timestamp() + make_interval(secs => $3), "updatedAt" = clock_timestamp()
      FROM due WHERE s.id = due.id
      RETURNING s.id, s."runId", s."leaseVersion", s.attempts)
    INSERT INTO "StepAttempt" (id, "stepId", "runId", number, "workerId", "leaseVersion")
      SELECT gen_random_uuid(), id, "runId", attempts, $1, "leaseVersion" FROM claimed
    RETURNING "stepId" AS id, "leaseVersion"`;
  await a.query('BEGIN');
  await b.query('BEGIN');
  const ca = await a.query(claim, ['worker-a', 2, 30]);
  const cb = await b.query(claim, ['worker-b', 2, 30]);
  await a.query('COMMIT');
  await b.query('COMMIT');
  const ids = [...ca.rows, ...cb.rows].map((r) => r.id);
  check(
    'concurrent claimers get disjoint steps',
    ca.rowCount === 2 && cb.rowCount === 1 && new Set(ids).size === 3,
    `a=${ca.rowCount} b=${cb.rowCount}`,
  );
  const again = await a.query(claim, ['worker-c', 10, 30]);
  check('leased steps are not claimable', again.rowCount === 0);

  // 3. Fencing: completion only with the current lease version.
  const complete = `UPDATE "WorkflowStep" SET state = 'completed', "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
      "finishedAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
    WHERE id = $1 AND state = 'leased' AND "leaseVersion" = $2 RETURNING id`;
  const [x, y] = ca.rows;
  check(
    'stale lease version cannot complete',
    (await a.query(complete, [x.id, x.leaseVersion - 1])).rowCount === 0,
  );
  check(
    'current lease version completes',
    (await a.query(complete, [x.id, x.leaseVersion])).rowCount === 1,
  );

  // 4. Lease expiry and reassignment: the old holder is fenced out.
  await a.query(
    `UPDATE "WorkflowStep" SET "leaseExpiresAt" = clock_timestamp() - interval '1 second' WHERE id = $1`,
    [y.id],
  );
  const reap = await a.query(`WITH expired AS (
      SELECT id FROM "WorkflowStep" WHERE state = 'leased' AND "leaseExpiresAt" < clock_timestamp()
      FOR UPDATE SKIP LOCKED)
    UPDATE "WorkflowStep" s SET state = 'pending', failures = s.failures + 1, "leaseOwner" = NULL,
      "leaseExpiresAt" = NULL, "availableAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
    FROM expired WHERE s.id = expired.id RETURNING s.id`);
  await a.query(
    `UPDATE "StepAttempt" SET outcome = 'lease_expired', "finishedAt" = clock_timestamp()
    WHERE "stepId" = $1 AND outcome = 'running'`,
    [y.id],
  );
  check('expired lease is reaped back to pending', reap.rowCount === 1 && reap.rows[0].id === y.id);
  const reclaimed = await b.query(claim, ['worker-b', 1, 30]);
  check(
    'another worker reclaims with a new lease version',
    reclaimed.rowCount === 1 && reclaimed.rows[0].leaseVersion === y.leaseVersion + 1,
  );
  check(
    'the expired holder can no longer complete',
    (await a.query(complete, [y.id, y.leaseVersion])).rowCount === 0,
  );
  const attempts = await a.query(
    `SELECT number, outcome FROM "StepAttempt" WHERE "stepId" = $1 ORDER BY number`,
    [y.id],
  );
  check(
    'attempt history keeps both attempts',
    JSON.stringify(attempts.rows) ===
      JSON.stringify([
        { number: 1, outcome: 'lease_expired' },
        { number: 2, outcome: 'running' },
      ]),
  );

  // 5. Database-level transition rules.
  const back = await rejects(
    a,
    `UPDATE "WorkflowStep" SET state = 'pending', "finishedAt" = NULL WHERE id = $1`,
    [x.id],
  );
  check(
    'trigger rejects completed -> pending',
    /invalid workflow step transition completed -> pending/.test(back ?? ''),
    back ?? 'no error',
  );
  const touch = await rejects(a, `UPDATE "WorkflowStep" SET output = '{"x":1}' WHERE id = $1`, [
    x.id,
  ]);
  check(
    'completed steps are immutable',
    /completed -> completed/.test(touch ?? ''),
    touch ?? 'no error',
  );
  const fresh = await a.query(
    `INSERT INTO "WorkflowStep" (id, "runId", key, handler, input, "maxAttempts")
      VALUES (gen_random_uuid(), $1, 's4', 'h', '{}', 3) RETURNING id`,
    [runId],
  );
  const skip = await rejects(
    a,
    `UPDATE "WorkflowStep" SET state = 'completed', "finishedAt" = now() WHERE id = $1`,
    [fresh.rows[0].id],
  );
  check(
    'trigger rejects pending -> completed (no claim)',
    /pending -> completed/.test(skip ?? ''),
    skip ?? 'no error',
  );
  const lease = await rejects(a, `UPDATE "WorkflowStep" SET "leaseOwner" = NULL WHERE id = $1`, [
    reclaimed.rows[0].id,
  ]);
  check(
    'CHECK: a leased step must have an owner and expiry',
    /WorkflowStep_lease_iff_leased/.test(lease ?? ''),
    lease ?? 'no error',
  );
  await a.query(
    `UPDATE "WorkflowRun" SET state = 'completed', "finishedAt" = now() WHERE id = $1`,
    [runId],
  );
  const reopen = await rejects(
    a,
    `UPDATE "WorkflowRun" SET state = 'running', "finishedAt" = NULL WHERE id = $1`,
    [runId],
  );
  check(
    'trigger rejects completed run -> running',
    /completed -> running/.test(reopen ?? ''),
    reopen ?? 'no error',
  );
  const hist = await rejects(
    a,
    `UPDATE "StepAttempt" SET error = 'x' WHERE "stepId" = $1 AND number = 1`,
    [y.id],
  );
  check('finished attempts are immutable', /immutable/.test(hist ?? ''), hist ?? 'no error');

  // 6. Singleton runs: one non-terminal run per key.
  const single = `INSERT INTO "WorkflowRun" (id, type, version, "idempotencyKey", "singletonKey", input)
    VALUES (gen_random_uuid(), 'crm-sync', 1, $1, 'lead-1', '{}') RETURNING id`;
  const s1 = await a.query(single, ['k1']);
  const s2 = await rejects(a, single, ['k2']);
  check(
    'second active singleton run is rejected',
    /WorkflowRun_singleton_active/.test(s2 ?? ''),
    s2 ?? 'no error',
  );
  await a.query(
    `UPDATE "WorkflowRun" SET state = 'completed', "finishedAt" = now() WHERE id = $1`,
    [s1.rows[0].id],
  );
  check(
    'a new singleton run is allowed after the previous one finished',
    (await a.query(single, ['k3'])).rowCount === 1,
  );

  // 7. Outbox: concurrent dispatchers take disjoint rows, in id order.
  for (let i = 0; i < 4; i++) {
    await a.query(
      `INSERT INTO "OutboxMessage" ("runId", topic, "messageKey", payload) VALUES ($1, 'step.ready', $2, '{}')`,
      [runId, `m${i}`],
    );
  }
  const take = `SELECT id FROM "OutboxMessage" WHERE "dispatchedAt" IS NULL AND "availableAt" <= clock_timestamp()
    ORDER BY id LIMIT 2 FOR UPDATE SKIP LOCKED`;
  await a.query('BEGIN');
  await b.query('BEGIN');
  const oa = await a.query(take);
  const ob = await b.query(take);
  await a.query('ROLLBACK');
  await b.query('ROLLBACK');
  const oids = [...oa.rows, ...ob.rows].map((r) => r.id);
  check('outbox dispatchers take disjoint batches', new Set(oids).size === 4);
  const dupKey = await rejects(
    a,
    `INSERT INTO "OutboxMessage" (topic, "messageKey", payload) VALUES ('step.ready', 'm0', '{}')`,
  );
  check('outbox message keys are unique', /messageKey/.test(dupKey ?? ''), dupKey ?? 'no error');

  // 8. Erasure: deleting a run removes its steps, attempts and outbox rows.
  await a.query(`DELETE FROM "WorkflowRun" WHERE id = $1`, [runId]);
  const left =
    await a.query(`SELECT (SELECT count(*) FROM "WorkflowStep") + (SELECT count(*) FROM "StepAttempt")
    + (SELECT count(*) FROM "OutboxMessage") AS n`);
  check(
    'deleting a run cascades to steps, attempts and outbox',
    left.rows[0].n === '0',
    `left=${left.rows[0].n}`,
  );
} catch (e) {
  check('unexpected error', false, e.message);
} finally {
  await a.end();
  await b.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  const gone = await admin.query(`SELECT count(*) FROM pg_namespace WHERE nspname = $1`, [schema]);
  await admin.end();
  for (const r of results) console.log(r.join('  '));
  console.log(`schema dropped: ${gone.rows[0].count === '0'}`);
  process.exitCode = results.every((r) => r[0] === 'PASS') ? 0 : 1;
}
