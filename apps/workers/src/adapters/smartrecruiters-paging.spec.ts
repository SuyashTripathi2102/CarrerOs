import type { NormalizedJob } from '@careeros/shared';
import { crawlCompany } from '../processors/crawl-company.processor';
import {
  SR_MAX_PAGES,
  setSrDetailCursorStore,
  smartrecruitersAdapter,
  srTiming,
} from './smartrecruiters';
import { memoryCursorStore } from './sr-detail-cursor';

/**
 * SmartRecruiters paging (S1, 2026-12-22). The public listing API pages by `limit` (at most 100)
 * and `offset` only: no sort, no cursor, no snapshot. A board larger than one page is walked
 * twice and is complete only if both walks reach the end and agree exactly; anything uncertain is
 * incomplete, so nothing is retired. Against a fake SmartRecruiters (global fetch replaced; no
 * request leaves the process), waits recorded instead of slept. Every posting is fictional.
 */
type Reply =
  | { status?: number; body?: unknown; retryAfter?: string; badJson?: true }
  | Error;

const posting = (id: string) => ({
  id,
  name: `Fictional Role ${id}`,
  releasedDate: '2026-12-01T00:00:00.000Z',
  location: { city: 'Exampleville', country: 'in' },
});
const idsFrom = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => `p${String(from + i).padStart(5, '0')}`);
/** A listing serving `all` 100 per page by offset, reporting `totalFound` (omitted if undefined). */
const pagesOf =
  (all: string[], totalFound: number | undefined = all.length) =>
  (offset: number): Reply => ({
    body: {
      ...(totalFound === undefined ? {} : { totalFound }),
      offset,
      limit: 100,
      content: all.slice(offset, offset + 100).map(posting),
    },
  });
const timeoutError = () =>
  Object.assign(new Error('The operation was aborted due to timeout'), {
    name: 'TimeoutError',
  });

let waits: number[];
function fakeSr(
  listing: (offset: number, request: number) => Reply,
  detail: (id: string) => Reply = (id) => ({
    body: {
      jobAd: {
        sections: { a: { title: 'About', text: `<p>Body ${id}.</p>` } },
      },
      applyUrl: `https://jobs.example.invalid/apply/${id}`,
    },
  }),
) {
  const listCalls: number[] = [];
  const detailCalls: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  global.fetch = jest.fn(async (input: string | URL | Request) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await Promise.resolve();
      let r: Reply;
      if (url.includes('/postings?')) {
        const offset = Number(new URL(url).searchParams.get('offset') ?? 0);
        listCalls.push(offset);
        r = listing(offset, listCalls.length);
      } else {
        const id = url.split('/').pop() ?? '';
        detailCalls.push(id);
        r = detail(id);
      }
      if (r instanceof Error) throw r;
      const reply = r;
      return {
        ok: (reply.status ?? 200) < 300,
        status: reply.status ?? 200,
        headers: new Headers(
          reply.retryAfter ? { 'retry-after': reply.retryAfter } : {},
        ),
        json: () =>
          reply.badJson
            ? Promise.reject(new SyntaxError('Unexpected token <'))
            : Promise.resolve(reply.body ?? {}),
      } as unknown as Response;
    } finally {
      inFlight--;
    }
  });
  return { listCalls, detailCalls, maxInFlight: () => maxInFlight };
}

const realFetch = global.fetch;
const realWait = srTiming.wait;
beforeEach(() => {
  waits = [];
  srTiming.wait = (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  };
  setSrDetailCursorStore(memoryCursorStore());
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  global.fetch = realFetch;
  srTiming.wait = realWait;
  jest.restoreAllMocks();
});

const board = () => smartrecruitersAdapter.fetchBoard!('ExampleCorp');
const distinct = (jobs: NormalizedJob[]) =>
  new Set(jobs.map((j) => j.externalId)).size;
const retryWaits = () => waits.filter((ms) => ms >= 1_000);

describe('paging: complete only when two walks reach the end and agree', () => {
  it('A1. 532 postings over 6 pages, walked twice: complete, 12 list requests, no duplicate', async () => {
    const f = fakeSr(pagesOf(idsFrom(532)));
    const b = await board();
    expect(b.complete).toBe(true);
    expect(b.jobs).toHaveLength(532);
    expect(distinct(b.jobs)).toBe(532);
    expect(f.listCalls).toEqual([
      0, 100, 200, 300, 400, 500, 0, 100, 200, 300, 400, 500,
    ]);
  });

  it('A2a. a separate crawl of a board of exactly 100 (one page): complete, one list request', async () => {
    const f = fakeSr(pagesOf(idsFrom(100)));
    const b = await board();
    expect(b.complete).toBe(true);
    expect(b.jobs).toHaveLength(100);
    expect(f.listCalls).toEqual([0]);
  });

  it('A2b. a separate crawl of a board of 200 (two pages, two agreeing walks): complete', async () => {
    const f = fakeSr(pagesOf(idsFrom(200)));
    const b = await board();
    expect(b.complete).toBe(true);
    expect(b.jobs).toHaveLength(200);
    expect(f.listCalls).toEqual([0, 100, 0, 100]);
  });

  it(`A3. the page cap (${SR_MAX_PAGES} pages): what was seen, incomplete, the cap named`, async () => {
    fakeSr(pagesOf(idsFrom(5_000)));
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.jobs).toHaveLength(SR_MAX_PAGES * 100);
    expect(b.reason).toContain(`page cap (${SR_MAX_PAGES} pages)`);
  });

  it('A4. an empty page 3 of 6: pages 1-2 kept, incomplete', async () => {
    const all = idsFrom(532);
    fakeSr((offset) =>
      offset === 200 ? pagesOf([], 532)(0) : pagesOf(all)(offset),
    );
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.jobs).toHaveLength(200);
    expect(b.reason).toContain('empty page at offset 200');
  });

  it('A5. page 2 repeats page 1: 100 postings, no duplicate, incomplete', async () => {
    const all = idsFrom(532);
    fakeSr((offset) => pagesOf(all)(offset === 100 ? 0 : offset));
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.jobs).toHaveLength(100);
    expect(distinct(b.jobs)).toBe(100);
    expect(b.reason).toContain('repeated');
  });

  it('A6. totalFound 300 on page 1, 301 on page 2: incomplete', async () => {
    const all = idsFrom(300);
    fakeSr((offset) => pagesOf(all, offset === 0 ? 300 : 301)(offset));
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.reason).toContain('totalFound changed from 300 to 301');
  });

  it('A7. the listing changes during walk 1 (one removed, one added, same total): the distinct count reaches totalFound, but the walks differ: incomplete', async () => {
    let all = idsFrom(250);
    fakeSr((offset, request) => {
      const reply = pagesOf(all)(offset);
      if (request === 1) {
        // After page 1 is served: p00050 (already read) closes, p09999 opens at the end.
        all = [...all.filter((id) => id !== 'p00050'), 'p09999'];
      }
      return reply;
    });
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.reason).toContain('the listing changed between the walks');
    // Walk 1 skipped p00100 (it moved onto page 1 after page 1 was read); walk 2 saw it.
    expect(b.jobs.map((j) => j.externalId)).toContain('p00100');
  });

  it.each<[string, Reply]>([
    ['a 500', { status: 500 }],
    ['a timeout', timeoutError()],
    ['a network error', new TypeError('fetch failed')],
    ['an unreadable reply', { badJson: true }],
  ])(
    'A8. %s on page 3: pages 1-2 kept, incomplete, the page named',
    async (_what, reply) => {
      const all = idsFrom(532);
      fakeSr((offset) => (offset === 200 ? reply : pagesOf(all)(offset)));
      const b = await board();
      expect(b.complete).toBe(false);
      expect(b.jobs).toHaveLength(200);
      expect(b.reason).toContain('offset 200 failed');
    },
  );

  it("A8c. the second walk's first request failing: incomplete, walk 1's postings kept (it does not throw)", async () => {
    const all = idsFrom(532);
    const f = fakeSr((offset, request) =>
      request === 7 ? { status: 503 } : pagesOf(all)(offset),
    );
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.jobs).toHaveLength(532);
    expect(b.reason).toContain(
      'the second walk did not finish: the listing page at offset 0 failed',
    );
    expect(f.listCalls).toEqual([0, 100, 200, 300, 400, 500, 0]);
  });

  it('A8b. page 1 failing throws: the crawl fails, nothing is synced', async () => {
    fakeSr(() => ({ status: 500 }));
    await expect(board()).rejects.toThrow('-> 500');
  });

  it('A9a. a 429 on page 2, then success: complete after a 2 s wait', async () => {
    const all = idsFrom(200);
    let limited = false;
    fakeSr((offset) => {
      if (offset === 100 && !limited) {
        limited = true;
        return { status: 429 };
      }
      return pagesOf(all)(offset);
    });
    const b = await board();
    expect(b.complete).toBe(true);
    expect(retryWaits()).toEqual([2_000]);
  });

  it('A9b. a 429 on every retry of page 2: incomplete, the 429 named, 2 + 4 + 8 s waited', async () => {
    const all = idsFrom(200);
    fakeSr((offset) =>
      offset === 100 ? { status: 429 } : pagesOf(all)(offset),
    );
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.reason).toContain('-> 429');
    expect(retryWaits()).toEqual([2_000, 4_000, 8_000]);
  });

  it('A9c. Retry-After 7 is waited out exactly; Retry-After 120 is not retried early: incomplete', async () => {
    const all = idsFrom(200);
    let first = true;
    fakeSr((offset) => {
      if (offset === 100 && first) {
        first = false;
        return { status: 429, retryAfter: '7' };
      }
      return pagesOf(all)(offset);
    });
    expect((await board()).complete).toBe(true);
    expect(retryWaits()).toEqual([7_000]);

    waits = [];
    fakeSr((offset) =>
      offset === 100
        ? { status: 429, retryAfter: '120' }
        : pagesOf(all)(offset),
    );
    const b = await board();
    expect(b.complete).toBe(false);
    expect(retryWaits()).toEqual([]);
  });

  it('A10a. no totalFound: pages of 100, 100, 40, the same in both walks: complete', async () => {
    const f = fakeSr(pagesOf(idsFrom(240), undefined));
    const b = await board();
    expect(b.complete).toBe(true);
    expect(b.jobs).toHaveLength(240);
    expect(f.listCalls).toEqual([0, 100, 200, 0, 100, 200]);
  });

  it('A10b. no totalFound and full pages up to the cap: incomplete', async () => {
    fakeSr(pagesOf(idsFrom(5_000), undefined));
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.reason).toContain('page cap');
  });

  it('A11a. a posting opens between walk 1 and walk 2: incomplete', async () => {
    let all = idsFrom(250);
    fakeSr((offset, request) => {
      if (request === 4) all = [...all, 'p09999']; // walk 2's first request
      return pagesOf(all)(offset);
    });
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.reason).toContain('totalFound differs between the walks');
  });

  it('A11b. one closes and one opens between the walks (same total): incomplete, ids compared one by one', async () => {
    let all = idsFrom(250);
    fakeSr((offset, request) => {
      if (request === 4)
        all = [...all.filter((id) => id !== 'p00010'), 'p09999'];
      return pagesOf(all)(offset);
    });
    const b = await board();
    expect(b.complete).toBe(false);
    expect(b.reason).toContain(
      'the listing changed between the walks (1 id(s) only in the first, 1 only in the second)',
    );
  });

  it('A12. one request at a time: list pages and details never overlap', async () => {
    const f = fakeSr(pagesOf(idsFrom(532)));
    await board();
    expect(f.maxInFlight()).toBe(1);
    expect(f.detailCalls).toHaveLength(100);
  });
});

describe('C1. through crawlCompany: an incomplete board syncs once, as incomplete; page 1 failing syncs nothing', () => {
  const JOB = {
    companyId: 'c-example',
    companyName: 'Example Corp',
    atsProvider: 'SMARTRECRUITERS',
    atsIdentifier: 'ExampleCorp',
  };
  function api() {
    const calls: { jobs: number; complete: boolean | undefined }[] = [];
    return {
      calls,
      api: {
        syncCompanyJobs: (
          _id: string,
          _source: string,
          jobs: NormalizedJob[],
          complete?: boolean,
        ) => {
          calls.push({ jobs: jobs.length, complete });
          return Promise.resolve({
            crawlRunId: 'r',
            found: jobs.length,
            created: 0,
            updated: 0,
            removed: 0,
          });
        },
      },
    };
  }
  const all = idsFrom(532);
  it.each<[string, (offset: number, request: number) => Reply]>([
    ['the page cap', pagesOf(idsFrom(5_000))],
    [
      'an empty page',
      (o) => (o === 200 ? pagesOf([], 532)(0) : pagesOf(all)(o)),
    ],
    ['a repeated page', (o) => pagesOf(all)(o === 100 ? 0 : o)],
    ['totalFound changing', (o) => pagesOf(all, o === 0 ? 532 : 533)(o)],
    [
      'a later page failing',
      (o) => (o === 200 ? { status: 503 } : pagesOf(all)(o)),
    ],
    [
      'a 429 after the retries',
      (o) => (o === 200 ? { status: 429 } : pagesOf(all)(o)),
    ],
    [
      'a second walk that ends short',
      (o, request) =>
        pagesOf(
          request > 6 ? all.filter((id) => id !== 'p00001') : all,
          532,
        )(o),
    ],
  ])('%s: exactly one sync, complete = false', async (_what, listing) => {
    fakeSr(listing);
    const { api: fake, calls } = api();
    await crawlCompany(fake, JOB);
    expect(calls).toHaveLength(1);
    expect(calls[0].complete).toBe(false);
  });

  it("the second walk's first request failing: walk 1's postings synced once, as incomplete (only the crawl's very first request rejects)", async () => {
    fakeSr((o, request) => (request === 7 ? { status: 503 } : pagesOf(all)(o)));
    const { api: fake, calls } = api();
    await crawlCompany(fake, JOB);
    expect(calls).toEqual([{ jobs: 532, complete: false }]);
  });

  it('page 1 failing: the crawl rejects and nothing is synced', async () => {
    fakeSr(() => ({ status: 500 }));
    const { api: fake, calls } = api();
    await expect(crawlCompany(fake, JOB)).rejects.toThrow('-> 500');
    expect(calls).toHaveLength(0);
  });
});
