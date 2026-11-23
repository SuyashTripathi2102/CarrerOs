import { ConfigService } from '@nestjs/config';
import { bullRootOptions } from './crawl.module';
import { AdminController } from '../admin/admin.controller';

/**
 * The API's two Redis users must refuse a missing, empty or invalid REDIS_URL
 * instead of falling back to redis://localhost:6379, the live Redis on this
 * machine. bullRootOptions runs before BullMQ opens any connection, so a throw
 * there means no connection is attempted.
 */
const configOf = (value: string | undefined) =>
  ({ get: () => value }) as unknown as ConfigService;

describe('REDIS_URL is required by the API', () => {
  it.each([
    ['missing', undefined, 'REDIS_URL is not set'],
    ['empty', '', 'REDIS_URL is empty'],
    ['invalid', 'not a url', 'REDIS_URL is not a valid URL'],
    [
      'wrong scheme',
      'http://127.0.0.1:6380',
      'REDIS_URL must use redis: or rediss:',
    ],
  ])(
    '%s: BullMQ root options and the admin health controller both throw',
    (_l, value, message) => {
      expect(() => bullRootOptions(configOf(value))).toThrow(message);
      expect(() => new AdminController({} as never, configOf(value))).toThrow(
        message,
      );
    },
  );

  it('an explicit URL is used as given', () => {
    expect(bullRootOptions(configOf('redis://127.0.0.1:6380'))).toEqual({
      connection: { url: 'redis://127.0.0.1:6380' },
    });
    expect(
      () =>
        new AdminController({} as never, configOf('redis://127.0.0.1:6380')),
    ).not.toThrow();
  });
});
