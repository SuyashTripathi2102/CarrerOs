import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'child_process';
import { join } from 'path';
import {
  DB_URL,
  openDb,
  profileSave,
  quietLogs,
  reset,
  seedCompany,
  seedJob,
  seedUser,
  services,
} from '../../../test/guard-fixtures';
import type { RequirementCheck } from '../notifications/decision';
import { writeScores } from './match-writes';
import { SCORE_JD_CHARS } from './requirement-check';

/**
 * C3a on a real Postgres: the skill check from the scoring answer is stored with the scores,
 * through the write-time guard, and the decision reads it back. Ends with the migration's down and
 * up paths. The AI is a fake; alerts are recorded, not sent. Every name and posting is fictional.
 * Needs BRIEF_INT_DATABASE_URL (a throwaway database marked careeros.throwaway = 'brief').
 */
const describeDb = DB_URL ? describe : describe.skip;
const API_DIR = join(__dirname, '..', '..', '..');
const MIGRATION = '20261219120000_c3a_requirement_check';
const DOWN = join(API_DIR, 'prisma', 'rollback', `${MIGRATION}.down.sql`);
const env = { ...process.env, DATABASE_URL: DB_URL, CHECKPOINT_DISABLE: '1' };

const READ_NOTHING_MISSING = {
  readable: true,
  mandatoryStated: true,
  missingMandatory: [],
  missingOptional: [],
};
const JAVA: RequirementCheck = {
  status: 'READ',
  missingMandatory: ['Java'],
  missingOptional: [],
};

/** A fake scoring AI: each job in the prompt gets the requirements `answers` gives it, or none. */
function scoringAi(ids: () => string[], answers: Record<string, unknown>) {
  const prompts: string[] = [];
  return {
    prompts,
    llm: {
      generateJson: (prompt: string) => {
        prompts.push(prompt);
        return Promise.resolve({
          scores: ids()
            .filter((id) => prompt.includes(id))
            .map((jobId) => ({
              jobId,
              overallScore: 92,
              technicalScore: 92,
              experienceScore: 90,
              missingSkills: ['old-list'],
              ...(answers[jobId] === undefined
                ? {}
                : { requirements: answers[jobId] }),
              reasoning: 'fictional',
            })),
        });
      },
    },
  };
}

describeDb('C3a: the skill check on a real Postgres', () => {
  let db: PrismaClient;

  beforeAll(async () => {
    quietLogs();
    db = await openDb();
  });
  afterAll(async () => db?.$disconnect());
  beforeEach(async () => {
    await reset(db);
  });

  const row = (userId: string, jobId: string) =>
    db.jobMatch.findFirstOrThrow({
      where: { userId, jobId },
      select: {
        id: true,
        verdict: true,
        verdictReason: true,
        actionRecommendation: true,
        targetRoleFit: true,
        overallScore: true,
        missingSkills: true,
        requirementCheck: true,
        decidedAt: true,
      },
    });

  it('C3a-1: each kind of answer is stored with its scores and decides the job', async () => {
    const u = await seedUser(db);
    const co = await seedCompany(db);
    const long = `${'Fictional posting. '.repeat(400).slice(0, SCORE_JD_CHARS)} TAIL-NOT-SENT`;
    const job = {
      read: await seedJob(db, co, 'read'),
      java: await seedJob(db, co, 'java'),
      silent: await seedJob(db, co, 'silent'),
      long: await seedJob(db, co, 'long', { description: long }),
      none: await seedJob(db, co, 'none'),
    };
    const ai = scoringAi(() => Object.values(job), {
      [job.read]: READ_NOTHING_MISSING,
      [job.java]: {
        ...READ_NOTHING_MISSING,
        missingMandatory: ['Java'],
        missingOptional: ['Docker'],
      },
      // job.silent: an answer without the field
      [job.long]: READ_NOTHING_MISSING,
      [job.none]: { ...READ_NOTHING_MISSING, mandatoryStated: false },
    });
    const s = services(db, ai.llm);
    expect(await s.matching.generateForUser(u.userId)).toEqual({
      matched: 5,
      scanned: 5,
    });

    // The request: the first 6,000 characters of each posting, never the rest.
    const all = ai.prompts.join('\n');
    expect(all).toContain(long.slice(0, SCORE_JD_CHARS));
    expect(all).not.toContain('TAIL-NOT-SENT');

    const read = await row(u.userId, job.read);
    expect(read).toMatchObject({
      verdict: 'APPLY',
      actionRecommendation: 'APPLY_NOW',
      missingSkills: [],
      requirementCheck: {
        status: 'READ',
        missingMandatory: [],
        missingOptional: [],
      },
    });

    const java = await row(u.userId, job.java);
    expect(java).toMatchObject({
      verdict: 'CONSIDER',
      missingSkills: ['java', 'docker'],
      requirementCheck: {
        status: 'READ',
        missingMandatory: ['Java'],
        missingOptional: ['Docker'],
      },
    });
    expect(java.verdictReason).toContain('optional skill missing: Docker');
    expect(java.verdictReason).toContain('⚠ required skill missing: Java');
    // Without the hold this would be WORTH_APPLYING: a strong role fit and resume match.
    expect(java.targetRoleFit).toBeGreaterThanOrEqual(85);
    expect(java.overallScore).toBeGreaterThanOrEqual(70);
    expect(java.actionRecommendation).toBe('REVIEW_FIRST');

    const silent = await row(u.userId, job.silent);
    expect(silent).toMatchObject({
      verdict: 'CONSIDER',
      actionRecommendation: 'REVIEW_FIRST',
      missingSkills: ['old-list'],
      requirementCheck: { status: 'FIELDS_MISSING' },
    });
    expect(silent.verdictReason).toContain(
      '⚠ required skills are unknown: the skill check came back incomplete',
    );

    const cut = await row(u.userId, job.long);
    expect(cut).toMatchObject({
      verdict: 'CONSIDER',
      actionRecommendation: 'REVIEW_FIRST',
      missingSkills: ['old-list'],
      requirementCheck: { status: 'UNREADABLE' },
    });
    expect(cut.verdictReason).toContain(
      '⚠ the skill requirements could not be read in full',
    );

    const none = await row(u.userId, job.none);
    expect(none).toMatchObject({
      verdict: 'APPLY',
      missingSkills: [],
      requirementCheck: { status: 'NONE_STATED', missingOptional: [] },
    });
    expect(none.verdictReason).toContain(
      'the posting names no required technology',
    );
  }, 60_000);

  async function scored(
    check?: RequirementCheck,
    missingSkills: string[] = [],
  ) {
    const u = await seedUser(db);
    const co = await seedCompany(db);
    const jobId = await seedJob(db, co, 'a');
    const key = { userId: u.userId, jobId, resumeVersionId: u.versionId };
    const scores = {
      overallScore: 92,
      technicalScore: 92,
      experienceScore: 90,
      missingSkills,
      reasoning: 'fictional',
    };
    const w = await writeScores(db, {
      ...key,
      profileRevision: 1,
      ...scores,
      ...(check ? { requirementCheck: check } : {}),
    });
    expect(w.written).toBe(true);
    return { u, jobId, key, scores, id: (w as { id: string }).id };
  }

  it('C3a-2: the guard keeps a binding row, and its check, as they are', async () => {
    const t = await scored(JAVA);
    const s = services(db, null);
    expect(
      (
        await s.opportunity.decideMatch(t.id, {
          mode: 'evaluate',
          profileRevision: 1,
        })
      ).written,
    ).toBe(true);
    const before = await row(t.u.userId, t.jobId);
    expect(before.requirementCheck).toEqual(JAVA);

    const other: RequirementCheck = { status: 'UNREADABLE' };
    expect(
      await writeScores(db, {
        ...t.key,
        profileRevision: 1,
        ...t.scores,
        requirementCheck: other,
      }),
    ).toMatchObject({ written: false, reason: 'ALREADY_DECIDED' });
    expect(await row(t.u.userId, t.jobId)).toEqual(before);

    await profileSave(db, t.u.versionId); // revision 2: a write from revision 1 is refused
    expect(
      await writeScores(db, {
        ...t.key,
        profileRevision: 1,
        ...t.scores,
        requirementCheck: other,
      }),
    ).toMatchObject({ written: false, reason: 'STALE_PROFILE' });
    expect(await row(t.u.userId, t.jobId)).toEqual(before);
  });

  it('C3a-3: a new score replaces the check; a write without one stores NULL', async () => {
    const t = await scored(JAVA);
    const nothing: RequirementCheck = {
      status: 'READ',
      missingMandatory: [],
      missingOptional: [],
    };
    await writeScores(db, {
      ...t.key,
      profileRevision: 1,
      ...t.scores,
      requirementCheck: nothing,
    });
    expect((await row(t.u.userId, t.jobId)).requirementCheck).toEqual(nothing);
    await writeScores(db, { ...t.key, profileRevision: 1, ...t.scores });
    expect((await row(t.u.userId, t.jobId)).requirementCheck).toBeNull();
  });

  it('C3a-4: rescore re-decides from the stored check, with no AI call', async () => {
    const t = await scored(JAVA, ['java']);
    await services(db, null).opportunity.decideMatch(t.id, {
      mode: 'evaluate',
      profileRevision: 1,
    });
    const before = await row(t.u.userId, t.jobId);
    expect(before.verdict).toBe('CONSIDER');

    const llm = {
      generateJson: () =>
        Promise.reject(new Error('rescore must not call the AI')),
    };
    const r = await services(db, llm).matching.rescoreExisting(t.u.userId);
    expect(r).toMatchObject({ rescored: 1, pending: 0 });
    const after = await row(t.u.userId, t.jobId);
    expect(after.decidedAt!.getTime()).toBeGreaterThan(
      before.decidedAt!.getTime(),
    );
    expect({ ...after, decidedAt: null }).toEqual({
      ...before,
      decidedAt: null,
    });
  });

  it('C3a-5: a row scored before C3a (NULL) keeps the old missing-skills rule', async () => {
    const old = await scored(undefined, ['kafka', 'scala', 'rust']);
    await services(db, null).opportunity.decideMatch(old.id, {
      mode: 'evaluate',
      profileRevision: 1,
    });
    const legacy = await row(old.u.userId, old.jobId);
    expect(legacy.requirementCheck).toBeNull();
    expect(legacy.verdictReason).toContain(
      'missing only kafka, scala, rust — learnable',
    );

    await reset(db);
    const now = await scored(
      {
        status: 'READ',
        missingMandatory: ['Kafka', 'Scala', 'Rust'],
        missingOptional: [],
      },
      ['kafka', 'scala', 'rust'],
    );
    await services(db, null).opportunity.decideMatch(now.id, {
      mode: 'evaluate',
      profileRevision: 1,
    });
    const c3a = await row(now.u.userId, now.jobId);
    expect(c3a.verdict).toBe('CONSIDER');
    expect(c3a.verdictReason).toContain(
      '⚠ required skills missing: Kafka, Scala, Rust',
    );
    expect(c3a.verdictReason).not.toContain('learnable');
  });

  describe('C3a-6: the migration, down and up (changes the schema, so it runs last and ends migrated)', () => {
    const prisma = (...args: string[]) =>
      execFileSync('npx', ['prisma', ...args], {
        cwd: API_DIR,
        env,
        stdio: 'pipe',
      });
    /**
     * What Prisma would change to make the database match the schema, as SQL. Compared as text, so
     * a difference the schema had before C3a (its raw-SQL columns) cannot pass for this one.
     */
    const drift = () =>
      prisma(
        'migrate',
        'diff',
        '--from-url',
        DB_URL!,
        '--to-schema-datamodel',
        'prisma/schema.prisma',
        '--script',
      ).toString();
    const column = async () =>
      Number(
        (
          await db.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM information_schema.columns
            WHERE table_name = 'job_matches' AND column_name = 'requirementCheck'`
        )[0].n,
      );
    const recorded = async () =>
      Number(
        (
          await db.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM _prisma_migrations
            WHERE migration_name = ${MIGRATION} AND finished_at IS NOT NULL AND rolled_back_at IS NULL`
        )[0].n,
      );
    // Raw SQL only while down-migrated: the generated client expects the column.
    const rows = () =>
      db.$queryRaw<
        { jobId: string; overallScore: number; missingSkills: string[] }[]
      >`
        SELECT "jobId", "overallScore", "missingSkills" FROM job_matches ORDER BY "jobId"`;

    afterAll(() => prisma('migrate', 'deploy')); // whatever happened, leave the database migrated

    it('down removes only the column and its record; up adds it back, empty, with no backfill', async () => {
      const t = await scored(JAVA, ['java']);
      const co = await seedCompany(db);
      const other = await seedJob(db, co, 'b');
      await writeScores(db, {
        ...t.key,
        jobId: other,
        profileRevision: 1,
        ...t.scores,
      });
      expect(await column()).toBe(1);
      expect(await recorded()).toBe(1);
      const migrated = drift();
      expect(migrated).not.toContain('requirementCheck');
      const before = await rows();

      prisma(
        'db',
        'execute',
        '--file',
        DOWN,
        '--schema',
        'prisma/schema.prisma',
      );
      expect(await column()).toBe(0);
      expect(await recorded()).toBe(0);
      expect(drift()).toMatch(/ADD COLUMN\s+"requirementCheck" JSONB/);
      expect(await rows()).toEqual(before);

      prisma('migrate', 'deploy');
      expect(await column()).toBe(1);
      expect(await recorded()).toBe(1);
      expect(drift()).toBe(migrated);
      expect(await rows()).toEqual(before);
      const checks = await db.$queryRaw<{ c: unknown }[]>`
        SELECT "requirementCheck" AS c FROM job_matches`;
      expect(checks.map((x) => x.c)).toEqual([null, null]);
    }, 120_000);
  });
});
