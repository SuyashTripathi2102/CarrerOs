import { timingSafeEqual } from 'crypto';

/**
 * Whether `provided` is the internal service token. Timing-safe; false when no token is configured,
 * so an unset INTERNAL_API_TOKEN never matches anything. One definition for the internal-route
 * guard and for the throttler's exemption of internal calls.
 */
export function isValidInternalToken(
  provided: unknown,
  expected: string | undefined,
): boolean {
  if (!expected || typeof provided !== 'string') return false;
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}
