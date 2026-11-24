import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { CrawlStatus } from '@prisma/client';
import { IngestService } from './ingest.service';
import {
  CompanyCrawlFailureSchema,
  InternalController,
} from './internal.controller';

interface CreateRunArgs {
  data: {
    companyId?: string;
    source: string;
    status: CrawlStatus;
    startedAt: Date;
    finishedAt: Date;
    error: string;
  };
}

function ingestOver(companies: string[]) {
  const created: CreateRunArgs[] = [];
  const prisma = {
    company: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(companies.includes(where.id) ? { id: where.id } : null),
    },
    crawlRun: {
      create: (args: CreateRunArgs) => {
        created.push(args);
        return Promise.resolve({ id: 'run-1' });
      },
    },
  };
  return {
    service: new IngestService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
    ),
    created,
  };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('IngestService.recordCompanyFailure (B2)', () => {
  it('records one FAILED crawl run for the company, with its source and reason', async () => {
    const { service, created } = ingestOver(['company-1']);
    await expect(
      service.recordCompanyFailure('company-1', 'greenhouse', 'GET … -> 404'),
    ).resolves.toEqual({ crawlRunId: 'run-1' });
    expect(created).toHaveLength(1);
    expect(created[0].data).toMatchObject({
      companyId: 'company-1',
      source: 'greenhouse',
      status: CrawlStatus.FAILED,
      error: 'GET … -> 404',
    });
    expect(created[0].data.finishedAt).toEqual(created[0].data.startedAt);
  });

  it('refuses an unknown company and records nothing', async () => {
    const { service, created } = ingestOver([]);
    await expect(
      service.recordCompanyFailure('nope', 'greenhouse', 'x'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(created).toHaveLength(0);
  });
});

describe('POST /internal/companies/:id/crawl-failed', () => {
  function controller() {
    const recorded: [string, string, string][] = [];
    const ingest = {
      recordCompanyFailure: (id: string, source: string, reason: string) => {
        recorded.push([id, source, reason]);
        return Promise.resolve({ crawlRunId: 'run-1' });
      },
    };
    return {
      controller: new InternalController(
        ingest as never,
        {} as never,
        {} as never,
        {} as never,
      ),
      recorded,
    };
  }

  it('passes a valid body through', async () => {
    const { controller: c, recorded } = controller();
    await c.recordCompanyFailure('company-1', {
      source: 'workday',
      reason: 'list -> 429',
    });
    expect(recorded).toEqual([['company-1', 'workday', 'list -> 429']]);
  });

  it.each([
    [{ source: 'Greenhouse', reason: 'x' }],
    [{ source: 'greenhouse; drop', reason: 'x' }],
    [{ source: 'greenhouse', reason: '' }],
    [{ source: 'greenhouse', reason: 'x'.repeat(301) }],
    [{ reason: 'x' }],
    [null],
  ])('refuses %j with 400 and records nothing', (body) => {
    const { controller: c, recorded } = controller();
    expect(() => c.recordCompanyFailure('company-1', body)).toThrow(
      BadRequestException,
    );
    expect(recorded).toHaveLength(0);
  });

  it('the schema takes adapter source names', () => {
    for (const s of [
      'greenhouse',
      'smartrecruiters',
      'career-page-deterministic-v1',
    ])
      expect(
        CompanyCrawlFailureSchema.safeParse({ source: s, reason: 'r' }).success,
      ).toBe(true);
  });
});
