import { Redis } from 'ioredis';

export function createRedisClient(url = process.env.REDIS_URL ?? 'redis://localhost:6379'): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
  });
}
