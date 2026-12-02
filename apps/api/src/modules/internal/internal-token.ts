import { timingSafeEqual } from 'crypto';

/**
 * Whether `provided` is the internal service token. Timing-safe; false when no token is configured,
 * so an unset INTERNAL_API_TOKEN never matches anything. One definition for the internal-route
 * guard and for the throttler's exemption of internal calls.
 *
 * The lengths are compared in UTF-8 bytes, not characters: a header with a non-ASCII character can
 * have the token's character count but more bytes, and timingSafeEqual throws on buffers of
 * different lengths. So this never throws.
 */
export function isValidInternalToken(
  provided: unknown,
  expected: string | undefined,
): boolean {
  if (!expected || typeof provided !== 'string') return false;

  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);

  if (providedBuffer.length !== expectedBuffer.length) return false;

  return timingSafeEqual(providedBuffer, expectedBuffer);
}
