import {
  SR_PAGE_SIZE,
  smartRecruitersCompleteness,
  smartrecruitersAdapter,
} from './smartrecruiters';

/**
 * 2026-11-23: one listing page (`limit=100`) was treated as the whole board,
 * so every crawl of a company with more than 100 open postings retired the
 * rest. A page is the whole board only when it holds everything `totalFound`
 * counts. All data below is fictional.
 */
describe('smartRecruitersCompleteness', () => {
  it('is complete when the page holds every posting totalFound counts', () => {
    expect(smartRecruitersCompleteness(6, 6)).toEqual({ complete: true });
    expect(smartRecruitersCompleteness(100, 100)).toEqual({ complete: true });
    expect(smartRecruitersCompleteness(0, 0)).toEqual({ complete: true });
  });

  it('is INCOMPLETE when totalFound is larger than the page, so nothing is retired', () => {
    const r = smartRecruitersCompleteness(532, SR_PAGE_SIZE);
    expect(r.complete).toBe(false);
    expect(r).toHaveProperty(
      'reason',
      'listed 100 of totalFound 532 (one page of 100)',
    );
  });

  it('without totalFound, trusts a short page and distrusts a full one', () => {
    expect(smartRecruitersCompleteness(undefined, 40)).toEqual({
      complete: true,
    });
    expect(smartRecruitersCompleteness(undefined, SR_PAGE_SIZE).complete).toBe(
      false,
    );
    expect(smartRecruitersCompleteness(Number.NaN, SR_PAGE_SIZE).complete).toBe(
      false,
    );
  });
});

describe('smartrecruitersAdapter.fetchBoard', () => {
  const realFetch = global.fetch;
  let calls: string[];

  function mockBoard(totalFound: number | undefined, ids: string[]) {
    calls = [];
    global.fetch = jest.fn((input: string | URL | Request) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      calls.push(url);
      const body = url.includes('/postings?')
        ? {
            totalFound,
            content: ids.map((id) => ({
              id,
              name: `Fictional Role ${id}`,
              location: { city: 'Exampleville', country: 'in' },
            })),
          }
        : {
            jobAd: {
              sections: { a: { title: 'About', text: '<p>Fictional.</p>' } },
            },
          };
      return Promise.resolve(
        new Response(JSON.stringify(body), { status: 200 }),
      );
    }) as typeof fetch;
  }

  afterEach(() => {
    global.fetch = realFetch;
  });

  it('is exposed, so the crawl processor uses it instead of assuming a complete board', () => {
    expect(typeof smartrecruitersAdapter.fetchBoard).toBe('function');
  });

  it('reports a board bigger than its page as incomplete, with the postings it saw', async () => {
    mockBoard(7, ['p1', 'p2', 'p3']);
    const board = await smartrecruitersAdapter.fetchBoard!('acme-example');
    expect(board.complete).toBe(false);
    expect(board.reason).toBe('listed 3 of totalFound 7 (one page of 100)');
    expect(board.jobs.map((j) => j.externalId)).toEqual(['p1', 'p2', 'p3']);
    // Still exactly one listing request: no extra paging traffic.
    expect(calls.filter((u) => u.includes('/postings?'))).toHaveLength(1);
  });

  it('reports a fully seen board as complete, with descriptions as before', async () => {
    mockBoard(2, ['p1', 'p2']);
    const board = await smartrecruitersAdapter.fetchBoard!('acme-example');
    expect(board).toMatchObject({ complete: true });
    expect(board.jobs).toHaveLength(2);
    expect(board.jobs[0]).toMatchObject({
      country: 'IN',
      location: 'Exampleville',
    });
    expect(board.jobs[0].description).toContain('Fictional.');
  });

  it('fetchJobs returns the same postings', async () => {
    mockBoard(2, ['p1', 'p2']);
    const jobs = await smartrecruitersAdapter.fetchJobs('acme-example');
    expect(jobs.map((j) => j.externalId)).toEqual(['p1', 'p2']);
  });
});
