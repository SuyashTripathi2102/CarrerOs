import IORedis from 'ioredis';
import { REDIS_PROTOCOLS, requireServiceUrl } from '@careeros/shared';

/**
 * No default: on this machine the old one (redis://localhost:6379) was the LIVE
 * Redis. A missing, empty or malformed REDIS_URL throws before any connection.
 */
export function createRedisConnection(): IORedis {
  const url = requireServiceUrl(
    'REDIS_URL',
    process.env.REDIS_URL,
    REDIS_PROTOCOLS,
  );
  return new IORedis(url, { maxRetriesPerRequest: null });
}
