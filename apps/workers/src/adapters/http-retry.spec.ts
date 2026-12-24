import * as retry from './http-retry';
import * as workday from './workday';

/**
 * W2 (S1, 2026-12-22): the 429 retry moved from workday.ts to http-retry.ts. Workday's names are
 * the shared ones, and Workday's own wrapper behaves as before (its log prefix and default wait).
 * W1 is the unchanged Workday spec files themselves. No request leaves the process.
 */
describe('the shared retry module is what Workday uses', () => {
  afterEach(() => jest.restoreAllMocks()); // runs even when an assertion fails
  it('W2. workday.ts exports the shared error, parser and retry count, not copies', () => {
    expect(workday.HttpStatusError).toBe(retry.HttpStatusError);
    expect(workday.retryAfterSeconds).toBe(retry.retryAfterSeconds);
    expect(workday.RATE_LIMIT_RETRIES).toBe(retry.RATE_LIMIT_RETRIES);
    expect(retry.RATE_LIMIT_RETRIES).toBe(3);
    expect(retry.RATE_LIMIT_MAX_WAIT_MS).toBe(30_000);
  });

  it("Workday's postWithRateLimitRetry keeps its '[workday]' lines and its default wait (workdayTiming)", async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const realWait = workday.workdayTiming.wait;
    const waits: number[] = [];
    workday.workdayTiming.wait = (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    };
    try {
      let n = 0;
      const out = await workday.postWithRateLimitRetry(() => {
        n++;
        return n < 3
          ? Promise.reject(
              new retry.HttpStatusError(429, null, 'POST x -> 429'),
            )
          : Promise.resolve('ok');
      }, 'acme list @0');
      expect(out).toBe('ok');
      expect(waits).toEqual([2_000, 4_000]);
      expect(log).toHaveBeenCalledWith(
        '[workday] acme list @0: rate-limited (429), retry 1/3 in 2 s',
      );
    } finally {
      workday.workdayTiming.wait = realWait;
      log.mockRestore();
    }
  });

  it('withRateLimitRetry: retries only a 429, at most 3 times, and gives up early on a Retry-After over 30 s', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const waits: number[] = [];
    const wait = (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    };
    const always = (err: Error) => () => Promise.reject(err);
    await expect(
      retry.withRateLimitRetry(
        always(new retry.HttpStatusError(429, null, 'GET x -> 429')),
        'x',
        wait,
        '[t]',
      ),
    ).rejects.toThrow('-> 429');
    expect(waits).toEqual([2_000, 4_000, 8_000]);
    waits.length = 0;
    await expect(
      retry.withRateLimitRetry(
        always(new retry.HttpStatusError(429, 120, 'GET x -> 429')),
        'x',
        wait,
        '[t]',
      ),
    ).rejects.toThrow('-> 429');
    expect(waits).toEqual([]);
    await expect(
      retry.withRateLimitRetry(
        always(new retry.HttpStatusError(503, null, 'GET x -> 503')),
        'x',
        wait,
        '[t]',
      ),
    ).rejects.toThrow('-> 503');
    expect(waits).toEqual([]);
    expect(retry.isRateLimited(new retry.HttpStatusError(429, null, 'x'))).toBe(
      true,
    );
    expect(retry.isRateLimited(new Error('x'))).toBe(false);
  });
});
