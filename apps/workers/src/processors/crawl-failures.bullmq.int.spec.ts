import { Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import IORedis from 'ioredis';
import type { BoardJob, BoardSource } from '@careeros/shared';
import {
  attachCrawlFailureRecorder,
  type CrawlCompanyJobData,
} from './crawl-company.processor';
import {
  boardJobProcessor,
  type CrawlBoardJobData,
} from './crawl-board.processor';

/**
 * B2 under real BullMQ, against a real Redis: a company crawl that keeps failing is recorded FAILED
 * exactly once, on its last attempt; one that recovers is never recorded; an unrecoverable error is
 * recorded after one attempt; and a board whose jobs cannot be saved is recorded once. It proves
 * what the unit tests assume: the 'failed' event's attemptsMade on each attempt.
 *
 * Needs a THROWAWAY Redis, never a live one:
 *   B2_INT_REDIS_URL  e.g. redis://127.0.0.1:<port>
 * The suite refuses to run, before it touches anything, unless:
 *   - the URL is not the application's REDIS_URL, and its port is not 6379 (the live Redis);
 *   - the server holds the marker `careeros:throwaway` = `b2`.
 * It uses its own queues (b2-int-*) and removes them at the end. Without the variable it is skipped.
 */

const REDIS = process.env.B2_INT_REDIS_URL;
const describeRedis = REDIS ? describe : describe.skip;
const FAST = { attempts: 3, backoff: { type: 'fixed' as const, delay: 50 } };
const ONE_JOB = [
  {
    company: { name: 'Acme' },
    job: { externalId: 'e1' },
  } as unknown as BoardJob,
];

describeRedis('crawl failures under real BullMQ (B2)', () => {
  const connections: IORedis[] = [];
  const queues: Queue[] = [];
  const connect = () => {
    const c = new IORedis(REDIS as string, { maxRetriesPerRequest: null });
    connections.push(c);
    return c;
  };

  beforeAll(async () => {
    if (
      REDIS === process.env.REDIS_URL ||
      new URL(REDIS as string).port === '6379' ||
      new URL(REDIS as string).port === ''
    ) {
      throw new Error(
        'refusing to run: B2_INT_REDIS_URL is the application Redis, or on its port',
      );
    }
    if ((await connect().get('careeros:throwaway')) !== 'b2') {
      throw new Error(
        'refusing to run: this Redis is not marked careeros:throwaway = b2',
      );
    }
  });
  afterAll(async () => {
    for (const q of queues) {
      await q.obliterate({ force: true });
      await q.close();
    }
    await Promise.all(connections.map((c) => c.quit()));
  });
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  async function settle(queue: Queue, id: string) {
    const deadline = Date.now() + 20_000;
    let state = await (await Job.fromId(queue, id))?.getState();
    while (state !== 'completed' && state !== 'failed') {
      if (Date.now() > deadline)
        throw new Error(`job still ${state} after 20 s`);
      await new Promise((r) => setTimeout(r, 25));
      state = await (await Job.fromId(queue, id))?.getState();
    }
    // The 'failed' handler is async: give it time to record (or to not record).
    await new Promise((r) => setTimeout(r, 300));
    return state;
  }

  /** One company-crawl job under a real Worker with the failure recorder attached. */
  async function runCompanyJob(script: (Error | 'ok')[], name: string) {
    const queue = new Queue<CrawlCompanyJobData>(`b2-int-company-${name}`, {
      connection: connect(),
    });
    queues.push(queue);
    const api = {
      recordCompanyFailure: jest.fn().mockResolvedValue({ crawlRunId: 'f1' }),
    };
    let calls = 0;
    const worker = attachCrawlFailureRecorder(
      new Worker<CrawlCompanyJobData>(
        queue.name,
        () => {
          const step = script[Math.min(calls, script.length - 1)];
          calls++;
          return step === 'ok'
            ? Promise.resolve({ ok: true })
            : Promise.reject(step);
        },
        { connection: connect(), concurrency: 1 },
      ),
      api,
    );
    try {
      const job = await queue.add(
        'b2-int',
        {
          companyId: 'company-1',
          companyName: 'Acme',
          atsProvider: 'GREENHOUSE',
          atsIdentifier: 'acme',
        },
        FAST,
      );
      const state = await settle(queue, job.id as string);
      return { state, calls, api };
    } finally {
      await worker.close();
    }
  }

  it('a crawl that fails every attempt is recorded FAILED exactly once, after the 3rd', async () => {
    const r = await runCompanyJob(
      [new Error('GET https://x/y?z=1 -> 404')],
      'always',
    );
    expect(r.state).toBe('failed');
    expect(r.calls).toBe(3);
    expect(r.api.recordCompanyFailure).toHaveBeenCalledTimes(1);
    expect(r.api.recordCompanyFailure).toHaveBeenCalledWith(
      'company-1',
      'greenhouse',
      'GET https://x/y -> 404',
    );
  }, 30_000);

  it('a crawl that recovers on its 2nd attempt is never recorded', async () => {
    const r = await runCompanyJob([new Error('-> 429'), 'ok'], 'recovers');
    expect(r.state).toBe('completed');
    expect(r.calls).toBe(2);
    expect(r.api.recordCompanyFailure).not.toHaveBeenCalled();
  }, 30_000);

  it('an unrecoverable error is recorded after one attempt', async () => {
    const r = await runCompanyJob(
      [new UnrecoverableError('gone')],
      'unrecoverable',
    );
    expect(r.state).toBe('failed');
    expect(r.calls).toBe(1);
    expect(r.api.recordCompanyFailure).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('a board whose fetched jobs cannot be saved is recorded FAILED once, on the last attempt', async () => {
    const queue = new Queue<CrawlBoardJobData>('b2-int-board', {
      connection: connect(),
    });
    queues.push(queue);
    const api = {
      ingestBoardJobs: jest
        .fn()
        .mockRejectedValue(
          new Error('API POST /internal/boards/ingest -> 429: busy'),
        ),
      recordBoardFailure: jest.fn().mockResolvedValue({ crawlRunId: 'f1' }),
    };
    const fetchers = Object.fromEntries(
      (
        [
          'remoteok',
          'hn-hiring',
          'adzuna',
          'jooble',
          'freehire',
        ] as BoardSource[]
      ).map((b) => [b, () => Promise.resolve(ONE_JOB)]),
    ) as Record<BoardSource, () => Promise<BoardJob[]>>;
    const worker = new Worker<CrawlBoardJobData>(
      queue.name,
      boardJobProcessor(api, fetchers),
      {
        connection: connect(),
        concurrency: 1,
      },
    );
    try {
      const job = await queue.add('b2-int', { board: 'freehire' }, FAST);
      expect(await settle(queue, job.id as string)).toBe('failed');
      expect(api.ingestBoardJobs).toHaveBeenCalledTimes(3);
      expect(api.recordBoardFailure).toHaveBeenCalledTimes(1);
      expect(api.recordBoardFailure).toHaveBeenCalledWith(
        'freehire',
        'freehire: fetched 1 jobs but could not save them (HTTP 429)',
      );
    } finally {
      await worker.close();
    }
  }, 30_000);
});
