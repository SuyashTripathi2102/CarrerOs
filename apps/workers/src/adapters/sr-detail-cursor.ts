/**
 * Where SmartRecruiters' detail rotation remembers its place, per company: one opaque string
 * (smartrecruiters.ts stores its CursorState in it). See smartrecruiters.ts, "The detail window".
 *
 * Moving the cursor is a compare-and-set: it moves only from the value the crawl read at its
 * start. Two crawls of one company at once therefore cannot both move it, and a crawl that lost
 * the race leaves the other's value; the worst case is a window read twice, never one skipped.
 * A lost or unreadable cursor reads as "none": the sweep restarts from the lowest id.
 */
export interface DetailCursorStore {
  get(key: string): Promise<string | null>;
  /** Sets `key` to `next` only if it still holds `expected` (null: absent). True if it did. */
  compareAndSet(
    key: string,
    expected: string | null,
    next: string,
  ): Promise<boolean>;
}

/** Process-local store: tests, and scripts that call the adapter outside the worker. */
export function memoryCursorStore(): DetailCursorStore {
  const values = new Map<string, string>();
  return {
    get: (key) => Promise.resolve(values.get(key) ?? null),
    compareAndSet(key, expected, next) {
      if ((values.get(key) ?? null) !== expected) return Promise.resolve(false);
      values.set(key, next);
      return Promise.resolve(true);
    },
  };
}

/** A cursor not moved for this long is dropped (a company no longer crawled). */
const CURSOR_TTL_SECONDS = 90 * 24 * 3600;

/**
 * GET, compare, SET in one Lua script, so Redis runs it atomically. An absent key is passed as
 * the empty string: a stored cursor is never empty (smartrecruiters.ts writes a JSON object).
 */
const COMPARE_AND_SET = `
local current = redis.call('GET', KEYS[1])
if (current == false and ARGV[1] == '') or current == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
  return 1
end
return 0`;

/** The longest a cursor command may take; the crawl worker's connection uses the same bound. */
export const CURSOR_COMMAND_TIMEOUT_MS = 2_000;

/** Rejects if `p` has not settled within `ms`. The timer never keeps the process alive. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${ms} ms`)),
      ms,
    );
    timer.unref?.();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/**
 * The Redis-backed store. Every command is bounded (`timeoutMs`), here as well as by the
 * connection's own timeout (createCommandRedisConnection), so an unreachable Redis never leaves a
 * crawl waiting: a read that fails or times out rejects, and the adapter treats it as no cursor;
 * a compare-and-set that fails or times out rejects, and the crawl processor logs it, so the
 * crawl does not fail and nothing more is read. A timed-out compare-and-set may still be applied
 * by Redis afterwards; that is safe either way, because the value it sets covers only postings
 * already processed and synced, and repeating a window is the only other outcome.
 */
export function redisCursorStore(
  redis: {
    get(key: string): Promise<string | null>;
    eval(
      script: string,
      numKeys: number,
      ...args: (string | number)[]
    ): Promise<unknown>;
  },
  timeoutMs = CURSOR_COMMAND_TIMEOUT_MS,
): DetailCursorStore {
  return {
    get: (key) => within(redis.get(key), timeoutMs, 'cursor read'),
    async compareAndSet(key, expected, next) {
      const done = await within(
        redis.eval(
          COMPARE_AND_SET,
          1,
          key,
          expected ?? '',
          next,
          CURSOR_TTL_SECONDS,
        ),
        timeoutMs,
        'cursor compare-and-set',
      );
      return done === 1;
    },
  };
}

export const srCursorKey = (companyIdentifier: string) =>
  `careeros:sr-detail-cursor:${companyIdentifier}`;
