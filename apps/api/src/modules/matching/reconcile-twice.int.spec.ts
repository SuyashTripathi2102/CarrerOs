import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { MatchingService } from './matching.service';
import { OpportunityService } from '../opportunity/opportunity.service';
import { CLASSIFIER_VERSION } from './job-classifier.service';

/**
 * B18 regression tests on a real Postgres. A match the evaluation tick (reconcileForUser) has
 * decided must not be inspected again by the next tick or re-judged by matchNewJobs; a new job,
 * or a profile edit, still gets scored.
 *
 * No AI: the LLM is a fake that returns fixed scores for the seeded jobs; the classifier and the
 * embedder throw if called (classifications and vectors are seeded). Telegram is a stub.
 * Needs BRIEF_INT_DATABASE_URL, a throwaway database marked careeros.throwaway = 'brief'.
 */
const URL = process.env.BRIEF_INT_DATABASE_URL;
const describeDb = URL ? describe : describe.skip;
const N = 6;
const DESCRIPTION =
  'Fictional posting. You will build and run Node.js and TypeScript services, design REST APIs, ' +
  'write tests, review code and own features end to end with a small product team. ' +
  'Experience with PostgreSQL, React and cloud deployment is welcome. '.repeat(
    3,
  );

describeDb(
  'B18: does a second evaluation tick re-judge decided matches? (real Postgres)',
  () => {
    let db: PrismaClient;
    let userId: string;
    let jobIds: string[];
    const llmCalls: string[][] = [];
    const notified: string[] = [];
    /** The score the fake LLM gives next; a real LLM varies from call to call. */
    let nextScore = 92;

    function service(): MatchingService {
      const llm = {
        generateJson: (prompt: string) => {
          const ids = jobIds.filter((id) => prompt.includes(id));
          llmCalls.push(ids);
          return Promise.resolve({
            scores: ids.map((jobId) => ({
              jobId,
              overallScore: nextScore,
              technicalScore: nextScore,
              experienceScore: 90,
              missingSkills: [],
              reasoning: 'fictional',
            })),
          });
        },
      };
      const never = (what: string) => () => {
        throw new Error(`${what} must not be called in this harness`);
      };
      const sourceTrust = { trustFor: () => Promise.resolve(null) };
      const opportunity = new OpportunityService(
        db as never,
        sourceTrust as never,
      );
      const notifications = {
        maybeNotifyMatch: (id: string) => {
          notified.push(id);
          return Promise.resolve(true);
        },
        retryUndelivered: () => Promise.resolve(),
        sendDueCorrections: () => Promise.resolve(0),
      };
      return new MatchingService(
        db as never,
        llm as never,
        { embed: never('embedder'), embedBatch: never('embedder') } as never,
        opportunity,
        notifications as never,
        { classify: never('classifier') } as never,
        sourceTrust as never,
        { blockReason: () => Promise.resolve(null) } as never,
      );
    }

    async function snapshot() {
      return db.jobMatch.findMany({
        where: { userId },
        select: {
          id: true,
          jobId: true,
          verdict: true,
          decidedAt: true,
          decisionVersion: true,
          opportunityScore: true,
          resumeVersionId: true,
        },
        orderBy: { jobId: 'asc' },
      });
    }

    beforeAll(async () => {
      for (const l of ['log', 'warn', 'error'] as const)
        jest.spyOn(Logger.prototype, l).mockImplementation(() => undefined);
      db = new PrismaClient({ datasourceUrl: URL });
      const [{ marker }] = await db.$queryRaw<{ marker: string | null }[]>`
      SELECT current_setting('careeros.throwaway', true) AS marker`;
      if (marker !== 'brief')
        throw new Error('refusing to run: not a marked throwaway database');
    });
    afterAll(async () => db?.$disconnect());

    beforeEach(async () => {
      llmCalls.length = 0;
      notified.length = 0;
      nextScore = 92;
      await db.$executeRaw`TRUNCATE users, companies, jobs RESTART IDENTITY CASCADE`;
      const user = await db.user.create({
        data: { email: 'person@example.invalid', name: 'Fictional Person' },
      });
      userId = user.id;
      const resume = await db.resume.create({
        data: { userId, title: 'Fictional resume', isPrimary: true },
      });
      const version = await db.resumeVersion.create({
        data: {
          resumeId: resume.id,
          versionNumber: 1,
          fileKey: 'fictional/resume.pdf',
          activatedAt: new Date(),
          parsedJson: {
            structured: {
              fullName: 'Fictional Person',
              headline: 'Backend developer',
              totalYearsExperience: 2,
              skills: [{ name: 'node.js', category: 'backend', yearsOfUse: 2 }],
              experience: [],
              education: [],
              projects: [],
              certifications: [],
            },
          },
        },
      });
      await db.$executeRaw`
      INSERT INTO resume_embeddings (id, "resumeVersionId", model, vector)
      VALUES (${randomUUID()}, ${version.id}, 'fictional', array_fill(0.1::real, ARRAY[1536])::vector)`;
      const company = await db.company.create({
        data: { name: 'Fictional Co' },
      });
      jobIds = [];
      for (let i = 0; i < N; i++) {
        const job = await db.job.create({
          data: {
            companyId: company.id,
            externalId: `fictional-${i}`,
            title: `Backend Engineer ${i}`,
            description: DESCRIPTION,
            url: `https://jobs.example.invalid/${i}`,
            country: 'IN',
            location: 'Exampleville',
            status: 'ACTIVE',
            postedAt: new Date(Date.now() - 86_400_000),
            source: 'greenhouse',
          },
        });
        jobIds.push(job.id);
        await db.$executeRaw`
        INSERT INTO job_embeddings (id, "jobId", model, vector)
        VALUES (${randomUUID()}, ${job.id}, 'fictional', array_fill(0.1::real, ARRAY[1536])::vector)`;
        await db.jobClassification.create({
          data: {
            jobId: job.id,
            classifierVersion: CLASSIFIER_VERSION,
            primaryFunction: 'SOFTWARE_ENGINEERING',
            roleFamily: 'BACKEND',
            specializations: ['BACKEND'],
            codingIntensity: 'PRIMARY',
            developmentConfidence: 95,
            seniority: 'JUNIOR',
            minimumYears: 1,
            maximumYears: 3,
            requiredSkills: ['node.js'],
            preferredSkills: [],
            responsibilities: ['build APIs'],
            developmentEvidence: ['writes production code'],
            nonDevelopmentEvidence: [],
            classificationReason: 'fictional',
            classifiedAt: new Date(),
          },
        });
      }
    });

    it('tick 1 decides every job; tick 2 inspects none of them again', async () => {
      const svc = service();
      const r1 = await svc.reconcileForUser(userId, 100);
      const after1 = await snapshot();
      const callsAfter1 = llmCalls.length;
      const notifiedAfter1 = notified.length;

      const r2 = await svc.reconcileForUser(userId, 100);
      const after2 = await snapshot();

      // Evidence, printed for the report.
      const fmt = (rows: typeof after1) =>
        rows.map(
          (m) =>
            `${m.verdict}/${m.decisionVersion}/${m.decidedAt?.toISOString()}/${m.opportunityScore}`,
        );
      process.stdout.write(
        `\nTICK 1: inspected=${r1.inspected} created=${r1.created} apply=${r1.apply} notified=${r1.notified}; ` +
          `llm calls=${callsAfter1}; alerts=${notifiedAfter1}\n  ${fmt(after1).join('\n  ')}\n` +
          `TICK 2: inspected=${r2.inspected} created=${r2.created} apply=${r2.apply}; ` +
          `llm calls added=${llmCalls.length - callsAfter1}; alerts added=${notified.length - notifiedAfter1}\n` +
          `  ${fmt(after2).join('\n  ')}\n`,
      );

      expect(after1).toHaveLength(N);
      expect(after1.every((m) => m.decidedAt !== null)).toBe(true);
      expect(r2.inspected).toBe(0);
      expect(llmCalls.length).toBe(callsAfter1);
      expect(after2.map((m) => m.decidedAt?.getTime())).toEqual(
        after1.map((m) => m.decidedAt?.getTime()),
      );
    }, 60_000);

    it('H2 (regression): matchNewJobs does not re-judge matches a tick already decided and alerted', async () => {
      const svc = service();
      await svc.reconcileForUser(userId, 100);
      const after1 = await snapshot();

      nextScore = 30; // a later LLM call would score lower; it must not happen
      const callsBefore = llmCalls.length;
      const notifiedBefore = notified.length;
      const inc = await svc.matchNewJobs(jobIds);
      const after2 = await snapshot();

      expect(inc).toEqual({ matched: 0, notified: 0 });
      expect(llmCalls.length).toBe(callsBefore);
      expect(notified.length).toBe(notifiedBefore);
      expect(after2).toEqual(after1);
    }, 60_000);

    it('matchNewJobs still scores a genuinely new job, and only that one', async () => {
      const svc = service();
      await svc.reconcileForUser(userId, 100);
      const decided = await snapshot();

      const company = await db.company.findFirstOrThrow();
      const fresh = await db.job.create({
        data: {
          companyId: company.id,
          externalId: 'fictional-new',
          title: 'Backend Engineer new',
          description: DESCRIPTION,
          url: 'https://jobs.example.invalid/new',
          country: 'IN',
          location: 'Exampleville',
          status: 'ACTIVE',
          postedAt: new Date(),
          source: 'greenhouse',
        },
      });
      jobIds.push(fresh.id);
      await db.$executeRaw`
      INSERT INTO job_embeddings (id, "jobId", model, vector)
      VALUES (${randomUUID()}, ${fresh.id}, 'fictional', array_fill(0.1::real, ARRAY[1536])::vector)`;
      const cls = await db.jobClassification.findFirstOrThrow({
        where: { jobId: jobIds[0] },
      });
      const copy: Partial<typeof cls> = { ...cls };
      delete copy.id;
      delete copy.jobId;
      await db.jobClassification.create({
        data: {
          ...(copy as Omit<typeof cls, 'id' | 'jobId'>),
          jobId: fresh.id,
        },
      });

      const callsBefore = llmCalls.length;
      const inc = await svc.matchNewJobs(jobIds);

      expect(inc.matched).toBe(1);
      expect(llmCalls.slice(callsBefore)).toEqual([[fresh.id]]);
      const after = await snapshot();
      expect(after.filter((m) => m.jobId !== fresh.id)).toEqual(decided);
      expect(after.find((m) => m.jobId === fresh.id)?.decidedAt).not.toBeNull();
    }, 60_000);

    it('after a profile edit, decisions stop being binding and matchNewJobs scores again (as the belt does)', async () => {
      const svc = service();
      await svc.reconcileForUser(userId, 100);
      // A profile save, as the app performs it: the revision is raised with it (the database
      // refuses a profile change without that, since the write-time guard).
      await db.resumeVersion.updateMany({
        data: {
          profileUpdatedAt: new Date(),
          profileRevision: { increment: 1 },
        },
      });

      const callsBefore = llmCalls.length;
      const inc = await svc.matchNewJobs(jobIds);
      expect(inc.matched).toBe(N);
      expect(llmCalls.length).toBeGreaterThan(callsBefore);
      // Every row now carries fresh scores AND a fresh decision from the new revision (2), not the
      // revision-1 values the first tick left.
      const rows = await db.jobMatch.findMany({
        where: { userId },
        select: { scoredOnRevision: true, decidedOnRevision: true },
      });
      expect(rows).toHaveLength(N);
      expect(rows).toEqual(
        Array(N).fill({ scoredOnRevision: 2, decidedOnRevision: 2 }),
      );
    }, 60_000);
  },
);
