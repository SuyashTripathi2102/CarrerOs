import type { NormalizedJob } from '@careeros/shared';
import { htmlToText } from './html';
import {
  HttpStatusError,
  isRateLimited,
  retryAfterSeconds,
  withRateLimitRetry,
} from './http-retry';
import {
  type DetailCursorStore,
  memoryCursorStore,
  srCursorKey,
} from './sr-detail-cursor';
import { AtsAdapter, BoardFetch, capDescription, USER_AGENT } from './types';

interface SrPosting {
  id: string;
  name: string;
  releasedDate?: string;
  location?: {
    city?: string;
    country?: string;
    remote?: boolean;
    hybrid?: boolean;
  };
  company?: { identifier?: string };
}

interface SrPostingDetail {
  jobAd?: {
    sections?: Record<string, { title?: string; text?: string }>;
  };
  applyUrl?: string;
}

/** SmartRecruiters' listing API returns at most 100 postings per request. */
export const SR_PAGE_SIZE = 100;
/** Detail requests per crawl (one per posting): the rotating window. Stay polite. */
export const SR_DETAIL_WINDOW = 100;
const DETAIL_DELAY_MS = 300;
const PAGE_DELAY_MS = 300;
const LIST_TIMEOUT_MS = 20_000;
const DETAIL_TIMEOUT_MS = 15_000;
/** Listing pages per walk. A walk that reaches it is incomplete. Largest board seen: 532. */
export const SR_MAX_PAGES = Number(process.env.SR_MAX_PAGES ?? 20);

interface SrListPage {
  content?: SrPosting[];
  totalFound?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Every wait (between requests, before a 429 retry). Tests replace `wait`, so no test sleeps. */
export const srTiming = { wait: (ms: number) => sleep(ms) };

let cursorStore: DetailCursorStore = memoryCursorStore();
/** The crawl worker sets the Redis-backed store at startup; tests set a fresh memory store. */
export function setSrDetailCursorStore(store: DetailCursorStore): void {
  cursorStore = store;
}

/**
 * Did ONE listing response see the company's whole board? Used when the board fits on one page
 * (a short first page, or `totalFound` at most one page): a single response is one snapshot. A
 * page is the whole board only when it holds everything `totalFound` counts. Without
 * `totalFound`, a short page is the end of the listing; a full one may not be.
 *
 * Until 2026-11-23 the adapter read one page and the pipeline treated it as the whole board:
 * in 72 h, 740 crawls found exactly 100 jobs and retired 22,895, and one company reported
 * `totalFound: 532`. Larger boards are now walked page by page (fetchSmartRecruitersBoard).
 */
export function smartRecruitersCompleteness(
  totalFound: number | undefined,
  listed: number,
): { complete: true } | { complete: false; reason: string } {
  if (typeof totalFound !== 'number' || !Number.isFinite(totalFound)) {
    return listed < SR_PAGE_SIZE
      ? { complete: true }
      : {
          complete: false,
          reason: `a full page of ${listed} without totalFound`,
        };
  }
  if (listed >= totalFound) return { complete: true };
  return {
    complete: false,
    reason: `listed ${listed} of totalFound ${totalFound} (one page of ${SR_PAGE_SIZE})`,
  };
}

async function srGet<T>(url: string, timeoutMs: number): Promise<T> {
  const res = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new HttpStatusError(
      res.status,
      retryAfterSeconds(res.headers?.get?.('retry-after') ?? null),
      `GET ${url} -> ${res.status}`,
    );
  }
  return (await res.json()) as T;
}

const get = <T>(url: string, timeoutMs: number, label: string) =>
  withRateLimitRetry(
    () => srGet<T>(url, timeoutMs),
    label,
    (ms) => srTiming.wait(ms),
    '[smartrecruiters]',
  );

const finite = (n: unknown): number | undefined =>
  typeof n === 'number' && Number.isFinite(n) ? n : undefined;
const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

interface Walk {
  /** First occurrence per id, in listing order. */
  postings: SrPosting[];
  ids: Set<string>;
  /** `totalFound` of the walk's first page. */
  totalFound: number | undefined;
  /** True only when the walk reached the end of the listing consistently. */
  ended: boolean;
  reason?: string;
}

/**
 * One walk of the listing, page by page (offset paging: the API has no sort, cursor or snapshot,
 * so a single walk cannot prove coverage on its own; see fetchSmartRecruitersBoard). It stops,
 * NOT ended, on anything that makes coverage uncertain: a failed page, `totalFound` changing or
 * missing on a later page, an empty or short page before `totalFound`, a page adding no new id,
 * more distinct postings than `totalFound`, or the page cap.
 */
async function walkListing(
  base: string,
  companyId: string,
  firstPage?: SrListPage,
): Promise<Walk> {
  const ids = new Set<string>();
  const postings: SrPosting[] = [];
  let totalFound: number | undefined;
  const stop = (reason: string): Walk => ({
    postings,
    ids,
    totalFound,
    ended: false,
    reason,
  });
  const end = (): Walk => ({ postings, ids, totalFound, ended: true });

  for (let page = 0; ; page++) {
    const offset = page * SR_PAGE_SIZE;
    let list: SrListPage;
    if (page === 0 && firstPage) {
      list = firstPage;
    } else {
      if (page > 0) await srTiming.wait(PAGE_DELAY_MS);
      try {
        list = await get<SrListPage>(
          page === 0
            ? `${base}?limit=${SR_PAGE_SIZE}`
            : `${base}?limit=${SR_PAGE_SIZE}&offset=${offset}`,
          LIST_TIMEOUT_MS,
          `${companyId} list @${offset}`,
        );
      } catch (err) {
        return stop(
          `the listing page at offset ${offset} failed: ${message(err)}`,
        );
      }
    }

    const pageTotal = finite(list.totalFound);
    if (page === 0) totalFound = pageTotal;
    else if (pageTotal !== totalFound) {
      return stop(
        `totalFound changed from ${totalFound} to ${pageTotal} at offset ${offset}`,
      );
    }
    if (!Array.isArray(list.content)) {
      return stop(`the page at offset ${offset} had no list of postings`);
    }
    const content = list.content;
    let added = 0;
    for (const p of content) {
      if (!p || typeof p.id !== 'string' || p.id === '' || ids.has(p.id))
        continue;
      ids.add(p.id);
      postings.push(p);
      added++;
    }
    const short = content.length < SR_PAGE_SIZE;

    if (totalFound !== undefined) {
      if (ids.size > totalFound) {
        return stop(
          `more distinct postings (${ids.size}) than totalFound ${totalFound} at offset ${offset}`,
        );
      }
      if (ids.size === totalFound) return end();
      if (content.length === 0)
        return stop(
          `an empty page at offset ${offset} before totalFound ${totalFound}`,
        );
      if (added === 0)
        return stop(
          `the page at offset ${offset} repeated postings already seen`,
        );
      if (short)
        return stop(
          `a short page at offset ${offset}: ${ids.size} of totalFound ${totalFound}`,
        );
    } else {
      if (content.length === 0) return end();
      if (added === 0)
        return stop(
          `the page at offset ${offset} repeated postings already seen`,
        );
      if (short) return end();
    }
    if (page + 1 >= SR_MAX_PAGES) {
      return stop(
        `the page cap (${SR_MAX_PAGES} pages) was reached before the end of the listing`,
      );
    }
  }
}

const sameIds = (a: Set<string>, b: Set<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

/** Code-unit order: the same on every machine and in every locale. */
const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Which postings get a detail request this crawl. A board of at most SR_DETAIL_WINDOW postings is
 * read in full, as before. A larger one is read through a window of SR_DETAIL_WINDOW ids that
 * rotates in EXTERNAL-ID order, not listing order (the API does not state its order): it starts
 * at the first id after the company's cursor, wrapping past the end. Exported for tests.
 */
export function detailWindow(ids: string[], cursor: string | null): string[] {
  const sorted = [...ids].sort(byId);
  if (sorted.length <= SR_DETAIL_WINDOW) return sorted;
  const after =
    cursor === null ? -1 : sorted.findIndex((id) => byId(id, cursor) > 0);
  const start = after < 0 ? 0 : after;
  return Array.from(
    { length: SR_DETAIL_WINDOW },
    (_, k) => sorted[(start + k) % sorted.length],
  );
}

/**
 * The cursor's stored state (one string, so the compare-and-set compares all of it):
 * `after`, the last external id processed (read, or passed after its retry failed); and `held`,
 * a posting whose detail failed once, so the window stopped just before it and the next crawl
 * retries it first.
 */
interface CursorState {
  after: string | null;
  held: string | null;
}
const encodeCursor = (s: CursorState) =>
  JSON.stringify({ after: s.after, held: s.held });
/**
 * Missing: no cursor. A stored object with valid fields is the state. Anything that is not a JSON
 * object is a plain id from the first format and reads as `after`, kept exactly as stored: that
 * includes numeric ids such as "744000012345678" (SmartRecruiters' posting ids are numeric), which
 * JSON.parse reads as numbers. An object with invalid fields reads as no cursor.
 */
export function decodeCursor(raw: string | null): CursorState {
  if (raw === null || raw === '') return { after: null, held: null };
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { after: raw, held: null };
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v))
    return { after: raw, held: null };
  const o = v as { after?: unknown; held?: unknown };
  const ok = (x: unknown): x is string | null =>
    x === null || (typeof x === 'string' && x !== '');
  return ok(o.after) && ok(o.held)
    ? { after: o.after, held: o.held }
    : { after: null, held: null };
}

/**
 * The detail window and its cursor.
 *
 * The cursor (per company, DetailCursorStore, see CursorState) is moved only by `afterSync`,
 * which the crawl processor runs after the API accepted the jobs, and only by compare-and-set
 * from the exact value read here. So:
 * - a crawl that fails anywhere before that saves no progress, and the next crawl reads the same
 *   window again;
 * - a detail that fails (404, 5xx, timeout, network, unreadable) for the first time stops the
 *   window just before it: the posting is sent unread (its stored body is kept, see
 *   `descriptionUnread`) and is "held". The next crawl requests the held posting before any other,
 *   even if the listing changed and other ids now sort before it. If that immediate retry fails
 *   too, the posting is passed, so one permanently failing detail cannot stall the rotation; it is
 *   tried again next cycle. A 429 on the retry keeps it held;
 * - a 429 after the retries stops the window there: the cursor moves only past what was
 *   processed, so nothing after it is skipped;
 * - a lost, unreadable or timed-out cursor reads as none: the sweep restarts from the lowest id,
 *   and its compare-and-set (expecting no cursor) cannot move a cursor that does exist.
 * A board of at most SR_DETAIL_WINDOW postings uses no cursor: it is read in full every crawl, so
 * a failed detail is simply retried on the next one.
 *
 * What is guaranteed: with a stable set of N postings, every one is read at least once within
 * ceil(N / 100) consecutive crawls that are not cut short (by a 429, or by a first detail
 * failure, which costs one crawl per failing posting per cycle). With a changing set, a posting P
 * listed throughout is read within 1 + ceil(E / 100) such crawls, E being the number of distinct
 * ids the sweep reads before it reaches P (each such crawl that does not reach P reads 100 ids
 * between the cursor and P, never one twice). E is not bounded under unrestricted churn: ids
 * added just ahead of the cursor on every crawl delay P for as long as that continues.
 */
async function readDetails(
  base: string,
  companyId: string,
  postings: SrPosting[],
): Promise<{
  read: Map<string, { description: string; applyUrl?: string }>;
  afterSync?: () => Promise<void>;
}> {
  const read = new Map<string, { description: string; applyUrl?: string }>();
  const ids = postings.map((p) => p.id);
  const rotating = ids.length > SR_DETAIL_WINDOW;
  const key = srCursorKey(companyId);
  let raw: string | null = null;
  if (rotating) {
    try {
      raw = await cursorStore.get(key);
    } catch (err) {
      console.warn(
        `[smartrecruiters] ${companyId}: detail cursor unreadable (${message(err)}); starting from the lowest id`,
      );
    }
  }
  const before = decodeCursor(raw);
  // A held posting that is no longer listed is forgotten.
  const held =
    before.held !== null && ids.includes(before.held) ? before.held : null;

  /** One detail request: read (stored in `read`), failed, or limited (a 429 after the retries). */
  const attempt = async (
    id: string,
  ): Promise<{ outcome: 'read' | 'failed' | 'limited'; error?: string }> => {
    try {
      const detail = await get<SrPostingDetail>(
        `${base}/${id}`,
        DETAIL_TIMEOUT_MS,
        `${companyId} detail ${id}`,
      );
      read.set(id, {
        description: Object.values(detail.jobAd?.sections ?? {})
          .map((s) => `${s.title ?? ''}\n${htmlToText(s.text ?? '')}`)
          .join('\n\n')
          .trim(),
        applyUrl: detail.applyUrl,
      });
      await srTiming.wait(DETAIL_DELAY_MS); // after a read, as before
      return { outcome: 'read' };
    } catch (err) {
      if (isRateLimited(err)) {
        console.warn(
          `[smartrecruiters] ${companyId}: detail requests rate-limited at ${id}; the window stops here and resumes there next crawl`,
        );
        return { outcome: 'limited' };
      }
      return { outcome: 'failed', error: message(err) };
    }
  };
  const passHeld = (id: string, error?: string) =>
    console.warn(
      `[smartrecruiters] ${companyId}: detail ${id} failed again on its retry (${error}); passed until next cycle`,
    );

  let lastProcessed: string | null = null; // the sweep's progress, in external-id order
  let heldDone = false; // the held posting was read, or passed after its retry failed
  let firstFailure: string | null = null;
  let limited = false;
  const sweepAll = detailWindow(ids, before.after);
  // The held posting is retried FIRST. Usually it already is first (the window stopped just before
  // it); if the listing changed and other ids now sort before it, it is tried on its own before
  // the sweep, which is then one id shorter and does not count it as progress.
  const outOfPlace = held !== null && sweepAll[0] !== held;
  if (outOfPlace && held !== null) {
    const r = await attempt(held);
    if (r.outcome === 'limited') limited = true;
    else {
      heldDone = true;
      if (r.outcome === 'failed') passHeld(held, r.error);
    }
  }
  const sweep = outOfPlace
    ? sweepAll.filter((id) => id !== held).slice(0, SR_DETAIL_WINDOW - 1)
    : sweepAll;
  for (const id of limited ? [] : sweep) {
    const r = await attempt(id);
    if (r.outcome === 'read') {
      lastProcessed = id;
      if (id === held) heldDone = true;
      continue;
    }
    if (r.outcome === 'limited') break;
    if (!rotating) continue; // read in full every crawl: retried next crawl anyway
    if (id === held) {
      passHeld(id, r.error);
      lastProcessed = id;
      heldDone = true;
      continue;
    }
    console.warn(
      `[smartrecruiters] ${companyId}: detail ${id} failed (${r.error}); the window stops here and retries it first next crawl`,
    );
    firstFailure = id;
    break;
  }

  if (!rotating) return { read };
  const state: CursorState = {
    after: lastProcessed ?? before.after,
    held: firstFailure ?? (heldDone ? null : held),
  };
  const next = encodeCursor(state);
  if (raw !== null && next === raw) return { read };
  if (raw === null && state.after === null && state.held === null)
    return { read };
  return {
    read,
    afterSync: async () => {
      const moved = await cursorStore.compareAndSet(key, raw, next);
      if (!moved) {
        console.log(
          `[smartrecruiters] ${companyId}: detail cursor was moved by another crawl (or could not be checked); left as it is`,
        );
      }
    },
  };
}

/**
 * The whole board, walked page by page.
 *
 * A board that fits on one page is decided by smartRecruitersCompleteness, as before. A larger
 * one is walked TWICE and is complete only if both walks reached the end of the listing and agree
 * exactly: the same set of ids (compared id by id), the same `totalFound` on every page, and as
 * many distinct ids as `totalFound`. Any difference means the listing changed while it was read,
 * so coverage is uncertain and the board is incomplete: what was seen is saved and nothing is
 * retired. Two agreeing walks are strong evidence, not proof: a change would have to repeat
 * identically in both; if it ever did, the next crawl lists the job again and the upsert
 * reactivates the same row.
 *
 * Only the crawl's very first request failing throws (the crawl is FAILED and syncs nothing), as
 * before. Every later failure makes the board incomplete, including the second walk's first
 * request: the first walk's postings are then synced once, as an incomplete board, and nothing
 * is retired.
 */
async function fetchSmartRecruitersBoard(
  companyId: string,
): Promise<BoardFetch> {
  const base = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(companyId)}/postings`;
  const first = await get<SrListPage>(
    `${base}?limit=${SR_PAGE_SIZE}`,
    LIST_TIMEOUT_MS,
    `${companyId} list @0`,
  );
  const firstTotal = finite(first.totalFound);
  const firstContent = Array.isArray(first.content) ? first.content : [];

  let postings: SrPosting[];
  let completeness: { complete: true } | { complete: false; reason: string };
  if (
    firstContent.length < SR_PAGE_SIZE ||
    (firstTotal !== undefined && firstTotal <= SR_PAGE_SIZE)
  ) {
    const seen = new Set<string>();
    postings = firstContent.filter((p) => {
      if (!p || typeof p.id !== 'string' || p.id === '' || seen.has(p.id))
        return false;
      seen.add(p.id);
      return true;
    });
    completeness = smartRecruitersCompleteness(first.totalFound, seen.size);
  } else {
    const walk1 = await walkListing(base, companyId, first);
    if (!walk1.ended) {
      postings = walk1.postings;
      completeness = { complete: false, reason: walk1.reason ?? 'unknown' };
    } else {
      await srTiming.wait(PAGE_DELAY_MS);
      const walk2 = await walkListing(base, companyId);
      postings = [
        ...walk1.postings,
        ...walk2.postings.filter((p) => !walk1.ids.has(p.id)),
      ];
      if (!walk2.ended) {
        completeness = {
          complete: false,
          reason: `the second walk did not finish: ${walk2.reason ?? 'unknown'}`,
        };
      } else if (walk2.totalFound !== walk1.totalFound) {
        completeness = {
          complete: false,
          reason: `totalFound differs between the walks (${walk1.totalFound}, ${walk2.totalFound})`,
        };
      } else if (!sameIds(walk1.ids, walk2.ids)) {
        const onlyFirst = [...walk1.ids].filter((id) => !walk2.ids.has(id));
        const onlySecond = [...walk2.ids].filter((id) => !walk1.ids.has(id));
        completeness = {
          complete: false,
          reason: `the listing changed between the walks (${onlyFirst.length} id(s) only in the first, ${onlySecond.length} only in the second)`,
        };
      } else if (
        walk1.totalFound !== undefined &&
        walk1.ids.size !== walk1.totalFound
      ) {
        completeness = {
          complete: false,
          reason: `${walk1.ids.size} distinct postings for totalFound ${walk1.totalFound}`,
        };
      } else {
        completeness = { complete: true };
      }
    }
  }

  const { read, afterSync } = await readDetails(base, companyId, postings);
  const jobs: NormalizedJob[] = postings.map((p) => {
    const detail = read.get(p.id);
    return {
      externalId: p.id,
      title: p.name,
      description: detail ? capDescription(detail.description) : '',
      url:
        detail?.applyUrl ??
        `https://jobs.smartrecruiters.com/${encodeURIComponent(companyId)}/${p.id}`,
      location: p.location?.city ?? null,
      country: p.location?.country?.toUpperCase() ?? null,
      workMode: p.location?.remote
        ? ('REMOTE' as const)
        : p.location?.hybrid
          ? ('HYBRID' as const)
          : null,
      postedAt: p.releasedDate ?? null,
      // Not read this crawl (outside the window, or its detail failed): ingest keeps the stored
      // body, provenance and link instead of overwriting them with nothing.
      ...(detail ? {} : { descriptionUnread: true as const }),
    };
  });
  console.log(
    `[smartrecruiters] ${companyId}: listed=${postings.length} complete=${completeness.complete} ` +
      `details read=${read.size} unread=${jobs.length - read.size}`,
  );
  return { jobs, ...completeness, ...(afterSync ? { afterSync } : {}) };
}

export const smartrecruitersAdapter: AtsAdapter = {
  source: 'smartrecruiters',
  fetchBoard: fetchSmartRecruitersBoard,
  async fetchJobs(companyId: string): Promise<NormalizedJob[]> {
    return (await fetchSmartRecruitersBoard(companyId)).jobs;
  },
};
