import type { Redis } from 'ioredis';
import type { Request } from 'express';

export const SYSTEM_TIME_REDIS_KEY = 'pariksha:system_time';

/**
 * Resolves the effective system time for deadlines and publication gates.
 * Priority: X-System-Time header -> Redis virtual clock -> wall-clock Date.
 */
export async function getSystemTime(redis?: Redis | null, req?: Request): Promise<Date> {
  const headerTime = req?.header('X-System-Time');
  if (headerTime) {
    const parsed = new Date(headerTime);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  if (redis) {
    const stored = await redis.get(SYSTEM_TIME_REDIS_KEY);
    if (stored) {
      const parsed = new Date(stored);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed;
      }
    }
  }
  return new Date();
}

export async function setVirtualSystemTime(redis: Redis, isoTime: string | null): Promise<void> {
  if (!isoTime) {
    await redis.del(SYSTEM_TIME_REDIS_KEY);
    return;
  }
  const parsed = new Date(isoTime);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ISO timestamp: ${isoTime}`);
  }
  await redis.set(SYSTEM_TIME_REDIS_KEY, parsed.toISOString());
}
