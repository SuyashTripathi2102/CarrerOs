import { Logger, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import type { NormalizedJob } from '@careeros/shared';
import { IngestService } from './ingest.service';
import { TIER_INTERVAL_MS } from './crawl-scheduling';

/**
 * B2 against a real Postgres: a company crawl that failed in the worker is recorded FAILED, and its
 * next crawl waits the one-hour failure backoff; a successful crawl afterwards is scheduled by its
 * tier, exactly as for a company that never failed.
 *
 * Needs a THROWAWAY database, never a live one: B2_INT_DATABASE_URL, marked
 * `ALTER DATABASE ... SET careeros.throwaway = 'b2'`. The suite refuses to run without that marker.
 * Every test truncates companies, jobs and crawl_runs. Without the variable it is skipped.
 */

const URL = process.env.B2_INT_DATABASE_URL;
const describeDb = URL ? describe : describe.skip;
const HOUR = 60 * 60 * 1000;
const SOURCE = 'greenhouse';

const job = (externalId: string): NormalizedJob => ({
  externalId,
  title: `Engineer ${externalId}`,
  description: '',
  url: `https://jobs.example.com/${externalId}`,
});

describeDb(
  'a worker-side company crawl failure, on a real Postgres (B2)',
  () => {
    let prisma: PrismaClient;
    let service: IngestService;

    beforeAll(async () => {
      prisma = new PrismaClient({ datasourceUrl: URL });
      const [{ marker }] = await prisma.$queryRaw<{ marker: string | null }[]>`
      SELECT current_setting('careeros.throwaway', true) AS marker
    `;
      if (marker !== 'b2') {
        await prisma.$disconnect();
        throw new Error(
          'refusing to run: this database is not marked as a B2 throwaway',
        );
      }
      service = new IngestService(
        prisma as never,
        {} as never,
        { add: () => Promise.resolve(undefined) } as never,
        { get: () => undefined } as never,
      );
      await service.onModuleInit();
    });
    afterAll(async () => {
      await prisma?.$disconnect();
    });
    beforeEach(async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      await prisma.$executeRaw`TRUNCATE crawl_runs, jobs, companies RESTART IDENTITY CASCADE`;
    });
    afterEach(() => jest.restoreAllMocks());

    async function company(): Promise<string> {
      const name = `Fictional Co ${randomUUID().slice(0, 8)}`;
      return (await prisma.company.create({ data: { name } })).id;
    }

    async function schedule(id: string) {
      return prisma.company.findUniqueOrThrow({
        where: { id },
        select: { crawlTier: true, nextCrawlAt: true },
      });
    }

    it('records one FAILED run and moves nextCrawlAt one hour ahead', async () => {
      const id = await company();
      const before = Date.now();

      await service.recordCompanyFailure(id, SOURCE, 'GET https://x/y -> 404');

      const after = Date.now();
      const runs = await prisma.crawlRun.findMany({ where: { companyId: id } });
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        status: 'FAILED',
        source: SOURCE,
        error: 'GET https://x/y -> 404',
      });
      const next = (await schedule(id)).nextCrawlAt?.getTime() ?? 0;
      expect(next).toBeGreaterThanOrEqual(before + HOUR);
      expect(next).toBeLessThanOrEqual(after + HOUR);
    });

    it('a successful crawl after the failure is scheduled by its tier, as for a company that never failed', async () => {
      const failed = await company();
      const clean = await company();
      await service.recordCompanyFailure(failed, SOURCE, '-> 429');

      for (const id of [failed, clean]) {
        const before = Date.now();
        await service.syncCompanyJobs(id, SOURCE, [job(`${id}-1`)]);
        const after = Date.now();
        const s = await schedule(id);
        expect(s.crawlTier).toBe('WARM');
        const next = s.nextCrawlAt?.getTime() ?? 0;
        expect(next).toBeGreaterThanOrEqual(before + TIER_INTERVAL_MS.WARM);
        expect(next).toBeLessThanOrEqual(after + TIER_INTERVAL_MS.WARM);
      }
      const runs = await prisma.crawlRun.findMany({
        where: { companyId: failed },
        orderBy: { startedAt: 'asc' },
      });
      expect(runs.map((r) => r.status)).toEqual(['FAILED', 'SUCCEEDED']);
    });

    it('an unknown company is refused: no run, and no company changed', async () => {
      const id = await company();
      const untouched = await schedule(id);

      await expect(
        service.recordCompanyFailure('no-such-company', SOURCE, 'x'),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(await prisma.crawlRun.count()).toBe(0);
      expect(await schedule(id)).toEqual(untouched);
    });
  },
);
