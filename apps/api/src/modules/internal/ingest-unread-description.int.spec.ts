import { JobStatus, PrismaClient } from '@prisma/client';
import type { NormalizedJob } from '@careeros/shared';
import {
  DB_URL,
  openDb,
  quietLogs,
  seedUser,
} from '../../../test/guard-fixtures';
import { IngestService } from './ingest.service';

/**
 * S1 (2026-12-22): a posting whose body a crawl did not read (`descriptionUnread`: SmartRecruiters'
 * rotating detail window, or a failed detail request) keeps its stored description, provenance
 * and link; a new one is stored with an empty body and no provenance; every other posting, from
 * every other source, is upserted exactly as before. Real IngestService on a throwaway Postgres
 * (careeros.throwaway = 'brief'); every company, job and user is fictional.
 */
const describeDb = DB_URL ? describe : describe.skip;
const BODY =
  'Fictional role. Responsibilities: build fictional services in Node.js. Requirements: three years of fictional experience.';
const job = (n: number, over: Partial<NormalizedJob> = {}): NormalizedJob => ({
  externalId: `R-${n}`,
  title: `Fictional Engineer ${n}`,
  description: `${BODY} (${n})`,
  url: `https://jobs.example.invalid/apply/R-${n}`,
  location: 'Bengaluru',
  country: 'IN',
  ...over,
});
const unread = (n: number): NormalizedJob =>
  job(n, {
    description: '',
    url: `https://jobs.example.invalid/listing/R-${n}`,
    descriptionUnread: true,
  });

describeDb(
  'a posting whose body this crawl did not read (real Postgres)',
  () => {
    let db: PrismaClient;
    let svc: IngestService;
    let companyId: string;
    let queued: string[];
    const row = (externalId: string) =>
      db.job.findFirstOrThrow({ where: { companyId, externalId } });
    const sync = (
      jobs: NormalizedJob[],
      complete = true,
      source = 'smartrecruiters',
    ) => svc.syncCompanyJobs(companyId, source, jobs, complete);

    beforeAll(async () => {
      quietLogs();
      db = await openDb();
      svc = new IngestService(
        db as never,
        {} as never,
        {
          add: (_name: string, data: { jobIds: string[] }) => {
            queued.push(...data.jobIds);
            return Promise.resolve();
          },
        } as never,
        { get: () => undefined } as never,
      );
      await svc.onModuleInit();
    });
    afterAll(async () => db?.$disconnect());
    beforeEach(async () => {
      await db.$executeRaw`TRUNCATE users, crawl_runs, jobs, companies RESTART IDENTITY CASCADE`;
      companyId = (
        await db.company.create({ data: { name: 'Fictional SR Co' } })
      ).id;
      queued = [];
    });

    it('D1. a stored job, now unread: its body, provenance and link are kept, and it is not re-embedded', async () => {
      await sync([job(1, { descriptionSource: 'DETAIL' })]);
      const before = await row('R-1');
      queued = [];
      const r = await sync([unread(1)]);
      const after = await row('R-1');
      expect(r).toMatchObject({ created: 0, updated: 1 });
      expect(after.id).toBe(before.id);
      expect(after.description).toBe(`${BODY} (1)`);
      expect(after.descriptionSource).toBe('DETAIL');
      expect(after.url).toBe('https://jobs.example.invalid/apply/R-1');
      expect(after.status).toBe(JobStatus.ACTIVE);
      expect(after.lastSeenAt.getTime()).toBeGreaterThanOrEqual(
        before.lastSeenAt.getTime(),
      );
      expect(queued).not.toContain(after.id);
    });

    it('D2. a new posting, unread: inserted with an empty body and no provenance', async () => {
      const r = await sync([unread(2)]);
      const j = await row('R-2');
      expect(r.created).toBe(1);
      expect(j.description).toBe('');
      expect(j.descriptionSource).toBeNull();
      expect(j.url).toBe('https://jobs.example.invalid/listing/R-2');
    });

    it('D3. a stored job whose body was read and changed: replaced and re-embedded, as before', async () => {
      await sync([job(3)]);
      queued = [];
      await sync([job(3, { description: `${BODY} (3, revised)` })]);
      const j = await row('R-3');
      expect(j.description).toBe(`${BODY} (3, revised)`);
      expect(queued).toContain(j.id);
    });

    it('D4. a REMOVED job listed again unread: ACTIVE, same row, first-seen and body kept, its match untouched', async () => {
      await sync([job(1), job(2)]);
      const j1 = await row('R-1');
      const u = await seedUser(db);
      const match = await db.jobMatch.create({
        data: {
          userId: u.userId,
          jobId: j1.id,
          resumeVersionId: u.versionId,
          overallScore: 40,
          technicalScore: 0,
          experienceScore: 0,
          missingSkills: [],
          verdict: 'SKIP',
          verdictCode: 'SCORE_BELOW_BAR',
          verdictReason: 'fictional',
          decidedAt: new Date(),
        },
      });
      await sync([job(2)]); // a complete crawl without R-1
      expect((await row('R-1')).status).toBe(JobStatus.REMOVED);
      await sync([unread(1), job(2)]);
      const back = await row('R-1');
      expect(back.status).toBe(JobStatus.ACTIVE);
      expect(back.id).toBe(j1.id);
      expect(back.firstSeenAt.getTime()).toBe(j1.firstSeenAt.getTime());
      expect(back.description).toBe(`${BODY} (1)`);
      expect(await db.job.count({ where: { companyId } })).toBe(2);
      expect(
        JSON.stringify(
          await db.jobMatch.findUniqueOrThrow({ where: { id: match.id } }),
        ),
      ).toBe(JSON.stringify(match));
    });

    it('D5. a complete board retires exactly the unlisted (an unread posting counts as listed); an incomplete one retires nothing', async () => {
      await sync([job(1), job(2), job(3), job(4)]);
      const r = await sync([job(1), unread(2), unread(3)]); // both statements in one sync
      expect(r.removed).toBe(1);
      expect((await row('R-4')).status).toBe(JobStatus.REMOVED);
      expect((await row('R-2')).status).toBe(JobStatus.ACTIVE);
      expect((await row('R-3')).description).toBe(`${BODY} (3)`);
      const partial = await sync([unread(1)], false);
      expect(partial.removed).toBe(0);
      expect(
        await db.job.count({ where: { companyId, status: JobStatus.ACTIVE } }),
      ).toBe(3);
    });

    it('D6. another source sending an empty body WITHOUT the flag: overwritten, as before', async () => {
      await sync([job(6)], true, 'greenhouse');
      await sync([job(6, { description: '' })], true, 'greenhouse');
      expect((await row('R-6')).description).toBe('');
    });

    it('D7. the same posting twice in one sync, and again in a later sync: one row (sequential syncs; concurrent ones are not tested)', async () => {
      const r = await sync([job(7), unread(7), job(8)]);
      expect(r.created).toBe(2);
      await sync([unread(7), job(8), unread(8)]);
      expect(await db.job.count({ where: { companyId } })).toBe(2);
      expect((await row('R-7')).description).toBe(`${BODY} (7)`); // the first occurrence won
    });

    it('D8. read, then unread twice (failed details), then read again: the body survives until the next read', async () => {
      await sync([job(9)]);
      await sync([unread(9)]);
      await sync([unread(9)]);
      expect((await row('R-9')).description).toBe(`${BODY} (9)`);
      queued = [];
      await sync([job(9, { description: `${BODY} (9, new)` })]);
      const j = await row('R-9');
      expect(j.description).toBe(`${BODY} (9, new)`);
      expect(queued).toEqual([j.id]);
    });
  },
);
