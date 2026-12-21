import * as wd from './workday';
import { crawlCompany } from '../processors/crawl-company.processor';

/**
 * Workday's rate limit (HTTP 429) on every request a board crawl makes: the probe, the list pages
 * and the posting details. Against a fake Workday (global fetch replaced; no request leaves the
 * process) with the retry waits recorded instead of slept. Every tenant and posting is fictional.
 *
 * The rule under test: a board is reported complete only when every posting on it was read. A
 * posting that could not be checked (rate limit after the retries, 5xx, timeout, network, or an
 * unreadable reply) leaves the board incomplete, so the API retires nothing that crawl; a 404 is a
 * definite "gone".
 */
type Reply =
  | { status: number; body?: unknown; retryAfter?: string; unparsable?: true }
  | Error;

const ID = 'acme/wd1/Careers';
const today = new Date().toISOString().slice(0, 10);
const posting = (i: number) => ({
  externalPath: `/job/Bengaluru/Fictional-Engineer_${i}`,
  title: `Fictional Engineer ${i}`,
  postedOn: 'Posted Today',
});
const indiaFacet = [
  {
    facetParameter: 'locationMainGroup',
    values: [
      {
        facetParameter: 'locationCountry',
        values: [{ descriptor: 'India', id: 'in-1' }],
      },
    ],
  },
];
const ok = (body: unknown): Reply => ({ status: 200, body });
/** A 200 whose body is not JSON (an HTML error page, a cut-off reply): res.json() throws. */
const unparsable = (): Reply => ({ status: 200, unparsable: true });
const status = (code: number, retryAfter?: string): Reply => ({
  status: code,
  retryAfter,
});
const limited = (retryAfter?: string) => status(429, retryAfter);
const networkError = () => new TypeError('fetch failed');
const timeout = () =>
  Object.assign(new Error('The operation was aborted due to timeout'), {
    name: 'TimeoutError',
  });

/** A fake Workday tenant with `count` India postings, 20 to a page. */
function workday(
  count: number,
  routes: {
    probe?: Reply[];
    pages?: Record<number, Reply[]>;
    details?: Record<number, Reply[]>;
  } = {},
) {
  const calls: string[] = [];
  const all = Array.from({ length: count }, (_, i) => posting(i + 1));
  const page = (offset: number) => ({
    total: count,
    jobPostings: all.slice(offset, offset + 20),
    facets: indiaFacet,
  });
  const detail = (i: number) => ({
    jobPostingInfo: {
      title: `Fictional Engineer ${i}`,
      jobDescription: '<p>A fictional posting.</p>',
      location: 'Bengaluru',
      country: { descriptor: 'India' },
      startDate: today,
      jobReqId: `R-${i}`,
    },
  });
  const next = (q: Reply[] | undefined, fallback: Reply) =>
    q && q.length ? (q.shift() as Reply) : fallback;
  global.fetch = jest.fn(
    (url: string, init?: { method?: string; body?: string }) => {
      let r: Reply;
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body ?? '{}') as {
          offset: number;
          appliedFacets: object;
        };
        if (Object.keys(body.appliedFacets ?? {}).length === 0) {
          calls.push('probe');
          r = next(routes.probe, ok(page(0)));
        } else {
          calls.push(`page@${body.offset}`);
          r = next(routes.pages?.[body.offset], ok(page(body.offset)));
        }
      } else {
        const i = Number(String(url).split('_').pop());
        calls.push(`detail ${i}`);
        r = next(routes.details?.[i], ok(detail(i)));
      }
      if (r instanceof Error) return Promise.reject(r);
      const reply = r;
      return Promise.resolve({
        ok: reply.status >= 200 && reply.status < 300,
        status: reply.status,
        headers: new Headers(
          reply.retryAfter != null ? { 'retry-after': reply.retryAfter } : {},
        ),
        json: () =>
          reply.unparsable
            ? Promise.reject(
                new SyntaxError('Unexpected token < in JSON at position 0'),
              )
            : Promise.resolve(reply.body ?? {}),
      });
    },
  ) as unknown as typeof fetch;
  return { calls, count: (c: string) => calls.filter((x) => x === c).length };
}

const realFetch = global.fetch;
let waits: number[] = [];
const timing = (
  wd as unknown as { workdayTiming?: { wait: (ms: number) => Promise<void> } }
).workdayTiming;
const realWait = timing?.wait;
beforeEach(() => {
  waits = [];
  if (timing)
    timing.wait = (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    };
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  global.fetch = realFetch;
  if (timing && realWait) timing.wait = realWait;
  jest.restoreAllMocks();
});
const board = () => wd.workdayAdapter.fetchBoard!(ID);
const ids = (jobs: { externalId: string }[]) =>
  jobs.map((j) => j.externalId).sort();

describe('the probe (first request)', () => {
  it('1. a 429, then success: the crawl goes on and the board is complete', async () => {
    const f = workday(3, { probe: [limited()] });
    const b = await board();
    expect(b.complete).toBe(true);
    expect(ids(b.jobs)).toEqual(['R-1', 'R-2', 'R-3']);
    expect(waits).toEqual([2_000]);
    expect(f.count('probe')).toBe(2);
  }, 30_000);

  it('2. a 429 four times: the crawl attempt fails, as before (the job retries it later)', async () => {
    const f = workday(3, {
      probe: [limited(), limited(), limited(), limited()],
    });
    await expect(board()).rejects.toThrow('-> 429');
    expect(waits).toEqual([2_000, 4_000, 8_000]);
    expect(f.count('probe')).toBe(4);
  }, 30_000);

  it('5c. a Retry-After above the cap: not retried early, the attempt fails', async () => {
    const f = workday(3, { probe: [limited('120')] });
    await expect(board()).rejects.toThrow('-> 429');
    expect(waits).toEqual([]);
    expect(f.count('probe')).toBe(1);
  }, 30_000);
});

describe('the list pages', () => {
  it('3. a 429 on the second page, then success: the whole board is walked and complete', async () => {
    const f = workday(22, { pages: { 20: [limited()] } });
    const b = await board();
    expect(b.complete).toBe(true);
    expect(b.jobs).toHaveLength(22);
    expect(waits).toEqual([2_000]);
    expect(f.count('page@20')).toBe(2);
  }, 30_000);

  it('4. a 429 on every retry: the board is partial, with the 429 named', async () => {
    const f = workday(22, {
      pages: { 20: [limited(), limited(), limited(), limited()] },
    });
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.reason).toMatch(/offset 20.*429/);
    expect(b.jobs).toHaveLength(20);
    expect(waits).toEqual([2_000, 4_000, 8_000]);
    expect(f.count('page@20')).toBe(4);
  }, 30_000);

  it('5a. a valid Retry-After is waited out exactly', async () => {
    workday(22, { pages: { 20: [limited('7')] } });
    const b = await board();
    expect(b.complete).toBe(true);
    expect(waits).toEqual([7_000]);
  }, 30_000);

  it('5b. a Retry-After above the cap: not retried early, the board is partial', async () => {
    const f = workday(22, { pages: { 20: [limited('120')] } });
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.reason).toMatch(/429/);
    expect(waits).toEqual([]);
    expect(f.count('page@20')).toBe(1);
  }, 30_000);

  it('5d. a Retry-After given as a date is not read: the default 2 s wait applies', async () => {
    const f = workday(22, {
      pages: { 20: [limited('Wed, 21 Oct 2026 07:28:00 GMT')] },
    });
    const b = await board();
    expect(b.complete).toBe(true);
    expect(waits).toEqual([2_000]);
    expect(f.count('page@20')).toBe(2);
  }, 30_000);

  it.each<[string, Reply]>([
    ['a 500', status(500)],
    ['a network error', networkError()],
    ['a reply that fails to parse', unparsable()],
  ])(
    '9. %s: no retry, the board is partial as before',
    async (_what, reply) => {
      const f = workday(22, { pages: { 20: [reply] } });
      const b = await board();
      expect(b.complete).toBe(false);
      expect(waits).toEqual([]);
      expect(f.count('page@20')).toBe(1);
    },
    30_000,
  );

  it('10. bounded: a page is asked at most 4 times, waiting at most 2 + 4 + 8 s', async () => {
    const f = workday(22, {
      pages: { 20: Array.from({ length: 10 }, () => limited()) },
    });
    await board();
    expect(f.count('page@20')).toBe(wd.RATE_LIMIT_RETRIES + 1);
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(14_000);
  }, 30_000);

  it('11. a page read again after a 429 adds no duplicate posting', async () => {
    workday(22, { pages: { 0: [limited()], 20: [limited()] } });
    const b = await board();
    expect(b.jobs).toHaveLength(22);
    expect(new Set(ids(b.jobs)).size).toBe(22);
  }, 30_000);
});

describe('the posting details', () => {
  it('6. a 429, then success: the posting is accepted and the board complete', async () => {
    workday(3, { details: { 2: [limited()] } });
    const b = await board();
    expect(b.complete).toBe(true);
    expect(ids(b.jobs)).toEqual(['R-1', 'R-2', 'R-3']);
    expect(waits).toEqual([2_000]);
  }, 30_000);

  it('7. a 429 on every retry: the board is INCOMPLETE, so nothing is retired', async () => {
    const f = workday(3, {
      details: { 2: [limited(), limited(), limited(), limited()] },
    });
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.reason).toMatch(/detail/);
    expect(ids(b.jobs)).toEqual(['R-1', 'R-3']);
    expect(f.count('detail 2')).toBe(4);
  }, 30_000);

  it('8. a 404: the posting is gone, and the board stays complete', async () => {
    workday(3, { details: { 2: [status(404)] } });
    const b = await board();
    expect(b.complete).toBe(true);
    expect(ids(b.jobs)).toEqual(['R-1', 'R-3']);
    expect(waits).toEqual([]);
  }, 30_000);

  it.each<[string, Reply]>([
    ['a 500', status(500)],
    ['a timeout', timeout()],
    ['a network error', networkError()],
    ['a Retry-After above the cap', limited('120')],
    ['an unreadable reply (no jobPostingInfo)', ok({})],
    ['a reply that fails to parse', unparsable()],
    ['a 410 (only a 404 counts as gone)', status(410)],
  ])(
    '9. %s: the posting could not be checked, so the board is incomplete',
    async (_what, reply) => {
      workday(3, { details: { 2: [reply] } });
      const b = await board();
      expect(b.complete).toBe(false);
      expect(ids(b.jobs)).toEqual(['R-1', 'R-3']);
    },
    30_000,
  );
});

describe('one crawl, one sync', () => {
  it('11. a page retried to exhaustion still gives exactly one sync call, partial, no duplicates', async () => {
    workday(22, {
      pages: { 20: [limited(), limited(), limited(), limited()] },
    });
    const api = {
      syncCompanyJobs: jest
        .fn()
        .mockResolvedValue({ found: 20, created: 20, removed: 0 }),
    };
    await crawlCompany(
      api,
      {
        companyId: 'c1',
        companyName: 'Fictional Co',
        atsProvider: 'WORKDAY',
        atsIdentifier: ID,
      },
      { WORKDAY: wd.workdayAdapter },
    );
    expect(api.syncCompanyJobs).toHaveBeenCalledTimes(1);
    const [, source, jobs, complete] = api.syncCompanyJobs.mock.calls[0] as [
      string,
      string,
      { externalId: string }[],
      boolean,
    ];
    expect(source).toBe('workday');
    expect(complete).toBe(false);
    expect(new Set(ids(jobs)).size).toBe(jobs.length);
  }, 30_000);
});
