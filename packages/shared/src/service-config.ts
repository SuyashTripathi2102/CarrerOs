/**
 * Required service settings, checked before any client is created.
 *
 * Until 2026-11-23 the API and the workers fell back to
 * `redis://localhost:6379`, `http://localhost:9000` and the bucket `careeros`
 * whenever a setting was missing. On the machine CareerOS runs on, those ARE
 * the live Redis and MinIO, so a scratch copy started with an incomplete
 * environment connected to production without a word. A missing, empty or
 * malformed setting now stops startup instead, naming the setting.
 *
 * Messages never include the value: a Redis or S3 URL can carry a password.
 */
export class ServiceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServiceConfigError';
  }
}

export const REDIS_PROTOCOLS: readonly string[] = ['redis:', 'rediss:'];
export const HTTP_PROTOCOLS: readonly string[] = ['http:', 'https:'];

function requirePresent(name: string, raw: string | null | undefined): string {
  if (raw === undefined || raw === null) {
    throw new ServiceConfigError(
      `${name} is not set. Set it explicitly: CareerOS has no default for it.`,
    );
  }
  const value = raw.trim();
  if (value === '') {
    throw new ServiceConfigError(
      `${name} is empty. Set it explicitly: CareerOS has no default for it.`,
    );
  }
  return value;
}

/** A URL setting that must be present, parse, use one of `protocols` and name a host. */
export function requireServiceUrl(
  name: string,
  raw: string | null | undefined,
  protocols: readonly string[],
): string {
  const value = requirePresent(name, raw);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ServiceConfigError(`${name} is not a valid URL.`);
  }
  if (!protocols.includes(url.protocol)) {
    throw new ServiceConfigError(
      `${name} must use ${protocols.join(' or ')}, not ${url.protocol}`,
    );
  }
  if (!url.hostname) {
    throw new ServiceConfigError(`${name} names no host.`);
  }
  return value;
}

/** S3 bucket naming: 3-63 characters; lowercase letters, digits, dots and hyphens; no "..". */
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export function requireBucketName(
  name: string,
  raw: string | null | undefined,
): string {
  const value = requirePresent(name, raw);
  if (!BUCKET_NAME.test(value) || value.includes('..')) {
    throw new ServiceConfigError(`${name} is not a valid bucket name.`);
  }
  return value;
}
