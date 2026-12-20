import { PrismaClient } from '@prisma/client';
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

/**
 * B19 on a real Postgres: a Jooble job carries only the listing snippet its API returns (about 270
 * characters), so its requirements can never be read in full. Whatever the scoring answer says, the
 * stored check is UNREADABLE and the job is held at CONSIDER, labelled REVIEW_FIRST, on every path
 * that scores a job. Another source with the same text is judged as before. The AI is a fake;
 * alerts are recorded, not sent. Every name and posting is fictional.
 * Needs BRIEF_INT_DATABASE_URL (a throwaway database marked careeros.throwaway = 'brief').
 */
const describeDb = DB_URL ? describe : describe.skip;

/** A fictional listing excerpt of the length Jooble's API returns. */
const SNIPPET = (
  'Fictional listing excerpt. Node.js developer wanted for a small product team building REST ' +
  'APIs and internal tools. Experience with TypeScript, PostgreSQL and React is a plus. Remote ' +
  'friendly, hybrid in Exampleville. Apply on the employer site for the full description of '
)
  .padEnd(270, '.')
  .slice(0, 270);
const READ_NOTHING_MISSING = {
  readable: true,
  mandatoryStated: true,
  missingMandatory: [],
  missingOptional: [],
};
const HELD = 'the skill requirements could not be read in full';

/** A fake scoring AI that answers "read, nothing missing" for every job in the prompt. */
function readEverything(ids: () => string[]) {
  return {
    generateJson: (prompt: string) =>
      Promise.resolve({
        scores: ids()
          .filter((id) => prompt.includes(id))
          .map((jobId) => ({
            jobId,
            overallScore: 92,
            technicalScore: 92,
            experienceScore: 90,
            missingSkills: [],
            requirements: READ_NOTHING_MISSING,
            reasoning: 'fictional',
          })),
      }),
  };
}

describeDb(
  'B19: a Jooble snippet is never read as a whole posting (real Postgres)',
  () => {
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
          verdict: true,
          verdictReason: true,
          actionRecommendation: true,
          requirementCheck: true,
          decidedAt: true,
        },
      });

    /** One user, a Jooble snippet, a long Jooble text, and a control from another source with the same snippet. */
    async function jobs() {
      const u = await seedUser(db);
      const co = await seedCompany(db);
      const jooble = await seedJob(db, co, 'jooble-snippet', {
        description: SNIPPET,
      });
      const joobleLong = await seedJob(db, co, 'jooble-long', {
        description: `${SNIPPET} ${'More fictional text. '.repeat(90)}`,
      });
      const other = await seedJob(db, co, 'greenhouse-short', {
        description: SNIPPET,
      });
      await db.job.updateMany({
        where: { id: { in: [jooble, joobleLong] } },
        data: { source: 'jooble' },
      });
      return { u, jooble, joobleLong, other, ids: [jooble, joobleLong, other] };
    }

    async function expectHeld(userId: string, jobId: string) {
      const r = await row(userId, jobId);
      expect(r).toMatchObject({
        verdict: 'CONSIDER',
        actionRecommendation: 'REVIEW_FIRST',
        requirementCheck: { status: 'UNREADABLE' },
      });
      expect(r.verdictReason).toContain(`⚠ ${HELD}`);
    }

    async function expectReadAsBefore(userId: string, jobId: string) {
      const r = await row(userId, jobId);
      expect(r).toMatchObject({
        verdict: 'APPLY',
        actionRecommendation: 'APPLY_NOW',
        requirementCheck: {
          status: 'READ',
          missingMandatory: [],
          missingOptional: [],
        },
      });
      expect(r.verdictReason).not.toContain(HELD);
    }

    it('B19-1: generateForUser holds both Jooble jobs; the other source is judged as before', async () => {
      const t = await jobs();
      expect(SNIPPET.length).toBe(270);
      const s = services(
        db,
        readEverything(() => t.ids),
      );
      expect(await s.matching.generateForUser(t.u.userId)).toEqual({
        matched: 3,
        scanned: 3,
      });
      await expectHeld(t.u.userId, t.jooble);
      await expectHeld(t.u.userId, t.joobleLong);
      await expectReadAsBefore(t.u.userId, t.other);
    }, 60_000);

    it('B19-2: matchNewJobs (new jobs) holds the Jooble jobs too', async () => {
      const t = await jobs();
      const s = services(
        db,
        readEverything(() => t.ids),
      );
      await s.matching.matchNewJobs(t.ids);
      await expectHeld(t.u.userId, t.jooble);
      await expectHeld(t.u.userId, t.joobleLong);
      await expectReadAsBefore(t.u.userId, t.other);
    }, 60_000);

    it('B19-3: reconcileForUser holds the Jooble jobs too', async () => {
      const t = await jobs();
      const s = services(
        db,
        readEverything(() => t.ids),
      );
      await s.matching.reconcileForUser(t.u.userId);
      await expectHeld(t.u.userId, t.jooble);
      await expectHeld(t.u.userId, t.joobleLong);
      await expectReadAsBefore(t.u.userId, t.other);
    }, 60_000);

    it('B19-4: an existing Jooble row is left as it is; the next score of that job is held', async () => {
      const t = await jobs();
      // A row written before this change: scored "read, nothing missing" and decided APPLY.
      const before: RequirementCheck = {
        status: 'READ',
        missingMandatory: [],
        missingOptional: [],
      };
      const w = await writeScores(db, {
        userId: t.u.userId,
        jobId: t.jooble,
        resumeVersionId: t.u.versionId,
        profileRevision: 1,
        overallScore: 92,
        technicalScore: 92,
        experienceScore: 90,
        missingSkills: [],
        reasoning: 'fictional',
        requirementCheck: before,
      });
      const id = (w as { id: string }).id;
      const quiet = services(db, null);
      await quiet.opportunity.decideMatch(id, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      const old = await row(t.u.userId, t.jooble);
      expect(old.verdict).toBe('APPLY');

      // Re-deciding it from its stored scores (no AI) keeps its result: existing rows are not reprocessed.
      await quiet.matching.rescoreExisting(t.u.userId);
      expect({ ...(await row(t.u.userId, t.jooble)), decidedAt: null }).toEqual(
        { ...old, decidedAt: null },
      );

      // A profile save opens it for a fresh score, and the fresh score is held.
      await profileSave(db, t.u.versionId);
      const s = services(
        db,
        readEverything(() => t.ids),
      );
      await s.matching.generateForUser(t.u.userId);
      await expectHeld(t.u.userId, t.jooble);
    }, 60_000);
  },
);
