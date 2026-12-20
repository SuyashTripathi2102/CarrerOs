import { ConfigService } from '@nestjs/config';
import { S3Client } from '@aws-sdk/client-s3';
import { StorageService } from './storage.service';

jest.mock('@aws-sdk/client-s3');

/**
 * StorageService must refuse to start, and must not even construct an S3
 * client, unless S3_ENDPOINT and S3_BUCKET are given explicitly. The old
 * defaults were the live MinIO and bucket on this machine.
 */
const VALID = {
  S3_ENDPOINT: 'http://127.0.0.1:9100',
  S3_BUCKET: 'fictional-bucket',
  S3_ACCESS_KEY: 'fictional-access',
  S3_SECRET_KEY: 'fictional-secret',
};

function configOf(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string) => values[key],
    getOrThrow: (key: string) => {
      const v = values[key];
      if (v === undefined) throw new Error(`${key} missing`);
      return v;
    },
  } as unknown as ConfigService;
}

describe('StorageService configuration', () => {
  const S3 = S3Client as jest.MockedClass<typeof S3Client>;
  beforeEach(() => S3.mockClear());

  it.each([
    [
      'S3_ENDPOINT missing',
      { S3_ENDPOINT: undefined },
      'S3_ENDPOINT is not set',
    ],
    ['S3_ENDPOINT empty', { S3_ENDPOINT: '' }, 'S3_ENDPOINT is empty'],
    [
      'S3_ENDPOINT invalid',
      { S3_ENDPOINT: 'nonsense' },
      'S3_ENDPOINT is not a valid URL',
    ],
    [
      'S3_ENDPOINT wrong scheme',
      { S3_ENDPOINT: 'redis://127.0.0.1:9100' },
      'S3_ENDPOINT must use http: or https:',
    ],
    ['S3_BUCKET missing', { S3_BUCKET: undefined }, 'S3_BUCKET is not set'],
    ['S3_BUCKET empty', { S3_BUCKET: '  ' }, 'S3_BUCKET is empty'],
    [
      'S3_BUCKET invalid',
      { S3_BUCKET: 'Not_A_Bucket' },
      'S3_BUCKET is not a valid bucket name',
    ],
  ])(
    '%s: refuses to start and creates no S3 client',
    (_label, override, message) => {
      expect(
        () => new StorageService(configOf({ ...VALID, ...override })),
      ).toThrow(message);
      expect(S3).not.toHaveBeenCalled();
    },
  );

  it('with explicit settings, creates exactly one client for the given endpoint', () => {
    new StorageService(configOf(VALID));
    expect(S3).toHaveBeenCalledTimes(1);
    expect(S3.mock.calls[0][0]).toMatchObject({
      endpoint: 'http://127.0.0.1:9100',
    });
  });
});
