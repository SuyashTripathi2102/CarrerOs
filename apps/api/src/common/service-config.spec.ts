import {
  HTTP_PROTOCOLS,
  REDIS_PROTOCOLS,
  ServiceConfigError,
  requireBucketName,
  requireServiceUrl,
} from '@careeros/shared';

/**
 * 2026-11-23: missing settings used to fall back to redis://localhost:6379,
 * http://localhost:9000 and the bucket "careeros", which on the machine
 * CareerOS runs on are the LIVE services. Now a missing, empty or invalid
 * setting throws, naming the setting and never echoing its value.
 */
describe('requireServiceUrl', () => {
  const redis = (raw: string | undefined | null) =>
    requireServiceUrl('REDIS_URL', raw, REDIS_PROTOCOLS);

  it('throws when the setting is missing', () => {
    expect(() => redis(undefined)).toThrow(ServiceConfigError);
    expect(() => redis(undefined)).toThrow('REDIS_URL is not set');
    expect(() => redis(null)).toThrow('REDIS_URL is not set');
  });

  it('throws when the setting is empty or only whitespace', () => {
    expect(() => redis('')).toThrow('REDIS_URL is empty');
    expect(() => redis('   ')).toThrow('REDIS_URL is empty');
  });

  it('throws when the setting is not a URL', () => {
    expect(() => redis('localhost:6379')).toThrow(
      'REDIS_URL must use redis: or rediss:',
    );
    expect(() => redis('not a url')).toThrow('REDIS_URL is not a valid URL');
  });

  it('throws when the scheme is wrong for the service', () => {
    expect(() => redis('http://127.0.0.1:6379')).toThrow(
      'REDIS_URL must use redis: or rediss:, not http:',
    );
    expect(() =>
      requireServiceUrl(
        'S3_ENDPOINT',
        'redis://127.0.0.1:9000',
        HTTP_PROTOCOLS,
      ),
    ).toThrow('S3_ENDPOINT must use http: or https:, not redis:');
  });

  it('never puts the value, which may hold a password, in the message', () => {
    let message = '';
    try {
      redis('http://:fictional-secret@127.0.0.1:6379');
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('REDIS_URL');
    expect(message).not.toContain('fictional-secret');
  });

  it('accepts an explicit, valid URL and trims surrounding whitespace', () => {
    expect(redis('redis://127.0.0.1:6380')).toBe('redis://127.0.0.1:6380');
    expect(redis('  rediss://cache.example.invalid:6380  ')).toBe(
      'rediss://cache.example.invalid:6380',
    );
    expect(
      requireServiceUrl('S3_ENDPOINT', 'http://127.0.0.1:9100', HTTP_PROTOCOLS),
    ).toBe('http://127.0.0.1:9100');
  });
});

describe('requireBucketName', () => {
  it('throws when missing or empty', () => {
    expect(() => requireBucketName('S3_BUCKET', undefined)).toThrow(
      'S3_BUCKET is not set',
    );
    expect(() => requireBucketName('S3_BUCKET', ' ')).toThrow(
      'S3_BUCKET is empty',
    );
  });

  it('throws for names S3 would reject', () => {
    for (const bad of [
      'ab',
      'Upper-Case',
      'under_score',
      'a..b',
      '-start',
      'end-',
    ]) {
      expect(() => requireBucketName('S3_BUCKET', bad)).toThrow(
        'S3_BUCKET is not a valid bucket name',
      );
    }
  });

  it('accepts a valid name', () => {
    expect(requireBucketName('S3_BUCKET', 'fictional-bucket.v2')).toBe(
      'fictional-bucket.v2',
    );
  });
});
