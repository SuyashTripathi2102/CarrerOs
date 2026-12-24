import type { NormalizedJob } from '@careeros/shared';
import { crawlCompany } from '../processors/crawl-company.processor';
import type { BoardFetch } from './types';
import {
  SR_DETAIL_WINDOW,
  decodeCursor,
  detailWindow,
  setSrDetailCursorStore,
  smartrecruitersAdapter,
  srTiming,
} from './smartrecruiters';
import {
  type DetailCursorStore,
  memoryCursorStore,
  redisCursorStore,
  srCursorKey,
} from './sr-detail-cursor';

/**
 * SmartRecruiters' rotating detail window (S1, 2026-12-22). A board of more than 100 postings
 * gets at most 100 detail requests per crawl, in EXTERNAL-ID order from the company's cursor;
 * the cursor moves only after a successful sync (afterSync) and only by compare-and-set. These
 * tests show what is guaranteed (a stable set is fully read within ceil(N/100) crawls; a changing
 * one within 1 + ceil(E/100), E the ids the sweep reads before the posting) and what is not
 * (unrestricted churn ahead of the cursor delays a posting for as long as it lasts). Against a
 * fake SmartRecruiters; no request leaves the process. Every id is fictional.
 */
const idOf = (n: number) => `p${String(n).padStart(5, '0')}`;
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => idOf(from + i));
const posting = (id: string) => ({ id, name: `Fictional Role ${id}` });

/** A board whose listing is `current()` (any order), and details that answer per `detail`. */
function fakeSr(
  current: () => string[],
  detail: (id: string) => number = () => 200,
) {
  const reads: string[] = [];
  const calls: string[] = []; // every detail request, in order
  global.fetch = jest.fn((input: string | URL | Request) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const respond = (status: number, body: unknown = {}) =>
      Promise.resolve({
        ok: status < 300,
        status,
        headers: new Headers(),
        json: () => Promise.resolve(body),
      } as unknown as Response);
    if (url.includes('/postings?')) {
      const all = current();
      const offset = Number(new URL(url).searchParams.get('offset') ?? 0);
      return respond(200, {
        totalFound: all.length,
        content: all.slice(offset, offset + 100).map(posting),
      });
    }
    const id = url.split('/').pop() ?? '';
    calls.push(id);
    const status = detail(id);
    if (status === 200) reads.push(id);
    return respond(status, {
      jobAd: { sections: { a: { title: 'About', text: `Body ${id}` } } },
    });
  });
  return { reads, calls };
}

const realFetch = global.fetch;
const realWait = srTiming.wait;
let store: DetailCursorStore;
beforeEach(() => {
  srTiming.wait = () => Promise.resolve();
  store = memoryCursorStore();
  setSrDetailCursorStore(store);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  global.fetch = realFetch;
  srTiming.wait = realWait;
  jest.restoreAllMocks();
});

/** One crawl as the processor runs it: fetch, then (the sync having succeeded) afterSync. */
async function crawl(synced = true): Promise<BoardFetch> {
  const b = await smartrecruitersAdapter.fetchBoard!('ExampleCorp');
  if (synced) await b.afterSync?.();
  return b;
}
const readIn = (b: BoardFetch) =>
  b.jobs.filter((j) => !j.descriptionUnread).map((j) => j.externalId);
/** The cursor's `after` (the last id processed); `held()` its held posting. */
const cursor = async () =>
  decodeCursor(await store.get(srCursorKey('ExampleCorp'))).after;
const held = async () =>
  decodeCursor(await store.get(srCursorKey('ExampleCorp'))).held;

function shuffled<T>(xs: T[], seed: number): T[] {
  const a = [...xs];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

describe('detailWindow: external-id order, from the cursor, wrapping', () => {
  it('ignores the listing order; a board of 100 or fewer is read in full', () => {
    const ids = shuffled(range(0, 250), 7);
    expect(detailWindow(ids, null)).toEqual(range(0, 100));
    expect(detailWindow(shuffled(ids, 9), null)).toEqual(range(0, 100));
    expect(detailWindow(range(0, 80), idOf(40))).toEqual(range(0, 80));
  });
  it('starts after the cursor and wraps past the end', () => {
    expect(detailWindow(range(0, 250), idOf(199))).toEqual([
      ...range(200, 250),
      ...range(0, 50),
    ]);
  });
  it('a cursor whose id has gone still works: it starts at the next greater id', () => {
    const ids = range(0, 250).filter((id) => id !== idOf(120));
    expect(detailWindow(ids, idOf(120))[0]).toBe(idOf(121));
  });
  it('a cursor past the highest id wraps to the lowest', () => {
    expect(detailWindow(range(0, 250), 'zzz')[0]).toBe(idOf(0));
  });
});

describe('R1, R2. a stable board of 532: every posting read at least once within 6 crawls, in any listing order', () => {
  it('R1. every posting is read at least once within six crawls (100 each; the sixth wraps and re-reads 68), never more than 100 per crawl', async () => {
    const all = range(0, 532);
    const f = fakeSr(() => all);
    const seen = new Set<string>();
    for (let c = 0; c < 6; c++) {
      const before = f.reads.length;
      const b = await crawl();
      const read = readIn(b);
      expect(f.reads.length - before).toBe(SR_DETAIL_WINDOW);
      expect(read).toHaveLength(SR_DETAIL_WINDOW);
      read.forEach((id) => seen.add(id));
    }
    expect(seen.size).toBe(532);
    expect(await cursor()).toBe(idOf(67)); // 6 x 100 = 532 + 68: wrapped
  });

  it('R2. the same windows when the listing order changes on every crawl', async () => {
    const all = range(0, 532);
    let order = all;
    fakeSr(() => order);
    const windows: string[][] = [];
    for (let c = 0; c < 6; c++) {
      order = shuffled(all, c + 1);
      windows.push(readIn(await crawl()).sort());
    }
    setSrDetailCursorStore((store = memoryCursorStore()));
    fakeSr(() => all);
    for (let c = 0; c < 6; c++) {
      expect(readIn(await crawl()).sort()).toEqual(windows[c]);
    }
  });
});

describe('R3. a changing board: the bound 1 + ceil(E / 100) holds (seeded random and adversarial)', () => {
  /**
   * Runs `crawls` crawls over a board changed by `change` before each one. For every posting that
   * stays listed from its first crawl until it is read, it checks: crawls until read
   * <= 1 + ceil(E / 100), E = detail reads by the sweep in between. Returns the postings never
   * read (only possible while churn continues).
   */
  async function sweep(
    initial: string[],
    crawls: number,
    change: (board: string[], c: number, cursorNow: string | null) => string[],
  ) {
    let board = initial;
    fakeSr(() => board);
    const firstListed = new Map<string, number>();
    const readsBefore = new Map<string, number>();
    let totalReads = 0;
    const done = new Set<string>();
    const readsByCrawl: string[][] = [];
    for (let c = 0; c < crawls; c++) {
      board = change(board, c, await cursor());
      const listed = new Set(board);
      for (const id of board) {
        if (!firstListed.has(id)) {
          firstListed.set(id, c);
          readsBefore.set(id, totalReads);
        }
      }
      // A posting that left the board before it was read is out of the guarantee.
      for (const id of [...firstListed.keys()])
        if (!listed.has(id) && !done.has(id)) {
          // If it comes back, its measurement starts again from that crawl.
          firstListed.delete(id);
          readsBefore.delete(id);
        }
      const read = readIn(await crawl());
      expect(new Set(read).size).toBe(read.length);
      expect(read.length).toBe(Math.min(board.length, SR_DETAIL_WINDOW));
      for (const id of read) {
        if (done.has(id) || !firstListed.has(id)) continue;
        done.add(id);
        const from = firstListed.get(id)!;
        const crawlsTaken = c - from + 1;
        const e = totalReads - readsBefore.get(id)!;
        expect(crawlsTaken).toBeLessThanOrEqual(1 + Math.ceil(e / 100));
        // What makes the bound hold: before the sweep reaches the posting, no id is read twice.
        const between = readsByCrawl.slice(from, c).flat();
        expect(new Set(between).size).toBe(between.length);
      }
      totalReads += read.length;
      readsByCrawl.push(read);
    }
    return [...firstListed.keys()].filter((id) => !done.has(id));
  }

  it('100 seeded scenarios of growth and shrinkage, then a quiet period: every posting listed throughout is read, within the bound', async () => {
    for (let seed = 1; seed <= 100; seed++) {
      let s = seed;
      const rnd = (n: number) => {
        s = (s * 1103515245 + 12345) % 2 ** 31;
        return s % n;
      };
      let next = 10_000;
      const unread = await sweep(range(0, 150 + rnd(400)), 24, (b, c) => {
        if (c >= 12) return b; // quiet: the set stops changing
        const removed = new Set(
          Array.from({ length: rnd(60) }, () => b[rnd(b.length)]),
        );
        const added = Array.from({ length: rnd(80) }, () => idOf(next++));
        const out = [...b.filter((id) => !removed.has(id)), ...added];
        return out.length > 700 ? out.slice(0, 700) : out;
      });
      expect(unread).toEqual([]);
    }
    // About 10 s of fake crawls (100 scenarios x 24): an explicit limit, not Jest's 5 s default.
  }, 60_000);

  it('adversarial: 100 new ids just ahead of the cursor on every crawl delay a far posting while it lasts; it is read once the churn stops', async () => {
    const far = idOf(900);
    let wave = 0;
    const unread = await sweep([...range(0, 300), far], 14, (b, c, cur) => {
      if (c === 0 || c > 6 || cur === null) return b;
      // ids sorting right after the cursor: the next window is all of them, again and again
      wave++;
      const fresh = Array.from(
        { length: 100 },
        (_, k) =>
          `${cur}~${String(wave).padStart(2, '0')}${String(k).padStart(3, '0')}`,
      );
      return [...b, ...fresh];
    });
    expect(unread).toEqual([]); // read after the churn stopped, within the E bound
  });

  it('adversarial: ids removed ahead of the cursor only bring a posting sooner', async () => {
    let board = range(0, 532);
    fakeSr(() => board);
    await crawl(); // p00000-p00099; on a stable board p00450 would come in the 5th crawl
    board = board.filter((id) => id <= idOf(100) || id >= idOf(440));
    expect(readIn(await crawl())).toContain(idOf(450)); // the 2nd crawl
  });

  it('a board that shrinks to 80 is read in full; one that grows from 80 to 300 starts from the cursor', async () => {
    let board = range(0, 532);
    fakeSr(() => board);
    await crawl(); // cursor at p00099
    board = range(0, 80);
    expect(readIn(await crawl())).toHaveLength(80);
    board = range(0, 300);
    expect(readIn(await crawl())[0]).toBe(idOf(100)); // after the stored cursor
  });
});

describe('R4. a lost cursor restarts from the lowest id and skips nothing', () => {
  it('after a loss mid-cycle, every posting is still read within ceil(N/100) crawls', async () => {
    const all = range(0, 532);
    fakeSr(() => all);
    await crawl();
    await crawl(); // cursor at p00199
    setSrDetailCursorStore((store = memoryCursorStore())); // lost
    const seen = new Set<string>();
    for (let c = 0; c < 6; c++)
      readIn(await crawl()).forEach((id) => seen.add(id));
    expect(seen.size).toBe(532);
  });

  it('an unreadable cursor reads as none: the window starts at the lowest id', async () => {
    setSrDetailCursorStore({
      get: () => Promise.reject(new Error('connection refused')),
      compareAndSet: () => Promise.resolve(false),
    });
    fakeSr(() => range(0, 300));
    expect(readIn(await crawl())[0]).toBe(idOf(0));
  });
});

describe('R5. failures: no description loss, nothing skipped', () => {
  it('R5a. a detail that fails for the first time stops the window there; the very next crawl retries it first', async () => {
    const all = range(0, 200);
    let failures = 1;
    fakeSr(
      () => all,
      (id) => (id === idOf(42) && failures-- > 0 ? 500 : 200),
    );
    const b1 = await crawl();
    expect(readIn(b1)).toEqual(range(0, 42));
    expect(b1.jobs.find((j) => j.externalId === idOf(42))).toMatchObject({
      description: '',
      descriptionUnread: true, // its stored body is kept by ingest
    });
    expect(await cursor()).toBe(idOf(41));
    expect(await held()).toBe(idOf(42));
    const b2 = await crawl();
    expect(readIn(b2)[0]).toBe(idOf(42)); // retried first, and read
    expect(await held()).toBeNull();
  });

  it('R5b. a detail that fails again on that immediate retry is passed, so the rotation goes on; it is tried again next cycle', async () => {
    const all = range(0, 200);
    let failures = 2;
    fakeSr(
      () => all,
      (id) => (id === idOf(42) && failures-- > 0 ? 500 : 200),
    );
    await crawl(); // stops before p00042
    const b2 = await crawl(); // p00042 fails again: passed
    expect(readIn(b2)).toEqual(range(43, 142));
    expect(await cursor()).toBe(idOf(141));
    expect(await held()).toBeNull();
    await crawl(); // p00142-p00199, p00000-p00041
    expect(readIn(await crawl())[0]).toBe(idOf(42)); // next cycle, read
  });

  it('R5c. a detail that always fails never stalls the rotation: one crawl per cycle stops at it, every other posting is read', async () => {
    const all = range(0, 300);
    fakeSr(
      () => all,
      (id) => (id === idOf(42) ? 500 : 200),
    );
    const reads: string[][] = [];
    for (let c = 0; c < 6; c++) reads.push(readIn(await crawl()));
    expect(reads.map((r) => r.length)).toEqual([42, 99, 100, 100, 0, 99]);
    expect(new Set(reads.flat()).size).toBe(299);
    expect(reads.flat()).not.toContain(idOf(42));
  });

  it('R5d. a held posting that is no longer listed is forgotten', async () => {
    let board = range(0, 200);
    fakeSr(
      () => board,
      (id) => (id === idOf(42) ? 500 : 200),
    );
    await crawl();
    expect(await held()).toBe(idOf(42));
    board = board.filter((id) => id !== idOf(42));
    expect(readIn(await crawl())[0]).toBe(idOf(43));
    expect(await held()).toBeNull();
  });

  it('R5e. the held posting is requested first even when new ids now sort before it; nothing is skipped', async () => {
    let board = range(0, 300);
    let failing = true;
    const f = fakeSr(
      () => board,
      (id) => (id === idOf(42) && failing ? 500 : 200),
    );
    await crawl(); // stops before p00042: after p00041, held p00042
    const fresh = ['p00041a', 'p00041b', 'p00041c'];
    board = [...board, ...fresh]; // sort between the cursor and the held posting
    failing = false;
    const before = f.calls.length;
    const b2 = await crawl();
    expect(f.calls[before]).toBe(idOf(42)); // the very first detail request
    expect(await held()).toBeNull();
    for (const id of fresh) expect(readIn(b2)).toContain(id);
    expect(f.calls.length - before).toBe(SR_DETAIL_WINDOW);
  });

  it('R5f. a held posting now far ahead of the cursor is still requested first; the sweep reads on from the cursor and reaches it again later (re-read, never skipped)', async () => {
    let board = range(0, 300);
    let failing = true;
    const f = fakeSr(
      () => board,
      (id) => (id === idOf(42) && failing ? 500 : 200),
    );
    await crawl(); // after p00041, held p00042
    const fresh = Array.from(
      { length: 150 },
      (_, k) => `p00041~${String(k).padStart(3, '0')}`,
    );
    board = [...board, ...fresh];
    failing = false;
    const before = f.calls.length;
    const b2 = await crawl();
    expect(f.calls[before]).toBe(idOf(42));
    expect(readIn(b2)).toContain(idOf(42));
    expect(await cursor()).toBe(fresh[98]); // the sweep's 99th id: held not counted
    const b3 = await crawl();
    expect(readIn(b3)).toEqual(
      expect.arrayContaining([...fresh.slice(99), idOf(42)]),
    );
  });

  it('R5g. a held posting out of place that fails again is passed: the sweep still runs', async () => {
    let board = range(0, 300);
    const f = fakeSr(
      () => board,
      (id) => (id === idOf(42) ? 500 : 200),
    );
    await crawl();
    board = [...board, 'p00041a'];
    const before = f.calls.length;
    const b2 = await crawl();
    expect(f.calls[before]).toBe(idOf(42));
    expect(readIn(b2)).toHaveLength(SR_DETAIL_WINDOW - 1);
    expect(await held()).toBeNull();
  });

  it('R5h. a held posting out of place that hits a 429 stays held, and nothing else is read that crawl', async () => {
    let board = range(0, 300);
    let status = 500;
    const f = fakeSr(
      () => board,
      (id) => (id === idOf(42) ? status : 200),
    );
    await crawl(); // held p00042
    board = [...board, 'p00041a'];
    status = 429;
    const before = f.calls.length;
    expect(readIn(await crawl())).toEqual([]);
    expect(f.calls.slice(before).every((id) => id === idOf(42))).toBe(true);
    expect(await cursor()).toBe(idOf(41));
    expect(await held()).toBe(idOf(42));
  });

  it('a 429 after the retries stops the window there; the next crawl resumes at that id', async () => {
    const all = range(0, 300);
    let limited = true;
    fakeSr(
      () => all,
      (id) => (id === idOf(30) && limited ? 429 : 200),
    );
    const b = await crawl();
    expect(readIn(b)).toEqual(range(0, 30));
    expect(await cursor()).toBe(idOf(29));
    limited = false;
    expect(readIn(await crawl())[0]).toBe(idOf(30));
  });

  it('a posting rate-limited (429) on two crawls in a row is never passed: each time the window stops before it', async () => {
    const all = range(0, 300);
    let limited = true; // every attempt, retries included, until the test lifts it
    fakeSr(
      () => all,
      (id) => (id === idOf(30) && limited ? 429 : 200),
    );
    expect(readIn(await crawl())).toEqual(range(0, 30));
    expect(readIn(await crawl())).toEqual([]); // 429 again: nothing passed
    expect(await cursor()).toBe(idOf(29));
    limited = false;
    expect(readIn(await crawl())[0]).toBe(idOf(30));
  });

  it('a crawl whose sync failed (no afterSync) saves no progress: the next crawl reads the same window', async () => {
    fakeSr(() => range(0, 300));
    const first = readIn(await crawl(false));
    expect(await cursor()).toBeNull();
    expect(readIn(await crawl())).toEqual(first);
  });

  it('two crawls of one company at once: only one moves the cursor; the other leaves it, so nothing is skipped', async () => {
    fakeSr(() => range(0, 300));
    const [a, b] = await Promise.all([
      smartrecruitersAdapter.fetchBoard!('ExampleCorp'),
      smartrecruitersAdapter.fetchBoard!('ExampleCorp'),
    ]);
    expect(readIn(a)).toEqual(readIn(b));
    await a.afterSync?.();
    await b.afterSync?.();
    expect(await cursor()).toBe(idOf(99));
  });

  it('a stale crawl cannot move the cursor back after others moved it on', async () => {
    fakeSr(() => range(0, 300));
    const stale = await smartrecruitersAdapter.fetchBoard!('ExampleCorp'); // read: no cursor
    await crawl(); // p00000-p00099
    const staleToo = await smartrecruitersAdapter.fetchBoard!('ExampleCorp'); // read: after p00099
    await crawl(); // p00100-p00199
    await stale.afterSync?.(); // expects no cursor: refused
    expect(await cursor()).toBe(idOf(199));
    await staleToo.afterSync?.(); // expects "after p00099": refused
    expect(await cursor()).toBe(idOf(199));
  });
});

describe('a cursor store that times out or fails: the crawl goes on, the cursor does not move', () => {
  /** A fake Redis holding one value; `mode` makes its commands hang or fail. */
  function fakeRedis(mode: {
    get: 'ok' | 'hang';
    eval: 'ok' | 'hang' | 'fail';
  }) {
    const state = { value: null as string | null, evals: 0 };
    const hang = () => new Promise<never>(() => undefined);
    return {
      state,
      redis: {
        get: () =>
          mode.get === 'hang' ? hang() : Promise.resolve(state.value),
        eval: (_s: string, _n: number, ...args: (string | number)[]) => {
          state.evals++;
          if (mode.eval === 'hang') return hang();
          if (mode.eval === 'fail')
            return Promise.reject(new Error('READONLY replica'));
          const [, expected, next] = args as string[];
          if ((state.value ?? '') !== expected) return Promise.resolve(0);
          state.value = next;
          return Promise.resolve(1);
        },
      },
    };
  }
  const JOB = {
    companyId: 'c-example',
    companyName: 'Example Corp',
    atsProvider: 'SMARTRECRUITERS',
    atsIdentifier: 'ExampleCorp',
  };
  const api = {
    syncCompanyJobs: (_c: string, _s: string, jobs: NormalizedJob[]) =>
      Promise.resolve({
        crawlRunId: 'r',
        found: jobs.length,
        created: 0,
        updated: 0,
        removed: 0,
      }),
  };

  it('a cursor read that hangs times out and reads as no cursor: the window starts at the lowest id', async () => {
    const f = fakeRedis({ get: 'hang', eval: 'ok' });
    setSrDetailCursorStore(redisCursorStore(f.redis, 25));
    fakeSr(() => range(0, 300));
    expect(readIn(await crawl(false))[0]).toBe(idOf(0));
  });

  it.each(['hang', 'fail'] as const)(
    'a compare-and-set that %ss: the crawl still succeeds, a warning is logged, the cursor does not move',
    async (evalMode) => {
      const f = fakeRedis({ get: 'ok', eval: evalMode });
      f.state.value = '{"after":"p00099","held":null}';
      setSrDetailCursorStore(redisCursorStore(f.redis, 25));
      fakeSr(() => range(0, 300));
      const warn = jest.spyOn(console, 'warn');
      await expect(crawlCompany(api, JOB)).resolves.toMatchObject({
        found: 300,
      });
      expect(f.state.evals).toBe(1);
      expect(f.state.value).toBe('{"after":"p00099","held":null}');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("could not save the adapter's progress"),
      );
    },
  );
});

describe('decodeCursor: the stored state, and the first format (a plain id)', () => {
  it.each<[string | null, { after: string | null; held: string | null }]>([
    [null, { after: null, held: null }],
    ['', { after: null, held: null }],
    ['{"after":"p00099","held":"p00100"}', { after: 'p00099', held: 'p00100' }],
    ['{"after":null,"held":null}', { after: null, held: null }],
    ['p00099', { after: 'p00099', held: null }],
    // SmartRecruiters' posting ids are numeric: JSON.parse reads them as numbers.
    ['744000012345678', { after: '744000012345678', held: null }],
    ['00123', { after: '00123', held: null }],
    ['true', { after: 'true', held: null }],
    ['{"after":42,"held":null}', { after: null, held: null }],
    ['["p00099"]', { after: '["p00099"]', held: null }],
  ])('%p reads as %p', (raw, state) => {
    expect(decodeCursor(raw)).toEqual(state);
  });

  it('a numeric plain-id cursor keeps its place: the next window starts after it', async () => {
    const ids = Array.from({ length: 300 }, (_, i) => String(744000000000 + i));
    await store.compareAndSet(srCursorKey('ExampleCorp'), null, ids[99]);
    fakeSr(() => ids);
    expect(readIn(await crawl())[0]).toBe(ids[100]);
    expect(await cursor()).toBe(ids[199]);
  });
});

describe('the Redis store: one atomic compare-and-set', () => {
  it('passes the key, the expected value ("" for none), the next value and a TTL to one script', async () => {
    const calls: unknown[][] = [];
    const redis = {
      get: (key: string) => Promise.resolve(key === 'k' ? 'p00099' : null),
      eval: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve(args[3] === '' ? 1 : 0);
      },
    };
    const s = redisCursorStore(redis);
    expect(await s.get('k')).toBe('p00099');
    expect(await s.compareAndSet('k', null, 'p00199')).toBe(true);
    expect(await s.compareAndSet('k', 'p00099', 'p00199')).toBe(false);
    expect(calls[0].slice(1)).toEqual([1, 'k', '', 'p00199', 90 * 24 * 3600]);
    expect(String(calls[0][0])).toContain(
      "redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])",
    );
  });
});
