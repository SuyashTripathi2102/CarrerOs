import type { NormalizedJob } from '@careeros/shared';
import { srTiming } from '../adapters/smartrecruiters';
import type { AtsAdapter } from '../adapters/types';
import { crawlCompany } from './crawl-company.processor';

/**
 * The link between an adapter's board completeness and the API's retirement
 * decision. 2026-11-23: SmartRecruiters read one page of 100 and the pipeline
 * treated it as the whole board, so every crawl of a larger company retired the
 * rest. The API side (retire nothing for a partial walk, retire genuinely
 * missing jobs for a complete one) is covered by crawl-reconciliation.spec.ts
 * and, against a real database, retirement-guard.int.spec.ts (R1-T06/T08,
 * R1-T01/T03). This spec covers the hand-off between them.
 *
 * The SmartRecruiters responses below follow the public Posting API's response
 * shape (offset, limit, totalFound, content[]). Every value is fictional, and
 * no live request is made: fetch is replaced for each test.
 */

type Sync = (
  companyId: string,
  source: string,
  jobs: NormalizedJob[],
  boardComplete?: boolean,
) => Promise<{ found: number; created: number; removed: number }>;

function fakeApi() {
  const calls: { source: string; jobs: number; boardComplete?: boolean }[] = [];
  const syncCompanyJobs: Sync = (_companyId, source, jobs, boardComplete) => {
    calls.push({ source, jobs: jobs.length, boardComplete });
    return Promise.resolve({ found: jobs.length, created: 0, removed: 0 });
  };
  return { api: { syncCompanyJobs } as never, calls };
}

function srPosting(i: number) {
  return {
    id: `74400000${String(i).padStart(5, '0')}`,
    uuid: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    name: `Fictional Engineer ${i}`,
    refNumber: `REF${i}`,
    company: { identifier: 'ExampleCorp', name: 'Example Corp' },
    releasedDate: '2026-11-20T09:30:00.000Z',
    location: {
      city: 'Exampleville',
      region: 'EX',
      country: 'in',
      remote: false,
      hybrid: false,
    },
  };
}

const realFetch = global.fetch;
let listingRequests: string[];

/**
 * The listing serves `count` postings, 100 per page by `offset`, and reports `totalFound`; details
 * 404 (fast, and descriptions are not under test).
 */
function mockSmartRecruiters(totalFound: number, count: number) {
  listingRequests = [];
  global.fetch = jest.fn((input: string | URL | Request) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.includes('/postings?')) {
      listingRequests.push(url);
      const offset = Number(new URL(url).searchParams.get('offset') ?? 0);
      const content = Array.from({ length: count }, (_, i) =>
        srPosting(i),
      ).slice(offset, offset + 100);
      const body = { offset, limit: 100, totalFound, content };
      return Promise.resolve(
        new Response(JSON.stringify(body), { status: 200 }),
      );
    }
    return Promise.resolve(
      new Response('{"message":"not found"}', { status: 404 }),
    );
  }) as typeof fetch;
}

const SR_JOB = {
  companyId: 'c-example',
  companyName: 'Example Corp',
  atsProvider: 'SMARTRECRUITERS',
  atsIdentifier: 'ExampleCorp',
};

describe('crawlCompany: board completeness reaches the API', () => {
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;
  const realWait = srTiming.wait;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    srTiming.wait = () => Promise.resolve(); // no test sleeps
  });
  afterEach(() => {
    global.fetch = realFetch;
    srTiming.wait = realWait;
    warn.mockRestore();
    log.mockRestore();
  });

  // Until 2026-12-22 the adapter read one page and this test pinned that ("no extra paging
  // traffic"). It now pages (S1): a board it can walk in full twice, agreeing, is complete; one
  // whose pages run out before totalFound is still incomplete, so nothing is retired.
  it('a board of 532 over six pages, both walks agreeing: ingests all 532, marked COMPLETE', async () => {
    mockSmartRecruiters(532, 532);
    const { api, calls } = fakeApi();
    await crawlCompany(api, SR_JOB);
    expect(calls).toEqual([
      { source: 'smartrecruiters', jobs: 532, boardComplete: true },
    ]);
    expect(listingRequests).toHaveLength(12); // 6 pages, walked twice
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('PARTIAL board'),
    );
  });

  it('a full first page of 100 when totalFound is 532 but no more pages come: ingests the 100, marked INCOMPLETE, so nothing is retired', async () => {
    mockSmartRecruiters(532, 100);
    const { api, calls } = fakeApi();
    await crawlCompany(api, SR_JOB);
    expect(calls).toEqual([
      { source: 'smartrecruiters', jobs: 100, boardComplete: false },
    ]);
    expect(listingRequests).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'PARTIAL board (an empty page at offset 100 before totalFound 532',
      ),
    );
  });

  it('a board the page holds completely: marked COMPLETE, so genuinely missing jobs can still be retired', async () => {
    mockSmartRecruiters(6, 6);
    const { api, calls } = fakeApi();
    await crawlCompany(api, SR_JOB);
    expect(calls).toEqual([
      { source: 'smartrecruiters', jobs: 6, boardComplete: true },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('an adapter without fetchBoard is still treated as complete (other ATS adapters unchanged)', async () => {
    const plain: AtsAdapter = {
      source: 'example-ats',
      fetchJobs: () =>
        Promise.resolve([
          {
            externalId: 'x1',
            title: 'Fictional Role',
            description: '',
            url: 'https://example.invalid/x1',
          },
        ] as NormalizedJob[]),
    };
    const { api, calls } = fakeApi();
    await crawlCompany(
      api,
      { ...SR_JOB, atsProvider: 'EXAMPLE' },
      { EXAMPLE: plain },
    );
    expect(calls).toEqual([
      { source: 'example-ats', jobs: 1, boardComplete: true },
    ]);
  });

  it('a failed first listing request fails the crawl: no sync, so nothing is retired', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve(new Response('busy', { status: 503 })),
    ) as typeof fetch;
    const { api, calls } = fakeApi();
    await expect(crawlCompany(api, SR_JOB)).rejects.toThrow('503');
    expect(calls).toEqual([]);
  });

  it('an unknown provider throws, as before', async () => {
    const { api } = fakeApi();
    await expect(
      crawlCompany(api, { ...SR_JOB, atsProvider: 'NOPE' }),
    ).rejects.toThrow('No adapter for ATS provider NOPE');
  });
});
