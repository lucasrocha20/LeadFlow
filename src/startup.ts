import type { Redis } from 'ioredis';
import type { ContactConfig } from './contact/config.js';
import { followUpSequences, referencedTemplates } from './contact/config.js';
import type { Db } from './db.js';

// Startup checks shared by the API, the worker and `npm run doctor`: is each service reachable,
// and if not, a message that says which one, where, and what to do about it.

/** How long a startup check waits for Postgres or Redis before giving up. */
export const STARTUP_CHECK_TIMEOUT_MS = 10_000;

const SETUP_DOC = 'docs/meridian/NATIVE_SETUP.md';

/** A startup failure whose message is meant for the operator; printed without a stack trace. */
export class StartupError extends Error {
  override name = 'StartupError';
}

/** `host:port/db` from a connection URL, without credentials (safe to log). */
export function describeTarget(url: string): string {
  try {
    const u = new URL(url);
    const defaultPort = u.protocol.startsWith('redis') ? '6379' : '5432';
    const path = u.pathname && u.pathname !== '/' ? u.pathname : '';
    return `${u.hostname}:${u.port || defaultPort}${path}`;
  } catch {
    return '(unparseable URL)';
  }
}

type PostgresProblem =
  'unreachable' | 'auth_failed' | 'database_missing' | 'not_migrated' | 'timeout' | 'unknown';

/** Classifies a Prisma (driver adapter) error from a connection or query attempt. */
export function postgresProblem(err: unknown): PostgresProblem {
  if (err instanceof TimeoutError) return 'timeout';
  const e = err as { code?: string; meta?: { driverAdapterError?: { cause?: { kind?: string } } } };
  switch (e?.meta?.driverAdapterError?.cause?.kind) {
    case 'DatabaseNotReachable':
      return 'unreachable';
    case 'AuthenticationFailed':
      return 'auth_failed';
    case 'DatabaseDoesNotExist':
      return 'database_missing';
    case 'TableDoesNotExist':
      return 'not_migrated';
  }
  switch (e?.code) {
    case 'P1001':
      return 'unreachable';
    case 'P1000':
      return 'auth_failed';
    case 'P1003':
      return 'database_missing';
    case 'P2021':
      return 'not_migrated';
  }
  return 'unknown';
}

const postgresHints: Record<PostgresProblem, string> = {
  unreachable: 'Is PostgreSQL running and listening on that host and port?',
  auth_failed: 'Check the user name and password in DATABASE_URL.',
  database_missing: 'Create the database (e.g. `createdb -O <user> <name>`).',
  not_migrated: 'Apply the migrations: `npm run db:setup` (or `npm run db:deploy`).',
  timeout: 'The server did not answer in time; check the host, port and firewall.',
  unknown: 'See the error above.',
};

/** Fails with a StartupError when the database can't be queried. */
export async function checkPostgres(
  db: Db,
  databaseUrl: string,
  timeoutMs = STARTUP_CHECK_TIMEOUT_MS,
  /** The setting the URL came from, named in the message. */
  label = 'DATABASE_URL',
): Promise<void> {
  try {
    await withTimeout(db.$queryRaw`SELECT 1`, timeoutMs);
  } catch (err) {
    throw postgresError(err, databaseUrl, label);
  }
}

/** A StartupError describing a database failure, for checks that run their own queries. */
export function postgresError(
  err: unknown,
  databaseUrl: string,
  label = 'DATABASE_URL',
): StartupError {
  const problem = postgresProblem(err);
  return new StartupError(
    `PostgreSQL check failed for ${describeTarget(databaseUrl)} (${label}): ` +
      `${postgresDetail(err, problem)}\n` +
      `Hint: ${postgresHints[problem]} See ${SETUP_DOC}.`,
  );
}

function postgresDetail(err: unknown, problem: PostgresProblem): string {
  if (problem === 'timeout') return 'timed out';
  if (problem === 'unreachable') return 'server not reachable';
  const e = err as { meta?: { driverAdapterError?: { cause?: { originalMessage?: string } } } };
  return e?.meta?.driverAdapterError?.cause?.originalMessage ?? lastLine(err);
}

/**
 * Waits for the Redis connection to be ready (it connects on its own in the background) and
 * pings it. Works with `enableOfflineQueue: false`, which rejects commands sent before that.
 */
export async function checkRedis(
  redis: Redis,
  redisUrl: string,
  timeoutMs = STARTUP_CHECK_TIMEOUT_MS,
  /** The setting the URL came from, named in the message. */
  label = 'REDIS_URL',
): Promise<void> {
  let lastError: Error | undefined;
  const onError = (err: Error) => (lastError = err);
  redis.on('error', onError);
  try {
    if (redis.status !== 'ready') {
      await withTimeout(
        new Promise<void>((resolve) => redis.once('ready', () => resolve())),
        timeoutMs,
      );
    }
    await withTimeout(redis.ping(), timeoutMs);
  } catch (err) {
    const cause = lastError ?? err;
    throw new StartupError(
      `Redis check failed for ${describeTarget(redisUrl)} (${label}): ` +
        `${err instanceof TimeoutError && !lastError ? 'timed out' : lastLine(cause)}\n` +
        `Hint: ${redisHint(cause)} See ${SETUP_DOC}.`,
    );
  } finally {
    redis.off('error', onError);
  }
}

function redisHint(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/ENOTFOUND|EAI_AGAIN/.test(message)) return 'The host name in REDIS_URL does not resolve.';
  if (/NOAUTH|WRONGPASS|invalid password/i.test(message)) {
    return 'Check the password in REDIS_URL (it goes between `redis://:` and `@host:port`).';
  }
  return 'Is Redis running and listening on that host and port?';
}

/**
 * The worker needs every template and sequence that the contact config refers to; they are
 * created by `npm run db:seed`. Returns one line per problem (empty when all is well).
 */
export async function findMissingWorkerData(db: Db, contactConfig: ContactConfig) {
  const expected = referencedTemplates(contactConfig);
  const found = await db.template.findMany({ where: { name: { in: [...expected.keys()] } } });
  const problems = [...expected].flatMap(([name, channel]) => {
    const template = found.find((t) => t.name === name);
    if (!template) return [`missing template "${name}"`];
    if (template.channel !== channel) return [`template "${name}" is not a ${channel} template`];
    return [];
  });
  const sequenceNames = [...new Set(Object.values(followUpSequences(contactConfig)))];
  const foundSequences = await db.sequence.findMany({ where: { name: { in: sequenceNames } } });
  for (const name of sequenceNames) {
    if (!foundSequences.some((s) => s.name === name)) problems.push(`missing sequence "${name}"`);
  }
  return problems;
}

type LogFn = (obj: object, msg: string) => void;
type MinimalLog = { warn: LogFn; error: LogFn; info: LogFn };

/**
 * Logs repeated connection errors once per interval instead of once per queue and retry: a
 * Redis outage otherwise produces several log lines per second. Recovery is logged too.
 */
export function connectionErrorLogger(
  log: MinimalLog,
  msg: string,
  {
    intervalMs = 30_000,
    level = 'warn',
    now = Date.now,
  }: { intervalMs?: number; level?: 'warn' | 'error'; now?: () => number } = {},
) {
  let lastLoggedAt = -Infinity;
  let lastMessage: string | undefined;
  let suppressed = 0;
  let failing = false;
  return {
    onError(err: Error) {
      failing = true;
      const t = now();
      if (err.message === lastMessage && t - lastLoggedAt < intervalMs) {
        suppressed++;
        return;
      }
      log[level]({ err, ...(suppressed > 0 && { suppressed }) }, msg);
      lastLoggedAt = t;
      lastMessage = err.message;
      suppressed = 0;
    },
    /** Call when the connection is ready again. */
    onReady() {
      if (!failing) return;
      log.info({ ...(suppressed > 0 && { suppressed }) }, `${msg}: recovered`);
      failing = false;
      lastMessage = undefined;
      suppressed = 0;
    },
  };
}

/**
 * A signal handler that closes everything and exits: 0 when `close` finishes, 1 when it throws
 * or takes longer than `timeoutMs` (e.g. a job that never ends). Later signals are ignored
 * while the first shutdown is in progress.
 */
export function gracefulShutdown({
  log,
  timeoutMs,
  close,
  exit = (code) => process.exit(code),
}: {
  log: MinimalLog;
  timeoutMs: number;
  close: () => Promise<void>;
  exit?: (code: number) => void;
}) {
  let started = false;
  return async (signal: string) => {
    if (started) return;
    started = true;
    log.info({ signal, timeoutMs }, 'shutting down');
    const timer = setTimeout(() => {
      log.error({ timeoutMs }, 'shutdown timed out; exiting');
      exit(1);
    }, timeoutMs);
    timer.unref();
    try {
      await close();
      clearTimeout(timer);
      exit(0);
    } catch (err) {
      clearTimeout(timer);
      log.error({ err }, 'shutdown failed');
      exit(1);
    }
  };
}

class TimeoutError extends Error {}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(`timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Prisma messages are multi-line ("Invalid `…` invocation: … Can't reach database server …").
function lastLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const lines = message
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.at(-1) ?? message;
}
