import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { DailyBriefService } from './daily-brief.service';

/**
 * The brief's "closest matches" (topOpportunities) against a real Postgres: a job this user's
 * decision refused (a gate refusal or a SKIP) is never listed, by the same rule Browse uses
 * (recommendationState). Undecided and NEEDS_REVIEW jobs stay, and so do refusals that belong to an
 * older resume version or to someone else.
 *
 * The data is built so that the rule is the ONLY reason for the outcome: the refused jobs were first
 * seen today and rank above the others (+12 for "Posted today"), so without the rule they would fill
 * the five places.
 *
 * Needs a THROWAWAY database, never a live one:
 *   BRIEF_INT_DATABASE_URL  the current schema (prisma migrate deploy)
 * The database must be marked `ALTER DATABASE ... SET careeros.throwaway = 'brief'`; the suite
 * refuses to run without that marker. Without the variable it is skipped. All data is fictional;
 * Telegram is a fake that records text.
 */
const URL = process.env.BRIEF_INT_DATABASE_URL;
const describeDb = URL ? describe : describe.skip;

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
const daysAgo = (d: number) => hoursAgo(d * 24);

const REFUSED = [
  'Refused Not Development',
  'Refused Core Stack',
  'Skipped Low Score',
];
const KEPT = [
  'Undecided',
  'Scored Not Decided',
  'Needs Review',
  'Refused Under An Old Version',
  'Refused For Someone Else',
];

describeDb(
  "the brief's closest matches leave out refused jobs (real Postgres)",
  () => {
    let prisma: PrismaClient;
    let userId: string;
    let sends: string[];
    let service: DailyBriefService;

    beforeAll(async () => {
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      prisma = new PrismaClient({ datasourceUrl: URL });
      const [{ marker }] = await prisma.$queryRaw<{ marker: string | null }[]>`
      SELECT current_setting('careeros.throwaway', true) AS marker
    `;
      if (marker !== 'brief') {
        await prisma.$disconnect();
        throw new Error(
          'refusing to run: this database is not marked as a brief throwaway',
        );
      }
    });

    afterAll(async () => {
      await prisma?.$disconnect();
    });

    /** A user with a primary resume; the version with the highest number is the active one. */
    async function person(email: string, versions: number) {
      const user = await prisma.user.create({
        data: { email, name: 'Fictional Person' },
      });
      const resume = await prisma.resume.create({
        data: { userId: user.id, title: 'Fictional resume', isPrimary: true },
      });
      const ids: string[] = [];
      for (let n = 1; n <= versions; n++) {
        const v = await prisma.resumeVersion.create({
          data: {
            resumeId: resume.id,
            versionNumber: n,
            fileKey: `fictional/resume-${n}.pdf`,
            activatedAt: daysAgo(versions - n),
          },
        });
        await prisma.$executeRaw`
        INSERT INTO resume_embeddings (id, "resumeVersionId", model, vector)
        VALUES (${randomUUID()}, ${v.id}, 'fictional', array_fill(0.1::real, ARRAY[1536])::vector)
      `;
        ids.push(v.id);
      }
      return { userId: user.id, versions: ids };
    }

    beforeEach(async () => {
      await prisma.$executeRaw`TRUNCATE users, companies, jobs RESTART IDENTITY CASCADE`;
      const me = await person('person@example.invalid', 2);
      const [oldVersion, active] = me.versions;
      userId = me.userId;
      const someone = await person('someone@example.invalid', 1);
      const company = await prisma.company.create({
        data: { name: 'Fictional Co' },
      });

      async function job(title: string, firstSeen: Date) {
        const j = await prisma.job.create({
          data: {
            companyId: company.id,
            externalId: title,
            title,
            description: 'Fictional description.',
            url: `https://jobs.example.invalid/${encodeURIComponent(title)}`,
            country: 'IN',
            location: 'Exampleville',
            status: 'ACTIVE',
            postedAt: firstSeen,
            firstSeenAt: firstSeen,
            lastSeenAt: hoursAgo(2),
          },
        });
        await prisma.$executeRaw`
        INSERT INTO job_embeddings (id, "jobId", model, vector)
        VALUES (${randomUUID()}, ${j.id}, 'fictional', array_fill(0.1::real, ARRAY[1536])::vector)
      `;
        return j.id;
      }
      const decision = (
        who: string,
        jobId: string,
        resumeVersionId: string,
        verdict: string | null,
        verdictCode: string | null,
        decided: boolean,
      ) =>
        prisma.jobMatch.create({
          data: {
            userId: who,
            jobId,
            resumeVersionId,
            overallScore: verdictCode === 'SCORE_BELOW_BAR' ? 40 : 0,
            technicalScore: 0,
            experienceScore: 0,
            missingSkills: [],
            verdict,
            verdictCode,
            verdictReason: 'fictional',
            decidedAt: decided ? new Date() : null,
          },
        });

      // Refused by this user's decision on the active version, and first seen today.
      await decision(
        userId,
        await job(REFUSED[0], hoursAgo(3)),
        active,
        'SKIP',
        'NOT_DEVELOPMENT',
        true,
      );
      await decision(
        userId,
        await job(REFUSED[1], hoursAgo(3)),
        active,
        'SKIP',
        'CORE_STACK_MISMATCH',
        true,
      );
      await decision(
        userId,
        await job(REFUSED[2], hoursAgo(3)),
        active,
        'SKIP',
        'SCORE_BELOW_BAR',
        true,
      );
      // Not refused for this user's active version; first seen ten days ago, so they rank lower.
      await job(KEPT[0], daysAgo(10));
      await decision(
        userId,
        await job(KEPT[1], daysAgo(10)),
        active,
        null,
        null,
        false,
      );
      await decision(
        userId,
        await job(KEPT[2], daysAgo(10)),
        active,
        'NEEDS_REVIEW',
        'AMBIGUOUS_NEEDS_REVIEW',
        true,
      );
      await decision(
        userId,
        await job(KEPT[3], daysAgo(10)),
        oldVersion,
        'SKIP',
        'NOT_DEVELOPMENT',
        true,
      );
      await decision(
        someone.userId,
        await job(KEPT[4], daysAgo(10)),
        someone.versions[0],
        'SKIP',
        'NOT_DEVELOPMENT',
        true,
      );

      sends = [];
      service = new DailyBriefService(
        prisma as never,
        {
          isConfigured: () => true,
          send: (text: string) => {
            sends.push(text);
            return Promise.resolve();
          },
        } as never,
        { get: () => undefined } as never,
      );
    });

    it('lists none of the refused jobs, however high they rank, and all five others', async () => {
      const data = await service.data(userId);
      const closest = data.topOpps.map((j) => j.title);
      for (const title of REFUSED) expect(closest).not.toContain(title);
      expect([...closest].sort()).toEqual([...KEPT].sort());
    });

    it("this user's composed brief never shows a refused job", async () => {
      // Composed for this user alone: the other person's brief may list these jobs, which nobody
      // refused for them.
      const composer = service as unknown as {
        compose(userId: string, name: string | null): Promise<string>;
      };
      const text = await composer.compose(userId, null);
      for (const title of REFUSED) expect(text).not.toContain(title);
      for (const title of KEPT) expect(text).toContain(title);
    });
  },
);
