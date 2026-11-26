import { PrismaClient } from '@prisma/client';
import {
  DB_URL,
  DESCRIPTION,
  deferred,
  fakeLlm,
  matchRow,
  openDb,
  profileSave,
  quietLogs,
  reset,
  revisionOf,
  seedCompany,
  seedJob,
  seedUser,
  addVersion,
  services,
  waitForLockWait,
} from '../../../test/guard-fixtures';
import * as matchWrites from './match-writes';
import { writeGateDecision, writeScores } from './match-writes';
import {
  bindingIdsUnderRevisionRule,
  bindingIdsUnderTimeRule,
} from './binding-set';
import { readScoreModules } from '../opportunity/opportunity.service';
import {
  DEFAULT_ROLE_PROFILE,
  MIN_DESCRIPTION_CHARS,
  eligibility,
} from './role-classification';
import { PIPELINE_DECISION_VERSION } from './pipeline-version';
import { ResumesService } from '../resumes/resumes.service';
import { ResumesRepository } from '../resumes/resumes.repository';

/**
 * The write-time guard on a real Postgres (design revision 6, tests T1–T10 and T12–T15, plus T17
 * and the NULL-verdictCode pin added in review). Two
 * PrismaClients (two connection pools) stand for two paths, so where an ordering matters it is the
 * database that decides it, not the event loop. No AI: the LLM is a fake; alerts are recorded, not
 * sent. Needs BRIEF_INT_DATABASE_URL (a throwaway database marked careeros.throwaway = 'brief').
 */
const describeDb = DB_URL ? describe : describe.skip;

const scores = (overall: number) => ({
  overallScore: overall,
  technicalScore: overall,
  experienceScore: 90,
  missingSkills: [] as string[],
  reasoning: 'fictional',
});

describeDb('write-time guard (real Postgres)', () => {
  let db: PrismaClient;
  let db2: PrismaClient;
  let jobIds: string[];

  beforeAll(async () => {
    quietLogs();
    db = await openDb();
    db2 = await openDb();
  });
  afterAll(async () => {
    await db?.$disconnect();
    await db2?.$disconnect();
  });
  beforeEach(async () => {
    await reset(db);
    jobIds = [];
  });

  async function oneJob() {
    const u = await seedUser(db);
    const co = await seedCompany(db);
    const job = await seedJob(db, co, 'a');
    jobIds.push(job);
    return { ...u, job };
  }

  const key = (
    u: { userId: string; versionId: string },
    job: string,
    rev: number,
  ) => ({
    userId: u.userId,
    jobId: job,
    resumeVersionId: u.versionId,
    profileRevision: rev,
  });

  it('T1/T2: two paths select the same undecided job; the first decision wins, the other path writes nothing and alerts nothing', async () => {
    const u = await oneJob();
    const f = fakeLlm(() => jobIds);
    const s = services(db, f.llm);

    // Path A (the belt) selects the job and is held inside its LLM call.
    const held = f.hold();
    const belt = s.matching.reconcileForUser(u.userId, 100);
    await held.started;

    // Path B (incremental) selects the same, still undecided job, scores, decides and alerts.
    f.setScore(40);
    const inc = await s.matching.matchNewJobs([u.job]);
    expect(inc.matched).toBe(1);
    const afterB = await matchRow(db, u.userId, u.job);
    expect(afterB?.decidedAt).not.toBeNull();

    // Path A resumes: its score write finds a binding row and stores nothing.
    held.release();
    const report = await belt;

    expect(report.created).toBe(0);
    expect(report.discarded).toEqual({ 'score:ALREADY_DECIDED': 1 });
    expect(await matchRow(db, u.userId, u.job)).toEqual(afterB);
    expect(s.alerts).toEqual([afterB!.id]);
    expect(f.calls).toHaveLength(2); // both paid for the LLM call: G3, deferred by decision
  }, 60_000);

  it('T2 (decision stage): a path whose scores were written decides nothing once another path decided', async () => {
    const u = await oneJob();
    const a = services(db, null);
    const b = services(db2, null);
    const sa = await writeScores(db, { ...key(u, u.job, 1), ...scores(92) });
    const sb = await writeScores(db2, { ...key(u, u.job, 1), ...scores(40) });
    expect(sa.written && sb.written).toBe(true);
    const db_ = await b.opportunity.decideMatch((sb as { id: string }).id, {
      mode: 'evaluate',
      profileRevision: 1,
    });
    expect(db_.written).toBe(true);
    const before = await matchRow(db, u.userId, u.job);
    const da = await a.opportunity.decideMatch((sa as { id: string }).id, {
      mode: 'evaluate',
      profileRevision: 1,
    });
    expect(da).toMatchObject({ written: false, reason: 'ALREADY_DECIDED' });
    expect(await matchRow(db, u.userId, u.job)).toEqual(before);
  });

  it('T3: interleaved score writes; the stored verdict is computed from the stored scores', async () => {
    const u = await oneJob();
    const a = services(db, null);
    const b = services(db2, null);
    const sa = await writeScores(db, { ...key(u, u.job, 1), ...scores(92) });
    const sb = await writeScores(db2, { ...key(u, u.job, 1), ...scores(40) }); // same revision: allowed
    expect(sa.written && sb.written).toBe(true);
    const id = (sa as { id: string }).id;
    expect((sb as { id: string }).id).toBe(id);

    expect(
      (
        await a.opportunity.decideMatch(id, {
          mode: 'evaluate',
          profileRevision: 1,
        })
      ).written,
    ).toBe(true);
    expect(
      await b.opportunity.decideMatch(id, {
        mode: 'evaluate',
        profileRevision: 1,
      }),
    ).toMatchObject({
      written: false,
      reason: 'ALREADY_DECIDED',
    });
    const row = await matchRow(db, u.userId, u.job);
    expect(row?.overallScore).toBe(40);
    const resumeFit = readScoreModules(row?.scoreBreakdown).find(
      (m) => m.module === 'resumeFit',
    );
    expect(resumeFit?.score).toBe(40); // decided from the stored (B's) scores, not A's 92
  });

  it('T4: a profile edit between selection and decision; no binding decision, and the next tick judges with the new profile', async () => {
    const u = await oneJob();
    const f = fakeLlm(() => jobIds);
    const s = services(db, f.llm);
    const sc = await writeScores(db, { ...key(u, u.job, 1), ...scores(92) });
    await profileSave(db, u.versionId); // revision 2
    const d = await s.opportunity.decideMatch((sc as { id: string }).id, {
      mode: 'evaluate',
      profileRevision: 1,
    });
    expect(d).toMatchObject({
      written: false,
      reason: 'STALE_PROFILE',
      current: 2,
    });
    expect((await matchRow(db, u.userId, u.job))?.decidedAt).toBeNull();

    const r = await s.matching.reconcileForUser(u.userId, 100);
    expect(r.created).toBe(1);
    expect(f.calls).toEqual([[u.job]]);
    const row = await matchRow(db, u.userId, u.job);
    expect(row).toMatchObject({ decidedOnRevision: 2, scoredOnRevision: 2 });
  }, 60_000);

  it('T5: a gate write racing a decided match changes nothing', async () => {
    const u = await oneJob();
    const s = services(db, null);
    const sc = await writeScores(db, { ...key(u, u.job, 1), ...scores(92) });
    await s.opportunity.decideMatch((sc as { id: string }).id, {
      mode: 'evaluate',
      profileRevision: 1,
    });
    const before = await matchRow(db, u.userId, u.job);
    const g = await writeGateDecision(db2, {
      ...key(u, u.job, 1),
      verdict: 'SKIP',
      code: 'NOT_DEVELOPMENT',
      reason: 'fictional',
      decidedAt: new Date(),
    });
    expect(g).toMatchObject({ written: false, reason: 'ALREADY_DECIDED' });
    expect(await matchRow(db, u.userId, u.job)).toEqual(before);
  });

  it('T6: rescore re-decides a binding row from its stored scores, with no LLM call and no score or gate write', async () => {
    const u = await oneJob();
    // Any LLM call fails the rescore loudly.
    const llm = {
      generateJson: () =>
        Promise.reject(new Error('T6: rescore must not call the LLM')),
    };
    const s = services(db, llm);
    const sc = await writeScores(db, { ...key(u, u.job, 1), ...scores(92) });
    const id = (sc as { id: string }).id;
    await s.opportunity.decideMatch(id, {
      mode: 'evaluate',
      profileRevision: 1,
    });
    const before = await matchRow(db, u.userId, u.job);
    // The binding row is exactly what the score write's guard refuses; rescore must not need it.
    const scoreWrites = jest.spyOn(matchWrites, 'writeScores');
    const gateWrites = jest.spyOn(matchWrites, 'writeGateDecision');
    try {
      await new Promise((r) => setTimeout(r, 10));
      const r = await s.matching.rescoreExisting(u.userId);
      // notified: the harness's alert recorder always reports "sent".
      expect(r).toEqual({ rescored: 1, notified: 1, pending: 0 });
      expect(scoreWrites).not.toHaveBeenCalled();
      expect(gateWrites).not.toHaveBeenCalled();
    } finally {
      scoreWrites.mockRestore();
      gateWrites.mockRestore();
    }
    const after = await matchRow(db, u.userId, u.job);
    expect(after?.id).toBe(id);
    expect(after!.decidedAt!.getTime()).toBeGreaterThan(
      before!.decidedAt!.getTime(),
    );
    // The scores the decision was made from are untouched; only the decision was rewritten.
    expect(after).toMatchObject({
      overallScore: 92,
      scoredOnRevision: 1,
      decidedOnRevision: 1,
    });
  });

  it('T7: a failed or timed-out decision transaction writes nothing and alerts nothing', async () => {
    const u = await oneJob();
    const f = fakeLlm(() => jobIds);
    const s = services(db, f.llm);
    s.opportunity.beforeDecisionWrite = () =>
      Promise.reject(new Error('fictional failure'));
    const inc = await s.matching.matchNewJobs([u.job]);
    expect(inc).toEqual({ matched: 1, notified: 0 });
    expect(s.alerts).toEqual([]);
    const row = await matchRow(db, u.userId, u.job);
    expect(row?.decidedAt).toBeNull();
    expect(row?.scoredOnRevision).toBe(1); // the scores stay; the job stays open

    // A transaction that outlives its timeout is rolled back the same way.
    s.opportunity.beforeDecisionWrite = () =>
      new Promise((r) => setTimeout(r, 5_600));
    const d = await s.opportunity.decideMatch(row!.id, {
      mode: 'evaluate',
      profileRevision: 1,
    });
    expect(d).toMatchObject({ written: false, reason: 'TX_FAILED' });
    expect((await matchRow(db, u.userId, u.job))?.decidedAt).toBeNull();
  }, 30_000);

  it('T8: a crash between the decision commit and the alert; no later pass judges or alerts it again', async () => {
    const u = await oneJob();
    const f = fakeLlm(() => jobIds);
    const s = services(db, f.llm);
    const sc = await writeScores(db, { ...key(u, u.job, 1), ...scores(92) });
    // Committed, then "crashed": the alert step never ran.
    expect(
      (
        await s.opportunity.decideMatch((sc as { id: string }).id, {
          mode: 'evaluate',
          profileRevision: 1,
        })
      ).written,
    ).toBe(true);
    const r = await s.matching.reconcileForUser(u.userId, 100);
    expect(r.inspected).toBe(0);
    expect(await s.matching.matchNewJobs([u.job])).toEqual({
      matched: 0,
      notified: 0,
    });
    expect(s.alerts).toEqual([]);
    expect(f.calls).toEqual([]);
  }, 60_000);

  it('T9: a score write from an older profile revision is rejected and the newer scores stay', async () => {
    const u = await oneJob();
    // A read the profile at revision 1. Then the profile is edited.
    await profileSave(db, u.versionId);
    expect(await revisionOf(db, u.versionId)).toBe(2);
    const b = await writeScores(db2, { ...key(u, u.job, 2), ...scores(70) });
    expect(b.written).toBe(true);
    const a = await writeScores(db, { ...key(u, u.job, 1), ...scores(95) });
    expect(a).toMatchObject({
      written: false,
      reason: 'STALE_PROFILE',
      current: 2,
    });
    expect(await matchRow(db, u.userId, u.job)).toMatchObject({
      overallScore: 70,
      scoredOnRevision: 2,
    });
  });

  it('T9 variant: revision-1 scores can never become a revision-2 decision', async () => {
    const u = await oneJob();
    const s = services(db, null);
    const a = await writeScores(db, { ...key(u, u.job, 1), ...scores(95) });
    await profileSave(db, u.versionId);
    const d = await s.opportunity.decideMatch((a as { id: string }).id, {
      mode: 'evaluate',
      profileRevision: 2,
    });
    expect(d).toMatchObject({ written: false, reason: 'SCORES_STALE' });
    expect((await matchRow(db, u.userId, u.job))?.decidedAt).toBeNull();
  });

  describe('T10: a profile save against a decision transaction', () => {
    it('a) the save commits first: the old evaluation cannot create a binding decision', async () => {
      const u = await oneJob();
      const s = services(db, null);
      const sc = await writeScores(db, { ...key(u, u.job, 1), ...scores(92) });
      await profileSave(db2, u.versionId);
      const d = await s.opportunity.decideMatch((sc as { id: string }).id, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      expect(d).toMatchObject({ written: false, reason: 'STALE_PROFILE' });
      expect(await bindingIdsUnderRevisionRule(db)).toEqual([]);
    });

    it('b) the decision commits first while the save waits on the lock; the save then makes it non-binding', async () => {
      const u = await oneJob();
      const s = services(db, null);
      const sc = await writeScores(db, { ...key(u, u.job, 1), ...scores(92) });
      const locked = deferred();
      const release = deferred();
      s.opportunity.beforeDecisionWrite = async () => {
        locked.resolve();
        await release.promise;
      };
      const decision = s.opportunity.decideMatch((sc as { id: string }).id, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      await locked.promise; // the decision holds resume_versions FOR SHARE and the row FOR UPDATE
      const save = profileSave(db2, u.versionId);
      await waitForLockWait(db, 'UPDATE "public"."resume_versions"');
      release.resolve();
      expect((await decision).written).toBe(true);
      await save;
      expect(await revisionOf(db, u.versionId)).toBe(2);
      expect(await matchRow(db, u.userId, u.job)).toMatchObject({
        decidedOnRevision: 1,
      });
      expect(await bindingIdsUnderRevisionRule(db)).toEqual([]); // 1 ≠ 2: the next tick re-judges it
    }, 20_000);

    it('c) the save holds its row lock uncommitted: the decision gate waits, then sees the new revision', async () => {
      const u = await oneJob();
      const s = services(db, null);
      const sc = await writeScores(db, { ...key(u, u.job, 1), ...scores(92) });
      const updated = deferred();
      const commit = deferred();
      const save = db2.$transaction(
        async (tx) => {
          await tx.resumeVersion.update({
            where: { id: u.versionId },
            data: {
              profileUpdatedAt: new Date(),
              profileRevision: { increment: 1 },
            },
          });
          updated.resolve();
          await commit.promise;
        },
        { timeout: 20_000 },
      );
      await updated.promise;
      const decision = s.opportunity.decideMatch((sc as { id: string }).id, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      await waitForLockWait(db, 'FOR SHARE');
      commit.resolve();
      await save;
      expect(await decision).toMatchObject({
        written: false,
        reason: 'STALE_PROFILE',
        current: 2,
      });
      expect((await matchRow(db, u.userId, u.job))?.decidedAt).toBeNull();
    }, 20_000);
  });

  it('T12: a row whose revisions are NULL is written by the score write, not silently skipped', async () => {
    const u = await oneJob();
    // A decided-looking row with no recorded revision (never binding).
    await db.$executeRaw`
      INSERT INTO job_matches (id, "userId", "jobId", "resumeVersionId", "overallScore", "technicalScore",
                               "experienceScore", verdict, "verdictCode", "decidedAt", "decisionVersion")
      VALUES ('fictional-null-rev', ${u.userId}, ${u.job}, ${u.versionId}, 10, 10, 10,
              'CONSIDER', 'TARGET_ROLE_ELIGIBLE', now(), 2)`;
    expect(await bindingIdsUnderRevisionRule(db)).toEqual([]);
    const w = await writeScores(db, { ...key(u, u.job, 1), ...scores(88) });
    expect(w).toEqual({ written: true, id: 'fictional-null-rev' });
    expect(await matchRow(db, u.userId, u.job)).toMatchObject({
      overallScore: 88,
      scoredOnRevision: 1,
    });
  });

  it('NULL verdictCode (pinned): binding only while the body is under the threshold, under both rules and the write guard', async () => {
    // The rule's evidence clause is NOT ("verdictCode" = 'INSUFFICIENT_EVIDENCE' AND long). With a
    // NULL code and a long body that is NOT (NULL AND true) = NULL, and NULL is "not binding"; with
    // a short body it is NOT (NULL AND false) = true. Main has behaved this way since 2026-09-09.
    // Whether legacy NULL-code rows SHOULD stay binding is a separate decision; this pins today's.
    const u = await seedUser(db);
    const co = await seedCompany(db);
    const long = await seedJob(db, co, 'long');
    const short = await seedJob(db, co, 'short', {
      description: 'Fictional stub.',
    });
    expect(DESCRIPTION.length).toBeGreaterThanOrEqual(MIN_DESCRIPTION_CHARS);
    expect('Fictional stub.'.length).toBeLessThan(MIN_DESCRIPTION_CHARS);
    for (const [id, job] of [
      ['fictional-null-long', long],
      ['fictional-null-short', short],
    ])
      await db.$executeRaw`
        INSERT INTO job_matches (id, "userId", "jobId", "resumeVersionId", "overallScore", "technicalScore",
                                 "experienceScore", verdict, "verdictCode", "decidedAt", "decisionVersion",
                                 "decidedOnRevision", "scoredOnRevision")
        VALUES (${id}, ${u.userId}, ${job}, ${u.versionId}, 80, 80, 80,
                'CONSIDER', NULL, now(), ${PIPELINE_DECISION_VERSION}, 1, 1)`;
    expect(await bindingIdsUnderRevisionRule(db)).toEqual([
      'fictional-null-short',
    ]);
    // The time rule the migration replaces gives the same answer, so the deploy check's binding set
    // is unchanged by these rows.
    expect(await bindingIdsUnderTimeRule(db)).toEqual(['fictional-null-short']);
    // The write-time guard agrees with selection: the long one is open, the short one is held.
    expect(
      await writeScores(db, { ...key(u, long, 1), ...scores(70) }),
    ).toEqual({ written: true, id: 'fictional-null-long' });
    expect(
      await writeScores(db, { ...key(u, short, 1), ...scores(70) }),
    ).toMatchObject({ written: false, reason: 'ALREADY_DECIDED' });
  });

  describe('T13: rescore under revisions (option (i))', () => {
    it('after a profile save, rescore leaves every match open for a fresh score and changes nothing', async () => {
      const u = await oneJob();
      const s = services(db, null);
      const sc = await writeScores(db, { ...key(u, u.job, 1), ...scores(92) });
      await s.opportunity.decideMatch((sc as { id: string }).id, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      await profileSave(db, u.versionId);
      const before = await matchRow(db, u.userId, u.job);
      expect(await s.matching.rescoreExisting(u.userId)).toEqual({
        rescored: 0,
        notified: 0,
        pending: 1,
      });
      expect(await matchRow(db, u.userId, u.job)).toEqual(before);
      expect(await bindingIdsUnderRevisionRule(db)).toEqual([]); // still open, not made binding
    });

    it('a rescore and an evaluation decision on the same row serialize: no lost update', async () => {
      const u = await oneJob();
      const rescorer = services(db, null);
      const evaluator = services(db2, null);
      await writeScores(db, { ...key(u, u.job, 1), ...scores(92) }); // scored, not decided
      const locked = deferred();
      const release = deferred();
      rescorer.opportunity.beforeDecisionWrite = async () => {
        locked.resolve();
        await release.promise;
      };
      const rescore = rescorer.matching.rescoreExisting(u.userId);
      await locked.promise;
      const id = (await matchRow(db, u.userId, u.job))!.id;
      const evaluation = evaluator.opportunity.decideMatch(id, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      // The decision's row lock (SELECT ... FOR UPDATE OF m). Matched on its start: pg_stat_activity
      // truncates query text at 1024 bytes, which cuts off the FOR UPDATE at the end of this one.
      await waitForLockWait(db, 'SELECT m."scoredOnRevision"');
      release.resolve();
      expect(await rescore).toMatchObject({ rescored: 1 });
      expect(await evaluation).toMatchObject({
        written: false,
        reason: 'ALREADY_DECIDED',
      });
    }, 20_000);
  });

  describe('T17: a write that arrives while a decision holds the row lock waits, then re-checks against the committed decision', () => {
    /** A decision transaction paused after its row lock (SELECT ... FOR UPDATE OF m), before it writes. */
    async function decisionHoldingRowLock(u: {
      userId: string;
      versionId: string;
      job: string;
    }) {
      const s = services(db, null);
      const sc = await writeScores(db, { ...key(u, u.job, 1), ...scores(92) });
      const locked = deferred();
      const release = deferred();
      s.opportunity.beforeDecisionWrite = async () => {
        locked.resolve();
        await release.promise;
      };
      const decision = s.opportunity.decideMatch((sc as { id: string }).id, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      await locked.promise;
      return { decision, release: release.resolve };
    }

    it('a) a score write waits on the row lock, then stores nothing (ALREADY_DECIDED)', async () => {
      const u = await oneJob();
      const d = await decisionHoldingRowLock(u);
      const write = writeScores(db2, { ...key(u, u.job, 1), ...scores(40) });
      // The upsert's ON CONFLICT row lock: it really waits on the decision, not on an earlier step.
      await waitForLockWait(db, 'INSERT INTO job_matches');
      d.release();
      expect((await d.decision).written).toBe(true);
      expect(await write).toMatchObject({
        written: false,
        reason: 'ALREADY_DECIDED',
        current: 1,
      });
      const row = await matchRow(db, u.userId, u.job);
      expect(row).toMatchObject({
        overallScore: 92, // the decided scores, not the waiting write's 40
        decidedOnRevision: 1,
        scoredOnRevision: 1,
      });
      expect(row?.decidedAt).not.toBeNull();
    }, 20_000);

    it('b) a gate write waits on the row lock, then changes nothing (ALREADY_DECIDED)', async () => {
      const u = await oneJob();
      const d = await decisionHoldingRowLock(u);
      const write = writeGateDecision(db2, {
        ...key(u, u.job, 1),
        verdict: 'SKIP',
        code: 'NOT_DEVELOPMENT',
        reason: 'fictional',
        decidedAt: new Date(),
      });
      // Since Option 2 (5.1b) the gate write locks the row with its step-1 SELECT … FOR UPDATE
      // (it used to be the upsert's ON CONFLICT row lock): it really waits on the decision.
      await waitForLockWait(db, 'SELECT m.id, m.verdict');
      d.release();
      expect((await d.decision).written).toBe(true);
      const decided = await matchRow(db, u.userId, u.job);
      expect(await write).toMatchObject({
        written: false,
        reason: 'ALREADY_DECIDED',
        current: 1,
      });
      expect(await matchRow(db, u.userId, u.job)).toEqual(decided);
      expect(decided?.verdictCode).not.toBe('NOT_DEVELOPMENT');
    }, 20_000);
  });

  it('T14: two concurrent profile saves raise the revision by exactly 2', async () => {
    const u = await oneJob();
    const updated = deferred();
    const commit = deferred();
    const first = db.$transaction(
      async (tx) => {
        await tx.resumeVersion.update({
          where: { id: u.versionId },
          data: {
            profileUpdatedAt: new Date(),
            profileRevision: { increment: 1 },
          },
        });
        updated.resolve();
        await commit.promise;
      },
      { timeout: 20_000 },
    );
    await updated.promise;
    const second = profileSave(db2, u.versionId);
    await waitForLockWait(db, 'UPDATE "public"."resume_versions"');
    commit.resolve();
    await Promise.all([first, second]);
    expect(await revisionOf(db, u.versionId)).toBe(3);
  }, 20_000);

  describe('T15: two resume versions of one user', () => {
    const queue = { add: () => Promise.resolve({}) };
    const resumes = () =>
      new ResumesService(
        new ResumesRepository(db as never),
        {} as never,
        db as never,
        {} as never,
        queue as never,
      );
    const v1Profile = { skills: ['node.js'], years: 2 };
    const v2Profile = { skills: ['cobol'], years: 2 };

    async function twoVersions() {
      const u = await seedUser(db, { profile: v1Profile });
      const v2 = await addVersion(db, u.resumeId, 2, v2Profile, false);
      const co = await seedCompany(db);
      const job = await seedJob(db, co, 'a');
      jobIds.push(job);
      await resumes().activate(u.userId, v2); // clears v1's activatedAt in the same transaction
      return { ...u, v2, job };
    }

    function expectedFit(p: { skills: string[]; years: number }) {
      return eligibility(
        {
          primaryFunction: 'SOFTWARE_ENGINEERING',
          roleFamily: 'BACKEND',
          specialization: ['BACKEND'],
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
        } as never,
        { ...DEFAULT_ROLE_PROFILE, yearsExperience: p.years, skills: p.skills },
      ).specializationFit;
    }

    it('activate() leaves exactly one active version', async () => {
      const t = await twoVersions();
      const versions = await db.resumeVersion.findMany({
        where: { resumeId: t.resumeId },
        select: { id: true, activatedAt: true },
      });
      expect(versions.filter((v) => v.activatedAt).map((v) => v.id)).toEqual([
        t.v2,
      ]);
    });

    it("a) a v1 match is decided with v1's profile, not the active v2's", async () => {
      const t = await twoVersions();
      expect(expectedFit(v1Profile)).not.toBe(expectedFit(v2Profile)); // the test can tell them apart
      const s = services(db, null);
      const sc = await writeScores(db, { ...key(t, t.job, 1), ...scores(92) });
      expect(
        (
          await s.opportunity.decideMatch((sc as { id: string }).id, {
            mode: 'evaluate',
            profileRevision: 1,
          })
        ).written,
      ).toBe(true);
      expect((await matchRow(db, t.userId, t.job))?.specializationFit).toBe(
        expectedFit(v1Profile),
      );
    });

    it('a, defensive) the same with both versions marked active (not reachable through activate())', async () => {
      const t = await twoVersions();
      await db.$executeRaw`UPDATE resume_versions SET "activatedAt" = now() WHERE id = ${t.versionId}`;
      const s = services(db, null);
      const sc = await writeScores(db, { ...key(t, t.job, 1), ...scores(92) });
      await s.opportunity.decideMatch((sc as { id: string }).id, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      expect((await matchRow(db, t.userId, t.job))?.specializationFit).toBe(
        expectedFit(v1Profile),
      );
    });

    it("b) a save on v2 raises only v2's revision; v1's decisions stay binding", async () => {
      const t = await twoVersions();
      const s = services(db, null);
      const sc = await writeScores(db, { ...key(t, t.job, 1), ...scores(92) });
      await s.opportunity.decideMatch((sc as { id: string }).id, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      await profileSave(db, t.v2);
      expect(await revisionOf(db, t.versionId)).toBe(1);
      expect(await revisionOf(db, t.v2)).toBe(2);
      expect(await bindingIdsUnderRevisionRule(db)).toEqual([
        (sc as { id: string }).id,
      ]);
    });

    it("c) a reconcile paused on v1 while v2 is activated: its writes are checked against v1's revision and land on v1's row", async () => {
      // v1 is active when the run starts (twoVersions() would activate v2 first, so not used here).
      const u = await seedUser(db, { profile: v1Profile });
      const v2 = await addVersion(db, u.resumeId, 2, v2Profile, false);
      const co = await seedCompany(db);
      const job = await seedJob(db, co, 'a');
      jobIds.push(job);
      const f = fakeLlm(() => jobIds);
      const s = services(db, f.llm);

      // The run reads v1's profile and revision, then is held inside its LLM call.
      const held = f.hold();
      const run = s.matching.reconcileForUser(u.userId, 100);
      await held.started;
      await resumes().activate(u.userId, v2); // v2 active now; v1's activatedAt cleared
      expect(
        (
          await db.resumeVersion.findUniqueOrThrow({
            where: { id: u.versionId },
          })
        ).activatedAt,
      ).toBeNull();
      held.release();
      const report = await run;

      expect(report.created).toBe(1);
      expect(report.discarded).toEqual({});
      expect(f.calls).toEqual([[job]]);
      const rows = await db.jobMatch.findMany({
        where: { userId: u.userId },
        select: {
          id: true,
          resumeVersionId: true,
          scoredOnRevision: true,
          decidedOnRevision: true,
          specializationFit: true,
        },
      });
      expect(rows).toEqual([
        {
          id: rows[0]?.id,
          resumeVersionId: u.versionId, // v1's row; nothing was written for v2
          scoredOnRevision: 1,
          decidedOnRevision: 1,
          specializationFit: expectedFit(v1Profile), // decided with v1's profile
        },
      ]);
      expect(await revisionOf(db, u.versionId)).toBe(1);
      expect(await revisionOf(db, v2)).toBe(1);
      // Current behaviour, recorded rather than endorsed: the run still alerts its v1 match although
      // v2 is now active. Not alerting for a version that is no longer active is Option 2's F-c (a
      // claim-time check in the alert path), which is not part of this change.
      expect(s.alerts).toEqual([rows[0]?.id]);
    }, 30_000);
  });
});
