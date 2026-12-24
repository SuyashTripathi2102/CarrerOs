import IORedis from 'ioredis';
import { createCommandRedisConnection } from './connection';

jest.mock('ioredis');

/**
 * S1 (2026-12-22): the command connection (SmartRecruiters' detail cursor) fails rather than
 * waits: no offline queue, one retry, a command timeout. Same REDIS_URL rule as the queue
 * connection. ioredis is mocked; no client connects.
 */
describe('createCommandRedisConnection', () => {
  const Redis = IORedis as jest.MockedClass<typeof IORedis>;
  const saved = process.env.REDIS_URL;
  beforeEach(() => Redis.mockClear());
  afterEach(() => {
    if (saved === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = saved;
  });

  it('uses the given URL with a command timeout, no offline queue and one retry', () => {
    process.env.REDIS_URL = 'redis://127.0.0.1:6380';
    createCommandRedisConnection(2_000);
    expect(Redis).toHaveBeenCalledWith('redis://127.0.0.1:6380', {
      commandTimeout: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
  });

  it('refuses a missing REDIS_URL and creates no client', () => {
    delete process.env.REDIS_URL;
    expect(() => createCommandRedisConnection(2_000)).toThrow(
      'REDIS_URL is not set',
    );
    expect(Redis).not.toHaveBeenCalled();
  });
});
