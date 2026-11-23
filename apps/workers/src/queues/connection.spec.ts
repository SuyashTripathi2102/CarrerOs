import IORedis from 'ioredis';
import { createRedisConnection } from './connection';

jest.mock('ioredis');

/**
 * The workers must refuse a missing, empty or invalid REDIS_URL, and must not
 * construct a client at all, instead of falling back to
 * redis://localhost:6379, the live Redis on this machine.
 */
describe('createRedisConnection', () => {
  const Redis = IORedis as jest.MockedClass<typeof IORedis>;
  const saved = process.env.REDIS_URL;
  beforeEach(() => Redis.mockClear());
  afterEach(() => {
    if (saved === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = saved;
  });

  it.each([
    ['missing', undefined, 'REDIS_URL is not set'],
    ['empty', '', 'REDIS_URL is empty'],
    ['invalid', 'not a url', 'REDIS_URL is not a valid URL'],
    [
      'wrong scheme',
      'http://127.0.0.1:6380',
      'REDIS_URL must use redis: or rediss:',
    ],
  ])('%s: throws and creates no client', (_label, value, message) => {
    if (value === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = value;
    expect(() => createRedisConnection()).toThrow(message);
    expect(Redis).not.toHaveBeenCalled();
  });

  it('connects to exactly the URL given', () => {
    process.env.REDIS_URL = 'redis://127.0.0.1:6380';
    createRedisConnection();
    expect(Redis).toHaveBeenCalledTimes(1);
    expect(Redis).toHaveBeenCalledWith('redis://127.0.0.1:6380', {
      maxRetriesPerRequest: null,
    });
  });
});
