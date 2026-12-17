import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

/**
 * A BullMQ key prefix of its own for one test, so its queues never share keys with another
 * test, an earlier run, or a worker using the same Redis database.
 */
export function testPrefix(name: string): string {
  return `leadflow-test-${name}-${randomUUID().slice(0, 8)}`;
}

/** Deletes every key under `prefix` (the test's queues, jobs and events). */
export async function deleteKeys(redis: Redis, prefix: string): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}
