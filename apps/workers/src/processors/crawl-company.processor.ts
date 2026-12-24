import { Worker, Job } from 'bullmq';
import { QueueNames } from '../queues/names';
import {
  createCommandRedisConnection,
  createRedisConnection,
} from '../queues/connection';
import { ApiClient } from '../api-client';
import { AtsAdapter } from '../adapters/types';
import { greenhouseAdapter } from '../adapters/greenhouse';
import { leverAdapter } from '../adapters/lever';
import { ashbyAdapter } from '../adapters/ashby';
import { workableAdapter } from '../adapters/workable';
import {
  setSrDetailCursorStore,
  smartrecruitersAdapter,
} from '../adapters/smartrecruiters';
import {
  CURSOR_COMMAND_TIMEOUT_MS,
  redisCursorStore,
} from '../adapters/sr-detail-cursor';
import { recruiteeAdapter } from '../adapters/recruitee';
import { breezyAdapter } from '../adapters/breezy';
import { kekaAdapter } from '../adapters/keka';
import { workdayAdapter } from '../adapters/workday';

export interface CrawlCompanyJobData {
  companyId: string;
  companyName: string;
  atsProvider: string;
  atsIdentifier: string;
}

// Keep in sync with CRAWLABLE_PROVIDERS in packages/shared/src/ats.ts —
// that list gates which companies the API hands out for crawling.
const ADAPTERS: Record<string, AtsAdapter> = {
  GREENHOUSE: greenhouseAdapter,
  LEVER: leverAdapter,
  ASHBY: ashbyAdapter,
  WORKABLE: workableAdapter,
  SMARTRECRUITERS: smartrecruitersAdapter,
  RECRUITEE: recruiteeAdapter,
  BREEZY: breezyAdapter,
  KEKA: kekaAdapter,
  // WORKDAY speaks the CXS JSON API directly — no scraper needed. The adapter
  // shipped 2026-08-20 and passed a nine-check canary, but was never listed
  // here, so eight boards found by the Bengaluru sweep sat uncrawlable behind a
  // component that already worked. It reports board completeness via
  // fetchBoard(), so a truncated walk retires nothing.
  WORKDAY: workdayAdapter,
  // DARWINBOX: public unauthenticated JSON API (verified 2026-08-21) — 20
  // boards in the Bengaluru universe, the largest remaining gap. No adapter yet.
};

/**
 * Exported so a test can assert this map and CRAWLABLE_PROVIDERS agree. Drift
 * between them is silent in one direction and has cost twice — see
 * adapter-registry-sync.spec.ts.
 */
export const CRAWLABLE_ADAPTER_NAMES = Object.keys(ADAPTERS);

/**
 * A failed crawl's reason, short and without query strings (a board URL's query can carry
 * options, never needed to diagnose a failure).
 */
export function crawlFailureReason(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return (
    text.replace(/(https?:\/\/[^\s?]+)\?\S*/g, '$1').slice(0, 300) ||
    'unknown error'
  );
}

/**
 * Handles a failed crawl attempt. Every attempt is logged with its reason; the final one (no retry
 * left, or an unrecoverable error) is also recorded as a FAILED crawl run through the API. Before
 * this, a crawl that threw left no trace at all: its job was retried, then removed
 * (removeOnFail), with nothing in the log or in crawl_runs, and the dashboard counted zero failed
 * crawls while 451 companies had failed (24 Nov 2026).
 *
 * BullMQ calls this after moving the job: `attemptsMade` already counts the attempt that failed.
 */
export async function onCrawlCompanyFailed(
  api: Pick<ApiClient, 'recordCompanyFailure'>,
  job: Job<CrawlCompanyJobData> | undefined,
  err: Error,
): Promise<void> {
  const reason = crawlFailureReason(err);
  if (!job) {
    console.warn(
      `[crawl-company] a crawl failed after its job was removed — ${reason}`,
    );
    return;
  }
  const max = job.opts.attempts ?? 1;
  const final = job.attemptsMade >= max || err.name === 'UnrecoverableError';
  const { companyId, companyName, atsProvider } = job.data;
  if (!final) {
    console.warn(
      `[crawl-company] ${companyName}: attempt ${job.attemptsMade}/${max} failed — ${reason} — retrying`,
    );
    return;
  }
  const source = ADAPTERS[atsProvider]?.source ?? atsProvider.toLowerCase();
  let outcome = 'recorded FAILED';
  try {
    await api.recordCompanyFailure(companyId, source, reason);
  } catch (recordErr) {
    outcome = `the FAILED run could NOT be saved (${crawlFailureReason(recordErr)})`;
  }
  console.warn(
    `[crawl-company] ${companyName}: FAILED (attempt ${job.attemptsMade}/${max}) — ${reason} — ${outcome}`,
  );
}

/** Wires onCrawlCompanyFailed to a worker's 'failed' event. */
export function attachCrawlFailureRecorder(
  worker: Worker<CrawlCompanyJobData>,
  api: Pick<ApiClient, 'recordCompanyFailure'>,
): Worker<CrawlCompanyJobData> {
  worker.on('failed', (job, err) => {
    void onCrawlCompanyFailed(api, job, err);
  });
  return worker;
}

/**
 * One crawl of one company: walk its board, then hand the API the jobs AND
 * whether the walk saw the whole board. The API retires absent jobs only after
 * a complete walk. Exported so a test can drive the exact production path
 * without BullMQ; `adapters` is injectable for the same reason.
 */
export async function crawlCompany(
  api: Pick<ApiClient, 'syncCompanyJobs'>,
  data: CrawlCompanyJobData,
  adapters: Record<string, AtsAdapter> = ADAPTERS,
) {
  const { companyId, companyName, atsProvider, atsIdentifier } = data;
  const adapter = adapters[atsProvider];
  if (!adapter) throw new Error(`No adapter for ATS provider ${atsProvider}`);

  // An adapter that can walk off the end of a board reports whether it saw
  // all of it. One that cannot paginate always sees the whole board, so the
  // absence of fetchBoard is a genuine "complete", not an unknown.
  const board = adapter.fetchBoard
    ? await adapter.fetchBoard(atsIdentifier)
    : {
        jobs: await adapter.fetchJobs(atsIdentifier),
        complete: true as const,
      };
  if (!board.complete) {
    console.warn(
      `[crawl-company] ${companyName}: PARTIAL board (${board.reason ?? 'unknown'}) — ` +
        `ingesting ${board.jobs.length} jobs, retiring nothing`,
    );
  }
  const result = await api.syncCompanyJobs(
    companyId,
    adapter.source,
    board.jobs,
    board.complete,
  );
  console.log(
    `[crawl-company] ${companyName}: found=${result.found} new=${result.created} removed=${result.removed}`,
  );
  // Only now, with the jobs accepted: an adapter's progress (a detail cursor) must never move
  // for a crawl whose results were not saved. Its failure does not fail the crawl.
  if (board.afterSync) {
    try {
      await board.afterSync();
    } catch (err) {
      console.warn(
        `[crawl-company] ${companyName}: could not save the adapter's progress — ${crawlFailureReason(err)}`,
      );
    }
  }
  return result;
}

/** The cursor's connection, open from worker start until closeCrawlCompanyCursor(). */
let cursorConnection: { quit(): Promise<unknown>; disconnect(): void } | null =
  null;

/**
 * Closes the SmartRecruiters cursor connection. The workers' shutdown calls it only after every
 * worker has closed, which BullMQ does only once its in-flight jobs (each crawl, its sync and its
 * afterSync) have finished, so nothing still needs it. Safe to call twice.
 */
export async function closeCrawlCompanyCursor(): Promise<void> {
  const connection = cursorConnection;
  cursorConnection = null;
  if (!connection) return;
  try {
    await connection.quit();
  } catch {
    connection.disconnect();
  }
}

export function startCrawlCompanyWorker(
  api: ApiClient,
): Worker<CrawlCompanyJobData> {
  // SmartRecruiters' detail cursor lives in Redis, so it survives a worker restart. It has its own
  // connection whose commands fail rather than wait (createCommandRedisConnection).
  const redis = createCommandRedisConnection(CURSOR_COMMAND_TIMEOUT_MS);
  cursorConnection = redis;
  setSrDetailCursorStore(redisCursorStore(redis));
  const worker = new Worker<CrawlCompanyJobData>(
    QueueNames.CRAWL_COMPANY,
    (job: Job<CrawlCompanyJobData>) => crawlCompany(api, job.data),
    {
      connection: createRedisConnection(),
      // Parallel companies, but gentle on any single ATS host. Tuned down via
      // env on small boxes (prod: 2 on the 1-vCPU droplet).
      concurrency: Number(process.env.CRAWL_CONCURRENCY ?? 5),
    },
  );
  return attachCrawlFailureRecorder(worker, api);
}
