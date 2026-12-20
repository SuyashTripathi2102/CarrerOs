import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { DailyBriefService } from './daily-brief.service';

/**
 * Telegram v2 + stale-job suppression phase A against a real Postgres: the
 * combined brief and 14:00 digest SQL, end to end. The unit specs check the
 * queries are built with the freshness predicate; this one runs them.
 *
 * The data is built so that each rule is the ONLY reason for the outcome:
 * - the unverified APPLY has the higher opportunity score (95 vs 80), so
 *   "Do today" shows only the recent one solely because of the 48-hour rule;
 * - the unverified CONSIDER has the higher priority (WORTH_APPLYING vs
 *   LOW_PRIORITY) and the higher score (90 vs 60), so it sorts below the recent
 *   one solely because freshness is the first ordering key.
 *
 * Needs a THROWAWAY database, never a live one:
 *   BRIEF_INT_DATABASE_URL  the current schema (prisma migrate deploy)
 * The database must be marked `ALTER DATABASE ... SET careeros.throwaway =
 * 'brief'`; the suite refuses to run without that marker. Without the variable
 * it is skipped. All data is fictional; Telegram is a fake that records text.
 */
const URL = process.env.BRIEF_INT_DATABASE_URL;
const describeDb = URL ? describe : describe.skip;

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
const daysAgo = (d: number) => hoursAgo(d * 24);

describeDb('combined v2 brief and digest freshness (real Postgres)', () => {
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

  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE users, companies, jobs RESTART IDENTITY CASCADE`;
    const user = await prisma.user.create({
      data: { email: 'person@example.invalid', name: 'Fictional Person' },
    });
    userId = user.id;
    const resume = await prisma.resume.create({
      data: { userId, title: 'Fictional resume', isPrimary: true },
    });
    const version = await prisma.resumeVersion.create({
      data: {
        resumeId: resume.id,
        versionNumber: 1,
        fileKey: 'fictional/resume.pdf',
        activatedAt: new Date(),
      },
    });
    await prisma.$executeRaw`
      INSERT INTO resume_embeddings (id, "resumeVersionId", model, vector)
      VALUES (${randomUUID()}, ${version.id}, 'fictional', array_fill(0.1::real, ARRAY[1536])::vector)
    `;
    const company = await prisma.company.create({
      data: { name: 'Fictional Co' },
    });

    async function job(
      title: string,
      seen: Date,
      posted: Date,
      verdict: 'APPLY' | 'CONSIDER',
      action: string,
      opportunity: number,
    ) {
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
          postedAt: posted,
          lastSeenAt: seen,
        },
      });
      await prisma.$executeRaw`
        INSERT INTO job_embeddings (id, "jobId", model, vector)
        VALUES (${randomUUID()}, ${j.id}, 'fictional', array_fill(0.1::real, ARRAY[1536])::vector)
      `;
      await prisma.jobMatch.create({
        data: {
          userId,
          jobId: j.id,
          resumeVersionId: version.id,
          overallScore: 85,
          technicalScore: 85,
          experienceScore: 85,
          missingSkills: [],
          verdict,
          actionRecommendation: action,
          opportunityScore: opportunity,
          decidedAt: new Date(),
        },
      });
    }

    await job(
      'Apply Recent',
      hoursAgo(2),
      daysAgo(2),
      'APPLY',
      'APPLY_NOW',
      80,
    );
    await job('Apply Stale', daysAgo(5), daysAgo(3), 'APPLY', 'APPLY_NOW', 95);
    await job(
      'Consider Recent',
      hoursAgo(3),
      daysAgo(2),
      'CONSIDER',
      'LOW_PRIORITY',
      60,
    );
    await job(
      'Consider Stale',
      daysAgo(6),
      daysAgo(4),
      'CONSIDER',
      'WORTH_APPLYING',
      90,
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

  const factsOf = (text: string, title: string) => {
    const lines = text.split('\n');
    const i = lines.findIndex((l) => l.includes(title));
    return i >= 0 ? lines[i + 1] : undefined;
  };

  it('the digest puts the recent job first even against higher priority and score, and labels the unverified one', async () => {
    await service.sendConsiderDigest();

    expect(sends).toHaveLength(1);
    const text = sends[0];
    expect(text.indexOf('Consider Recent')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('Consider Recent')).toBeLessThan(
      text.indexOf('Consider Stale'),
    );
    expect(factsOf(text, 'Consider Recent')).not.toContain('unverified');
    expect(factsOf(text, 'Consider Stale')).toContain(
      'unverified, last seen 6 days ago',
    );
  });

  it('"Do today" and its "closest" fallback leave out the unverified APPLY, despite its higher score', async () => {
    const data = await service.data(userId);

    expect(data.mustApply.map((j) => j.title)).toEqual(['Apply Recent']);
    const closest = data.topOpps.map((j) => j.title);
    expect(closest).not.toContain('Apply Stale');
    expect(closest).not.toContain('Consider Stale');
  });

  it('the composed brief applies both rules: "Do today" recent only; "Worth a look" recent first, unverified labelled', async () => {
    await service.sendAll();

    expect(sends).toHaveLength(1);
    const text = sends[0];
    const doToday = text.slice(
      text.indexOf('<b>Do today</b>'),
      text.indexOf('<b>Worth a look</b>'),
    );
    expect(doToday).toContain('Apply Recent');
    expect(doToday).not.toContain('Apply Stale');
    const worth = text.slice(text.indexOf('<b>Worth a look</b>'));
    expect(worth.indexOf('Consider Recent')).toBeLessThan(
      worth.indexOf('Consider Stale'),
    );
    expect(factsOf(worth, 'Consider Stale')).toContain(
      'unverified, last seen 6 days ago',
    );
    expect(factsOf(worth, 'Consider Recent')).not.toContain('unverified');
  });
});
