import { UnrecoverableError, type Job } from 'bullmq';
import {
  crawlFailureReason,
  onCrawlCompanyFailed,
  type CrawlCompanyJobData,
} from './crawl-company.processor';

/** A failed job as BullMQ hands it to the 'failed' event: attemptsMade already counts the failure. */
function failedJob(
  attemptsMade: number,
  attempts: number | undefined,
  atsProvider = 'GREENHOUSE',
): Job<CrawlCompanyJobData> {
  return {
    attemptsMade,
    opts: attempts === undefined ? {} : { attempts },
    data: {
      companyId: 'company-1',
      companyName: 'Acme',
      atsProvider,
      atsIdentifier: 'acme',
    },
  } as unknown as Job<CrawlCompanyJobData>;
}

function fakeApi() {
  return {
    recordCompanyFailure: jest.fn().mockResolvedValue({ crawlRunId: 'f1' }),
  };
}

const notFound = new Error(
  'GET https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true -> 404',
);

let warned: string[];
beforeEach(() => {
  warned = [];
  jest.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warned.push(args.map(String).join(' '));
  });
});
afterEach(() => jest.restoreAllMocks());

describe('onCrawlCompanyFailed: every failure is logged, the final one is recorded (B2)', () => {
  it('a failure with retries left is logged with its reason and NOT recorded', async () => {
    const api = fakeApi();
    await onCrawlCompanyFailed(api, failedJob(1, 3), notFound);
    expect(api.recordCompanyFailure).not.toHaveBeenCalled();
    expect(warned.join('\n')).toContain('Acme: attempt 1/3 failed');
    expect(warned.join('\n')).toContain('retrying');
  });

  it('of three attempts, only the third is recorded', async () => {
    const api = fakeApi();
    for (const made of [1, 2, 3])
      await onCrawlCompanyFailed(api, failedJob(made, 3), notFound);
    expect(api.recordCompanyFailure).toHaveBeenCalledTimes(1);
  });

  it('the final failure is recorded once, with the adapter source and the reason', async () => {
    const api = fakeApi();
    await onCrawlCompanyFailed(api, failedJob(3, 3), notFound);
    expect(api.recordCompanyFailure).toHaveBeenCalledTimes(1);
    expect(api.recordCompanyFailure).toHaveBeenCalledWith(
      'company-1',
      'greenhouse',
      'GET https://boards-api.greenhouse.io/v1/boards/acme/jobs -> 404',
    );
    expect(warned.join('\n')).toContain('FAILED (attempt 3/3)');
    expect(warned.join('\n')).toContain('recorded FAILED');
  });

  it('an unrecoverable error is final on its first attempt', async () => {
    const api = fakeApi();
    await onCrawlCompanyFailed(
      api,
      failedJob(1, 3),
      new UnrecoverableError('gone'),
    );
    expect(api.recordCompanyFailure).toHaveBeenCalledTimes(1);
  });

  it('a job with no attempts set has one attempt, so its first failure is final', async () => {
    const api = fakeApi();
    await onCrawlCompanyFailed(api, failedJob(1, undefined), notFound);
    expect(api.recordCompanyFailure).toHaveBeenCalledTimes(1);
  });

  it('a provider without an adapter is recorded under its lower-cased name', async () => {
    const api = fakeApi();
    await onCrawlCompanyFailed(
      api,
      failedJob(3, 3, 'DARWINBOX'),
      new Error('No adapter for ATS provider DARWINBOX'),
    );
    expect(api.recordCompanyFailure).toHaveBeenCalledWith(
      'company-1',
      'darwinbox',
      'No adapter for ATS provider DARWINBOX',
    );
  });

  it('when recording fails, the log says so and nothing is thrown', async () => {
    const api = fakeApi();
    api.recordCompanyFailure.mockRejectedValue(
      new Error(
        'API POST /internal/companies/company-1/crawl-failed -> 503: down',
      ),
    );
    await expect(
      onCrawlCompanyFailed(api, failedJob(3, 3), notFound),
    ).resolves.toBeUndefined();
    expect(warned.join('\n')).toContain('the FAILED run could NOT be saved');
  });

  it('a failure whose job is already gone is still logged', async () => {
    const api = fakeApi();
    await onCrawlCompanyFailed(api, undefined, notFound);
    expect(api.recordCompanyFailure).not.toHaveBeenCalled();
    expect(warned.join('\n')).toContain('after its job was removed');
  });
});

describe('crawlFailureReason', () => {
  it('drops query strings, keeps the path and status', () => {
    expect(crawlFailureReason(notFound)).toBe(
      'GET https://boards-api.greenhouse.io/v1/boards/acme/jobs -> 404',
    );
  });

  it('caps the length at 300 and never returns an empty reason', () => {
    expect(crawlFailureReason(new Error('x'.repeat(500)))).toHaveLength(300);
    expect(crawlFailureReason(new Error(''))).toBe('unknown error');
    expect(crawlFailureReason('plain string')).toBe('plain string');
  });
});
