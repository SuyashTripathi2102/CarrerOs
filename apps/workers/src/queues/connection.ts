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

/**
 * A separate connection for small commands that must fail rather than wait (SmartRecruiters'
 * detail cursor). The queue connection above waits for Redis indefinitely, as BullMQ requires;
 * here a command is not queued while Redis is unreachable (it fails at once), is retried at most
 * once on a dropped connection, and times out after `commandTimeoutMs`. Same REDIS_URL rule.
 */
export function createCommandRedisConnection(
  commandTimeoutMs: number,
): IORedis {
  const url = requireServiceUrl(
    'REDIS_URL',
    process.env.REDIS_URL,
    REDIS_PROTOCOLS,
  );
  return new IORedis(url, {
    commandTimeout: commandTimeoutMs,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
}
