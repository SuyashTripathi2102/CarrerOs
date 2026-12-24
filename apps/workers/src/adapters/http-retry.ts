/**
 * The bounded HTTP 429 retry shared by the adapters that page through a provider's API (Workday,
 * SmartRecruiters). Moved out of workday.ts unchanged on 2026-12-22; workday.ts re-exports these
 * names and keeps its own `postWithRateLimitRetry`, which delegates here.
 */

/** A non-2xx reply. The message names the request, e.g. "POST <url> -> <status>". */
export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    /** Seconds from a numeric Retry-After header, or null. */
    readonly retryAfterSec: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'HttpStatusError';
  }
}

/**
 * A numeric Retry-After header in seconds, or null. A missing header is null, and
 * Number(null) is 0: read naively it would mean "retry now". An HTTP-date is not
 * parsed (null, so the default backoff applies).
 */
export function retryAfterSeconds(header: string | null): number | null {
  if (header == null || header.trim() === '') return null;
  const n = Number(header);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Retries of one request after HTTP 429, waiting Retry-After or 2 s, 4 s, 8 s. */
export const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_BASE_MS = 2_000;
/**
 * The longest Retry-After waited for. A longer one is not retried early (that would only earn
 * another 429): the request is given up, so the caller treats it as failed.
 */
export const RATE_LIMIT_MAX_WAIT_MS = 30_000;

/** True for an error this module gave up on because of the rate limit (a 429). */
export function isRateLimited(err: unknown): boolean {
  return err instanceof HttpStatusError && err.status === 429;
}

/**
 * Runs `request`, retrying only after HTTP 429, at most RATE_LIMIT_RETRIES times. Every other
 * failure, a 429 after the last retry, and a 429 whose Retry-After is over RATE_LIMIT_MAX_WAIT_MS
 * are thrown as they were, so the caller decides what a failure means.
 */
export async function withRateLimitRetry<T>(
  request: () => Promise<T>,
  label: string,
  wait: (ms: number) => Promise<void>,
  logPrefix: string,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (err) {
      if (
        !(err instanceof HttpStatusError) ||
        err.status !== 429 ||
        attempt >= RATE_LIMIT_RETRIES
      ) {
        throw err;
      }
      if (
        err.retryAfterSec != null &&
        err.retryAfterSec * 1000 > RATE_LIMIT_MAX_WAIT_MS
      ) {
        console.log(
          `${logPrefix} ${label}: rate-limited (429), Retry-After ${err.retryAfterSec} s is over the ${RATE_LIMIT_MAX_WAIT_MS / 1000} s cap: not retried early`,
        );
        throw err;
      }
      const ms =
        err.retryAfterSec != null
          ? err.retryAfterSec * 1000
          : RATE_LIMIT_BASE_MS * 2 ** attempt;
      console.log(
        `${logPrefix} ${label}: rate-limited (429), retry ${attempt + 1}/${RATE_LIMIT_RETRIES} in ${Math.round(ms / 1000)} s`,
      );
      await wait(ms);
    }
  }
}
