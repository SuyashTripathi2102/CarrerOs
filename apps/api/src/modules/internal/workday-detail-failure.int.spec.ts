import { JobStatus, PrismaClient } from '@prisma/client';
import type { NormalizedJob } from '@careeros/shared';
import { DB_URL, openDb, quietLogs } from '../../../test/guard-fixtures';
import { IngestService } from './ingest.service';

/**
 * A Workday board whose posting detail could not be read (rate limit, timeout, 5xx). Before the fix
 * the adapter still reported the board complete, without that posting, so the sync retired a live
 * job. With the fix the board is reported incomplete and nothing is retired. Real IngestService
 * on a throwaway Postgres (careeros.throwaway = 'brief'), the retirement drop guard at its default
 * (off); every company and posting is fictional.
 */
const describeDb = DB_URL ? describe : describe.skip;
const job = (n: number): NormalizedJob => ({
  externalId: `R-${n}`,
  title: `Fictional Engineer ${n}`,
  description: 'A fictional posting.',
  url: `https://acme.wd1.myworkdayjobs.com/Careers/job/Bengaluru/Fictional-Engineer_${n}`,
  location: 'Bengaluru, India',
  country: 'IN',
});

describeDb(
  'a Workday posting whose detail could not be read (real Postgres)',
  () => {
    let db: PrismaClient;
    let svc: IngestService;
    let companyId: string;
    const status = async (externalId: string) =>
      (await db.job.findFirstOrThrow({ where: { companyId, externalId } }))
        .status;

    beforeAll(async () => {
      quietLogs();
      db = await openDb();
      svc = new IngestService(
        db as never,
        {} as never,
        { add: () => Promise.resolve() } as never,
        { get: () => undefined } as never,
      );
      await svc.onModuleInit();
    });
    afterAll(async () => db?.$disconnect());
    beforeEach(async () => {
      await db.$executeRaw`TRUNCATE crawl_runs, jobs, companies RESTART IDENTITY CASCADE`;
      companyId = (
        await db.company.create({ data: { name: 'Fictional Workday Co' } })
      ).id;
      // Yesterday's complete crawl saw both postings.
      await svc.syncCompanyJobs(companyId, 'workday', [job(1), job(2)], true);
    });

    it("BEFORE: the old adapter's output (R-2 missing, board complete), given directly to IngestService, retires the live R-2", async () => {
      const r = await svc.syncCompanyJobs(companyId, 'workday', [job(1)], true);
      expect(r.removed).toBe(1);
      expect(await status('R-1')).toBe(JobStatus.ACTIVE);
      expect(await status('R-2')).toBe(JobStatus.REMOVED);
    });

    it('AFTER: the fixed adapter output (the same board, reported incomplete) keeps R-2 active', async () => {
      const r = await svc.syncCompanyJobs(
        companyId,
        'workday',
        [job(1)],
        false,
      );
      expect(r.removed).toBe(0);
      expect(await status('R-1')).toBe(JobStatus.ACTIVE);
      expect(await status('R-2')).toBe(JobStatus.ACTIVE);
    });

    it('each sync records one crawl run and never duplicates a job', async () => {
      const before = await db.crawlRun.count({ where: { companyId } });
      await svc.syncCompanyJobs(companyId, 'workday', [job(1)], false);
      expect(await db.crawlRun.count({ where: { companyId } })).toBe(
        before + 1,
      );
      expect(await db.job.count({ where: { companyId } })).toBe(2);
    });
  },
);
