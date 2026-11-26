import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  DB_URL,
  fakeLlm,
  matchRow,
  openDb,
  profileSave,
  quietLogs,
  reset,
  seedCompany,
  seedJob,
  seedUser,
  services,
} from '../../../test/guard-fixtures';
import { writeScores } from './match-writes';

/**
 * B18b on a real Postgres: generateForUser's candidate selection (similarJobs) excludes jobs that
 * already have a binding decision, through the same shared predicate as the belt and matchNewJobs.
 * The point is that a decided job never reaches the LLM: it is not merely refused at write time
 * (the write-time guard still does that, as a separate protection). Fake LLM, alerts recorded, not
 * sent. Needs BRIEF_INT_DATABASE_URL (a throwaway database marked careeros.throwaway = 'brief').
 */
const describeDb = DB_URL ? describe : describe.skip;

describeDb(
  'B18b: generateForUser skips jobs with a binding decision (real Postgres)',
  () => {
    let db: PrismaClient;
    let jobIds: string[];

    beforeAll(async () => {
      quietLogs();
      db = await openDb();
    });
    afterAll(async () => db?.$disconnect());
    beforeEach(async () => {
      await reset(db);
      jobIds = [];
    });

    /** One user (revision 1) and job `a`, decided and binding on revision 1. */
    async function userWithDecidedJob() {
      const u = await seedUser(db);
      const co = await seedCompany(db);
      const a = await seedJob(db, co, 'a');
      jobIds.push(a);
      const s0 = services(db, null);
      const sc = await writeScores(db, {
        userId: u.userId,
        jobId: a,
        resumeVersionId: u.versionId,
        profileRevision: 1,
        overallScore: 92,
        technicalScore: 92,
        experienceScore: 90,
        missingSkills: [],
        reasoning: 'fictional',
      });
      const d = await s0.opportunity.decideMatch((sc as { id: string }).id, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      expect(d.written).toBe(true);
      return { ...u, co, a };
    }

    /** The discard lines the run logged (logDiscard), from the quietened Logger. */
    function discardLines(): string[] {
      return (Logger.prototype.log as unknown as jest.Mock).mock.calls
        .map((c: unknown[]) => c[0])
        .filter(
          (m): m is string =>
            typeof m === 'string' && m.startsWith('match write discarded'),
        );
    }

    it('B18b-1: a decided job is excluded at selection: it never reaches the LLM, its row is unchanged, nothing is discarded', async () => {
      const t = await userWithDecidedJob();
      const b = await seedJob(db, t.co, 'b'); // undecided
      jobIds.push(b);
      const decidedBefore = await matchRow(db, t.userId, t.a);
      expect(decidedBefore?.decidedAt).not.toBeNull();

      const f = fakeLlm(() => jobIds);
      const s = services(db, f.llm);
      (Logger.prototype.log as unknown as jest.Mock).mockClear();
      const r = await s.matching.generateForUser(t.userId);

      // Selected: only b. `scanned` is the candidate count, taken before the gate and the LLM.
      expect(r).toEqual({ matched: 1, scanned: 1 });
      // Every prompt the LLM received named b and never a.
      expect(f.calls).toEqual([[b]]);
      // a is untouched, b is decided and alerted, and no write was refused.
      expect(await matchRow(db, t.userId, t.a)).toEqual(decidedBefore);
      const rowB = await matchRow(db, t.userId, b);
      expect(rowB).toMatchObject({ decidedOnRevision: 1, scoredOnRevision: 1 });
      expect(s.alerts).toEqual([rowB!.id]);
      expect(discardLines()).toEqual([]);
    }, 60_000);

    it('B18b-2: after a profile save the old decision is no longer binding: the job is selected again and decided on revision 2', async () => {
      const t = await userWithDecidedJob();
      const before = await matchRow(db, t.userId, t.a);
      await profileSave(db, t.versionId); // revision 2: the revision-1 decision stops binding

      const f = fakeLlm(() => jobIds);
      const s = services(db, f.llm);
      await new Promise((r) => setTimeout(r, 10));
      const r = await s.matching.generateForUser(t.userId);

      expect(r).toEqual({ matched: 1, scanned: 1 });
      expect(f.calls).toEqual([[t.a]]);
      const after = await matchRow(db, t.userId, t.a);
      expect(after?.id).toBe(before?.id);
      expect(after).toMatchObject({
        decidedOnRevision: 2,
        scoredOnRevision: 2,
      });
      expect(after!.decidedAt!.getTime()).toBeGreaterThan(
        before!.decidedAt!.getTime(),
      );
      expect(s.alerts).toEqual([after!.id]);
    }, 60_000);
  },
);
