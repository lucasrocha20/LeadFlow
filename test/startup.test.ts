import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db.js';
import {
  StartupError,
  checkPostgres,
  checkRedis,
  connectionErrorLogger,
  describeTarget,
  gracefulShutdown,
  postgresProblem,
} from '../src/startup.js';
import { withCredentials } from './fixtures/synthetic.js';

// The shape of Prisma's driver adapter errors (observed with @prisma/adapter-pg 7).
function adapterError(cause: Record<string, unknown>) {
  return Object.assign(new Error('Raw query failed.'), {
    code: 'P2010',
    meta: { driverAdapterError: { name: 'DriverAdapterError', cause } },
  });
}

function fakeLog() {
  return { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('describeTarget', () => {
  it('drops credentials and keeps host, port and database', () => {
    expect(
      describeTarget(withCredentials('postgresql://db.local:6543/leadflow', 'user', 's3cret')),
    ).toBe('db.local:6543/leadflow');
    expect(describeTarget(withCredentials('redis://localhost:6380', '', 's3cret'))).toBe(
      'localhost:6380',
    );
  });

  it('fills in the default ports', () => {
    expect(describeTarget('postgresql://localhost/leadflow')).toBe('localhost:5432/leadflow');
    expect(describeTarget('redis://localhost')).toBe('localhost:6379');
  });

  it('never echoes an unparseable URL', () => {
    expect(describeTarget('not a url s3cret')).toBe('(unparseable URL)');
  });
});

describe('postgresProblem', () => {
  it.each([
    [{ kind: 'DatabaseNotReachable', host: '127.0.0.1', port: 1 }, 'unreachable'],
    [{ kind: 'AuthenticationFailed', originalCode: '28P01' }, 'auth_failed'],
    [{ kind: 'DatabaseDoesNotExist', originalCode: '3D000' }, 'database_missing'],
    [{ kind: 'TableDoesNotExist', originalCode: '42P01' }, 'not_migrated'],
    [{ kind: 'SomethingElse' }, 'unknown'],
  ])('classifies driver adapter cause %o as %s', (cause, expected) => {
    expect(postgresProblem(adapterError(cause))).toBe(expected);
  });

  it('falls back to Prisma error codes', () => {
    expect(postgresProblem({ code: 'P1001' })).toBe('unreachable');
    expect(postgresProblem({ code: 'P2021' })).toBe('not_migrated');
    expect(postgresProblem(new Error('boom'))).toBe('unknown');
  });
});

describe('checkPostgres', () => {
  const url = withCredentials('postgresql://localhost:5433/leadflow', 'leadflow', 's3cret');
  const dbFailingWith = (err: unknown) =>
    ({ $queryRaw: () => Promise.reject(err) }) as unknown as Db;

  it('passes when the query succeeds', async () => {
    const db = { $queryRaw: () => Promise.resolve([{ '?column?': 1 }]) } as unknown as Db;
    await expect(checkPostgres(db, url)).resolves.toBeUndefined();
  });

  it('names the target and gives a hint, without the password', async () => {
    const err = adapterError({ kind: 'DatabaseNotReachable', host: 'localhost', port: 5433 });
    const failure = await checkPostgres(dbFailingWith(err), url).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(StartupError);
    const message = (failure as Error).message;
    expect(message).toContain('localhost:5433/leadflow (DATABASE_URL)');
    expect(message).toContain('Is PostgreSQL running');
    expect(message).not.toContain('s3cret');
  });

  it('reports the server message for a missing database', async () => {
    const err = adapterError({
      kind: 'DatabaseDoesNotExist',
      originalMessage: 'database "leadflow" does not exist',
    });
    await expect(checkPostgres(dbFailingWith(err), url)).rejects.toThrow(
      /database "leadflow" does not exist[\s\S]*createdb/,
    );
  });

  it('times out instead of hanging', async () => {
    vi.useFakeTimers();
    const db = { $queryRaw: () => new Promise(() => {}) } as unknown as Db;
    const result = checkPostgres(db, url, 1_000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(String(await result)).toMatch(/timed out[\s\S]*did not answer in time/);
  });
});

describe('checkRedis', () => {
  const url = withCredentials('redis://localhost:6380', '', 's3cret');

  function fakeRedis(status: string, ping: () => Promise<string> = async () => 'PONG') {
    return Object.assign(new EventEmitter(), { status, ping }) as unknown as Redis;
  }

  it('pings right away when already connected', async () => {
    await expect(checkRedis(fakeRedis('ready'), url)).resolves.toBeUndefined();
  });

  it('waits for the connection to become ready', async () => {
    const redis = fakeRedis('connecting');
    const result = checkRedis(redis, url);
    (redis as unknown as EventEmitter).emit('ready');
    await expect(result).resolves.toBeUndefined();
  });

  it('reports the last connection error when the connection never becomes ready', async () => {
    vi.useFakeTimers();
    const redis = fakeRedis('reconnecting');
    const result = checkRedis(redis, url, 1_000).catch((e: unknown) => e);
    (redis as unknown as EventEmitter).emit(
      'error',
      new Error('connect ECONNREFUSED 127.0.0.1:6380'),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const failure = await result;
    expect(failure).toBeInstanceOf(StartupError);
    const message = (failure as Error).message;
    expect(message).toContain('localhost:6380 (REDIS_URL): connect ECONNREFUSED');
    expect(message).toContain('Is Redis running');
    expect(message).not.toContain('s3cret');
    // The temporary listener is removed again.
    expect((redis as unknown as EventEmitter).listenerCount('error')).toBe(0);
  });

  it('hints at the password on an authentication error', async () => {
    const redis = fakeRedis('ready', () =>
      Promise.reject(new Error('WRONGPASS invalid username-password pair')),
    );
    await expect(checkRedis(redis, url)).rejects.toThrow(/Check the password in REDIS_URL/);
  });
});

describe('connectionErrorLogger', () => {
  it('logs the first error, suppresses repeats, then logs a count', () => {
    let now = 0;
    const log = fakeLog();
    const errors = connectionErrorLogger(log, 'redis connection error', {
      intervalMs: 30_000,
      now: () => now,
    });
    const refused = new Error('connect ECONNREFUSED');
    for (let i = 0; i < 40; i++) errors.onError(refused);
    expect(log.warn).toHaveBeenCalledTimes(1);

    now = 30_000;
    errors.onError(refused);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn.mock.calls[1]![0]).toMatchObject({ suppressed: 39 });
  });

  it('logs a different error right away', () => {
    const log = fakeLog();
    const errors = connectionErrorLogger(log, 'redis connection error', { now: () => 0 });
    errors.onError(new Error('connect ECONNREFUSED'));
    errors.onError(new Error('getaddrinfo ENOTFOUND redis'));
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('logs recovery once, and only after a failure', () => {
    const log = fakeLog();
    const errors = connectionErrorLogger(log, 'redis connection error', { now: () => 0 });
    errors.onReady();
    expect(log.info).not.toHaveBeenCalled();

    errors.onError(new Error('connect ECONNREFUSED'));
    errors.onError(new Error('connect ECONNREFUSED'));
    errors.onReady();
    errors.onReady();
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith({ suppressed: 1 }, 'redis connection error: recovered');

    // A new outage is logged again immediately.
    errors.onError(new Error('connect ECONNREFUSED'));
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('can log at error level', () => {
    const log = fakeLog();
    connectionErrorLogger(log, 'worker error', { level: 'error' }).onError(new Error('x'));
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('gracefulShutdown', () => {
  it('closes and exits 0', async () => {
    const exit = vi.fn();
    const close = vi.fn(async () => {});
    await gracefulShutdown({ log: fakeLog(), timeoutMs: 1_000, close, exit })('SIGTERM');
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('exits 1 when closing fails', async () => {
    const exit = vi.fn();
    const log = fakeLog();
    const close = async () => {
      throw new Error('close failed');
    };
    await gracefulShutdown({ log, timeoutMs: 1_000, close, exit })('SIGTERM');
    expect(exit).toHaveBeenCalledWith(1);
    expect(log.error).toHaveBeenCalledWith(expect.anything(), 'shutdown failed');
  });

  it('exits 1 when closing takes longer than the timeout', async () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const shutdown = gracefulShutdown({
      log: fakeLog(),
      timeoutMs: 5_000,
      close: () => new Promise(() => {}),
      exit,
    });
    void shutdown('SIGINT');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('ignores a second signal while shutting down', async () => {
    const close = vi.fn(async () => {});
    const shutdown = gracefulShutdown({ log: fakeLog(), timeoutMs: 1_000, close, exit: vi.fn() });
    await Promise.all([shutdown('SIGINT'), shutdown('SIGTERM')]);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
