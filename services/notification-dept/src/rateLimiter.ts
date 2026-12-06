import type { Redis } from 'ioredis';

/**
 * Distributed 1-second fixed-window / token-bucket rate limiter in Redis
 * enforcing the SMS vendor's 100 msg/sec cap across all worker replicas.
 */
export async function acquireSmsRateLimitSlot(
  redis: Redis,
  limitPerSec = 100
): Promise<void> {
  while (true) {
    const sec = Math.floor(Date.now() / 1000);
    const key = `pariksha:sms_rate:${sec}`;
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, 2);
    }
    if (count <= limitPerSec) {
      return;
    }
    // Back off until next second window
    const msLeft = 1000 - (Date.now() % 1000) + 10;
    await new Promise((r) => setTimeout(r, msLeft));
  }
}
