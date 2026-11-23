import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import type { NormalizedJob } from '@careeros/shared';
import { IngestService } from './ingest.service';
import { jobFreshness, recentlySeenSql } from '../../common/job-freshness';

/**
 * Stale-job suppression, phase A, against a real Postgres. The design rests on
 * one fact: a crawl that did not list a job never touches it. So a PARTIAL crawl
 * leaves an unseen job's lastSeenAt and status exactly as they were, the job
 * reads as UNVERIFIED (never CLOSED), and only a COMPLETE crawl retires it.
 * The shared SQL fragment is also executed here, so the SQL window and the
 * TypeScript window are checked against the same rows.
 *
 * Needs a THROWAWAY database, never a live one:
 *   FRESH_INT_DATABASE_URL  the current schema (prisma migrate deploy)
 * Each test truncates companies, jobs and crawl_runs, so the database must be
 * marked `ALTER DATABASE ... SET careeros.throwaway = 'fresh'`; the suite refuses
 * to run without that marker. Without the variable it is skipped. All data is
 * fictional, and the queue and config are stubs: no external service is used.
 */
const URL = process.env.FRESH_INT_DATABASE_URL;
const describeDb = URL ? describe : describe.skip;
const SOURCE = 'example-ats';

const job = (externalId: string): NormalizedJob => ({
  externalId,
  title: `Fictional Engineer ${externalId}`,
  description: '',
  url: `https://jobs.example.invalid/${encodeURIComponent(externalId)}`,
});

describeDb('freshness after a partial crawl (real Postgres)', () => {
  let prisma: PrismaClient;
  let svc: IngestService;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    prisma = new PrismaClient({ datasourceUrl: URL });
    const [{ marker }] = await prisma.$queryRaw<{ marker: string | null }[]>`
      SELECT current_setting('careeros.throwaway', true) AS marker
    `;
    if (marker !== 'fresh') {
      await prisma.$disconnect();
      throw new Error(
        'refusing to run: this database is not marked as a freshness throwaway',
      );
    }
    const queue = { add: () => Promise.resolve() };
    const config = { get: () => undefined };
    svc = new IngestService(
      prisma as never,
      {} as never,
      queue as never,
      config as never,
    );
    await svc.onModuleInit();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE crawl_runs, jobs, companies RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  async function company(): Promise<string> {
    return (
      await prisma.company.create({
        data: { name: `Fictional Co ${randomUUID().slice(0, 8)}` },
      })
    ).id;
  }
  const byExt = async (c: string, ext: string) =>
    prisma.job.findUniqueOrThrow({
      where: { companyId_externalId: { companyId: c, externalId: ext } },
    });

  it('a PARTIAL crawl leaves an unseen job untouched: same lastSeenAt, still ACTIVE, reads UNVERIFIED', async () => {
    const c = await company();
    await svc.syncCompanyJobs(c, SOURCE, [job('A'), job('B')]); // complete: both seen
    // B was last seen five days ago (backdated in this throwaway only).
    await prisma.$executeRaw`
      UPDATE jobs SET "lastSeenAt" = now() - interval '5 days'
      WHERE "companyId" = ${c} AND "externalId" = 'B'
    `;
    const bBefore = await byExt(c, 'B');
    const aBefore = await byExt(c, 'A');

    const partial = await svc.syncCompanyJobs(c, SOURCE, [job('A')], false);

    expect(partial.removed).toBe(0);
    const bAfter = await byExt(c, 'B');
    expect(bAfter.status).toBe('ACTIVE');
    expect(bAfter.lastSeenAt.getTime()).toBe(bBefore.lastSeenAt.getTime());
    expect(jobFreshness(bAfter)).toBe('UNVERIFIED');

    const aAfter = await byExt(c, 'A');
    expect(aAfter.lastSeenAt.getTime()).toBeGreaterThanOrEqual(
      aBefore.lastSeenAt.getTime(),
    );
    expect(jobFreshness(aAfter)).toBe('RECENTLY_SEEN');
  });

  it('the SQL fragment selects exactly what jobFreshness calls RECENTLY_SEEN', async () => {
    const c = await company();
    await svc.syncCompanyJobs(c, SOURCE, [job('A'), job('B'), job('C')]);
    await prisma.$executeRaw`
      UPDATE jobs SET "lastSeenAt" = now() - interval '47 hours' WHERE "companyId" = ${c} AND "externalId" = 'B'
    `;
    await prisma.$executeRaw`
      UPDATE jobs SET "lastSeenAt" = now() - interval '49 hours' WHERE "companyId" = ${c} AND "externalId" = 'C'
    `;

    const sqlFresh = await prisma.$queryRaw<{ externalId: string }[]>`
      SELECT j."externalId" FROM jobs j
      WHERE j."companyId" = ${c} AND ${recentlySeenSql('j')}
      ORDER BY j."externalId"
    `;
    const all = await prisma.job.findMany({
      where: { companyId: c },
      orderBy: { externalId: 'asc' },
    });
    const tsFresh = all
      .filter((j) => jobFreshness(j) === 'RECENTLY_SEEN')
      .map((j) => j.externalId);

    expect(sqlFresh.map((r) => r.externalId)).toEqual(['A', 'B']);
    expect(tsFresh).toEqual(['A', 'B']);
  });

  it('only a COMPLETE crawl retires the unseen job, which then reads CLOSED', async () => {
    const c = await company();
    await svc.syncCompanyJobs(c, SOURCE, [job('A'), job('B')]);

    const complete = await svc.syncCompanyJobs(c, SOURCE, [job('A')]);

    expect(complete.removed).toBe(1);
    const b = await byExt(c, 'B');
    expect(b.status).toBe('REMOVED');
    expect(jobFreshness(b)).toBe('CLOSED');
  });
});
