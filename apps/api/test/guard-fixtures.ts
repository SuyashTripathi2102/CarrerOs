/**
 * Shared fixtures for the write-time guard's database tests (design revision 6). Test-only: this
 * folder is excluded from the build. Every name, address and posting below is fictional.
 *
 * Needs BRIEF_INT_DATABASE_URL: a throwaway database marked careeros.throwaway = 'brief'.
 * - openDb() refuses to start without that variable. Prisma would otherwise fall back to the
 *   schema's DATABASE_URL.
 * - It also refuses an unmarked database.
 * - The marker is an operational check, not a security boundary: any session can set a custom
 *   setting. Isolation comes from the runner, which starts a fresh container on a random loopback
 *   port with credentials that exist nowhere else.
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { MatchingService } from '../src/modules/matching/matching.service';
import { OpportunityService } from '../src/modules/opportunity/opportunity.service';
import { CLASSIFIER_VERSION } from '../src/modules/matching/job-classifier.service';

export const DB_URL = process.env.BRIEF_INT_DATABASE_URL;

/**
 * A client on its own connection pool, refused unless the database is the marked throwaway.
 * `timeZone`, when given, is every session's time zone (through Prisma's `options` parameter).
 */
export async function openDb(timeZone?: string): Promise<PrismaClient> {
  // Fail closed BEFORE constructing a client: with no datasourceUrl, Prisma uses DATABASE_URL.
  if (!DB_URL || DB_URL.trim() === '')
    throw new Error('refusing to run: BRIEF_INT_DATABASE_URL is not set');
  const options = timeZone
    ? `${DB_URL.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c TimeZone=${timeZone}`)}`
    : '';
  const db = new PrismaClient({ datasourceUrl: DB_URL + options });
  const [{ marker }] = await db.$queryRaw<{ marker: string | null }[]>`
    SELECT current_setting('careeros.throwaway', true) AS marker`;
  if (marker !== 'brief') {
    await db.$disconnect();
    throw new Error('refusing to run: not a marked throwaway database');
  }
  return db;
}

export function quietLogs(): void {
  for (const l of ['log', 'warn', 'error'] as const)
    jest.spyOn(Logger.prototype, l).mockImplementation(() => undefined);
}

export const DESCRIPTION =
  'Fictional posting. You will build and run Node.js and TypeScript services, design REST APIs, ' +
  'write tests, review code and own features end to end with a small product team. ' +
  'Experience with PostgreSQL, React and cloud deployment is welcome. '.repeat(
    3,
  );

export interface Profile {
  skills: string[];
  years: number;
}

export function profileJson(p: Profile) {
  return {
    fullName: 'Fictional Person',
    email: null,
    phone: null,
    headline: 'Backend developer',
    totalYearsExperience: p.years,
    targetRoles: ['Backend Engineer'],
    skills: p.skills,
    experience: [],
    projects: [],
    education: [],
    summaryForMatching: 'Fictional backend developer.',
  };
}

export async function reset(db: PrismaClient): Promise<void> {
  await db.$executeRaw`TRUNCATE users, companies, jobs RESTART IDENTITY CASCADE`;
}

/** A user with one primary resume and one activated version (revision 1) with an embedding. */
export async function seedUser(
  db: PrismaClient,
  opts: { email?: string; profile?: Profile } = {},
): Promise<{ userId: string; resumeId: string; versionId: string }> {
  const profile = opts.profile ?? { skills: ['node.js'], years: 2 };
  const user = await db.user.create({
    data: {
      email: opts.email ?? 'person@example.invalid',
      name: 'Fictional Person',
    },
  });
  const resume = await db.resume.create({
    data: { userId: user.id, title: 'Fictional resume', isPrimary: true },
  });
  const versionId = await addVersion(db, resume.id, 1, profile, true);
  return { userId: user.id, resumeId: resume.id, versionId };
}

export async function addVersion(
  db: PrismaClient,
  resumeId: string,
  versionNumber: number,
  profile: Profile,
  activated: boolean,
): Promise<string> {
  const version = await db.resumeVersion.create({
    data: {
      resumeId,
      versionNumber,
      fileKey: `fictional/resume-${versionNumber}.pdf`,
      activatedAt: activated ? new Date() : null,
      parsedJson: {
        rawText: 'Fictional Person. Backend developer. node.js',
        structured: {
          fullName: 'Fictional Person',
          headline: 'Backend developer',
          totalYearsExperience: profile.years,
          skills: profile.skills.map((name) => ({
            name,
            category: 'backend',
            yearsOfUse: 2,
          })),
          experience: [],
          education: [],
          projects: [],
          certifications: [],
        },
      },
      confirmedProfile: profileJson(profile),
    },
  });
  await db.$executeRaw`
    INSERT INTO resume_embeddings (id, "resumeVersionId", model, vector)
    VALUES (${randomUUID()}, ${version.id}, 'fictional', array_fill(0.1::real, ARRAY[1536])::vector)`;
  return version.id;
}

export async function seedCompany(db: PrismaClient): Promise<string> {
  return (await db.company.create({ data: { name: 'Fictional Co' } })).id;
}

/** An active, embedded, classified (eligible backend) job. */
export async function seedJob(
  db: PrismaClient,
  companyId: string,
  key: string,
  opts: { description?: string } = {},
): Promise<string> {
  const job = await db.job.create({
    data: {
      companyId,
      externalId: `fictional-${key}`,
      title: `Backend Engineer ${key}`,
      description: opts.description ?? DESCRIPTION,
      url: `https://jobs.example.invalid/${key}`,
      country: 'IN',
      location: 'Exampleville',
      status: 'ACTIVE',
      postedAt: new Date(Date.now() - 86_400_000),
      source: 'greenhouse',
    },
  });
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
  return job.id;
}

/**
 * A fake LLM: answers every score request with `score()` for each job id it finds in the prompt.
 * `hold()` makes the NEXT call wait until `release()`, so a test can pause one path mid-scoring.
 */
export function fakeLlm(jobIdsOf: () => string[]) {
  const calls: string[][] = [];
  let nextScore = 92;
  let gate: { entered: () => void; wait: Promise<void> } | null = null;
  return {
    calls,
    setScore: (n: number) => (nextScore = n),
    /** Hold the NEXT call: `started` resolves when it begins, `release()` lets it answer. */
    hold(): { started: Promise<void>; release: () => void } {
      const started = deferred();
      const go = deferred();
      gate = { entered: started.resolve, wait: go.promise };
      return { started: started.promise, release: go.resolve };
    },
    llm: {
      generateJson: async (prompt: string) => {
        const ids = jobIdsOf().filter((id) => prompt.includes(id));
        calls.push(ids);
        const score = nextScore;
        if (gate) {
          const g = gate;
          gate = null;
          g.entered();
          await g.wait;
        }
        return {
          scores: ids.map((jobId) => ({
            jobId,
            overallScore: score,
            technicalScore: score,
            experienceScore: 90,
            missingSkills: [],
            reasoning: 'fictional',
          })),
        };
      },
    },
  };
}

/** Services over `db`, with no AI, no embedder, no classifier, and alerts recorded, not sent. */
export function services(db: PrismaClient, llm: unknown) {
  const never = (what: string) => () => {
    throw new Error(`${what} must not be called in this harness`);
  };
  const sourceTrust = { trustFor: () => Promise.resolve(null) };
  const opportunity = new OpportunityService(db as never, sourceTrust as never);
  const alerts: string[] = [];
  const notifications = {
    maybeNotifyMatch: (id: string) => {
      alerts.push(id);
      return Promise.resolve(true);
    },
    retryUndelivered: () => Promise.resolve(),
    sendDueCorrections: () => Promise.resolve(0),
  };
  const matching = new MatchingService(
    db as never,
    llm as never,
    { embed: never('embedder'), embedBatch: never('embedder') } as never,
    opportunity,
    notifications as never,
    { classify: never('classifier') } as never,
    sourceTrust as never,
    { blockReason: () => Promise.resolve(null) } as never,
  );
  return { matching, opportunity, alerts };
}

/** Raise a version's profile revision the way saveProfile does (passes the trigger). */
export async function profileSave(
  db: PrismaClient,
  versionId: string,
): Promise<void> {
  await db.resumeVersion.update({
    where: { id: versionId },
    data: { profileUpdatedAt: new Date(), profileRevision: { increment: 1 } },
  });
}

export async function revisionOf(
  db: PrismaClient,
  versionId: string,
): Promise<number> {
  return (
    await db.resumeVersion.findUniqueOrThrow({
      where: { id: versionId },
      select: { profileRevision: true },
    })
  ).profileRevision;
}

export async function matchRow(
  db: PrismaClient,
  userId: string,
  jobId: string,
) {
  return db.jobMatch.findFirst({
    where: { userId, jobId },
    select: {
      id: true,
      verdict: true,
      verdictCode: true,
      decidedAt: true,
      decidedOnRevision: true,
      scoredOnRevision: true,
      overallScore: true,
      opportunityScore: true,
      scoreBreakdown: true,
      specializationFit: true,
      resumeVersionId: true,
    },
  });
}

/** Wait until some backend on this database is waiting on a lock while running `like`. */
export async function waitForLockWait(
  db: PrismaClient,
  like: string,
  timeoutMs = 4000,
) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${'%' + like + '%'}`;
    if (Number(n) > 0) return;
    if (Date.now() > until) {
      const activity = await db.$queryRaw<
        { state: string | null; wait: string | null; query: string | null }[]
      >`
        SELECT state, wait_event_type || ':' || COALESCE(wait_event, '') AS wait,
               left(regexp_replace(query, '\\s+', ' ', 'g'), 400) AS query
        FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`;
      throw new Error(
        `no backend waited on a lock for ${like}; activity:\n` +
          activity.map((a) => `  ${a.state} ${a.wait} ${a.query}`).join('\n'),
      );
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
