import { PrismaClient } from '@prisma/client';
import {
  addVersion,
  DB_URL,
  openDb,
  quietLogs,
  reset,
  seedCompany,
  seedJob,
  seedUser,
} from '../../../test/guard-fixtures';
import { AiSpendBlockedError } from '../ai/spend-policy';
import { MatchingService } from '../matching/matching.service';
import { OpportunityService } from '../opportunity/opportunity.service';
import { ResumesProcessor } from './resumes.processor';
import { ResumesRepository } from './resumes.repository';
import { ResumesService } from './resumes.service';

/**
 * Resume activation while AI budget is unavailable, on a real Postgres. The re-score it queues is
 * refused before it starts, so nothing is scored, nothing is written and nothing failed: the
 * version's report says it is waiting, with the reason, and "Try again" stays waiting, with no AI
 * call, until budget is available. A refusal partway through a run is still counted as failures.
 * The AI is a fake that records its calls; alerts are recorded, not sent; every name is fictional.
 * Needs BRIEF_INT_DATABASE_URL (a throwaway database marked careeros.throwaway = 'brief').
 */
const describeDb = DB_URL ? describe : describe.skip;

const PAUSED =
  'AI calls paused: the credit period ended (2026-01-01) and the post-credit budget is 0';
const SPENT =
  'daily AI budget reached ($8.00/$8.00, fictional; resets at 00:00 UTC)';

/** Resume and matching services over `db`, with a budget switch and a fake AI that counts its calls. */
function harness(db: PrismaClient) {
  const never = (what: string) => () => {
    throw new Error(`${what} must not be called in this harness`);
  };
  const state = {
    blocked: null as string | null,
    calls: 0,
    answer: (prompt: string): Promise<unknown> =>
      Promise.resolve({ scores: [], prompt }),
  };
  const llm = {
    generateJson: (prompt: string) => {
      state.calls += 1;
      return state.answer(prompt);
    },
  };
  const sourceTrust = { trustFor: () => Promise.resolve(null) };
  const opportunity = new OpportunityService(db as never, sourceTrust as never);
  const notifications = {
    maybeNotifyMatch: () => Promise.resolve(false),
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
    { blockReason: () => Promise.resolve(state.blocked) } as never,
  );
  const queued: { name: string; data: unknown }[] = [];
  const queue = {
    add: (name: string, data: unknown) => {
      queued.push({ name, data });
      return Promise.resolve({});
    },
  };
  const resumes = new ResumesService(
    new ResumesRepository(db as never),
    {} as never,
    db as never,
    matching,
    queue as never,
  );
  const processor = new ResumesProcessor({} as never, db as never, matching);
  /** Run the oldest queued job, as the queue worker would. */
  const runQueued = () => {
    const job = queued.shift();
    if (!job) throw new Error('nothing queued');
    return processor.process({ name: job.name, data: job.data } as never);
  };
  return { state, resumes, runQueued, queued };
}

/** A scoring answer for every job named in the prompt. */
const scoreAll = (ids: string[]) => (prompt: string) =>
  Promise.resolve({
    scores: ids
      .filter((id) => prompt.includes(id))
      .map((jobId) => ({
        jobId,
        overallScore: 80,
        technicalScore: 80,
        experienceScore: 80,
        missingSkills: [],
        requirements: {
          readable: true,
          mandatoryStated: true,
          missingMandatory: [],
          missingOptional: [],
        },
        reasoning: 'fictional',
      })),
  });

describeDb('Activation while AI budget is unavailable (real Postgres)', () => {
  let db: PrismaClient;

  beforeAll(async () => {
    quietLogs();
    db = await openDb();
  });
  afterAll(async () => db?.$disconnect());
  beforeEach(async () => {
    await reset(db);
  });

  /** One user with an active v1, an unactivated v2, and two eligible jobs. */
  async function setup() {
    const u = await seedUser(db);
    const v2 = await addVersion(
      db,
      u.resumeId,
      2,
      { skills: ['node.js'], years: 2 },
      false,
    );
    const co = await seedCompany(db);
    const jobs = [await seedJob(db, co, 'a'), await seedJob(db, co, 'b')];
    return { u, v2, jobs };
  }
  const active = async (userId: string) =>
    (
      await db.resumeVersion.findMany({
        where: { resume: { userId }, activatedAt: { not: null } },
        select: { id: true },
      })
    ).map((v) => v.id);

  it('AW-1: activating records waiting, with the reason; no AI call, nothing written', async () => {
    const t = await setup();
    const h = harness(db);
    h.state.blocked = PAUSED;

    // activate() itself is unchanged: it activates and queues the re-score.
    await expect(h.resumes.activate(t.u.userId, t.v2)).resolves.toEqual({
      activated: true,
      reconciliationQueued: true,
    });
    expect(await active(t.u.userId)).toEqual([t.v2]);
    expect(h.queued).toHaveLength(1);

    await expect(h.runQueued()).resolves.toEqual({ waiting: PAUSED });
    const r = await h.resumes.reconcileReport(t.u.userId, t.v2);
    expect(r.reconciledAt).toBeInstanceOf(Date);
    expect(r).toEqual({
      status: 'waiting',
      reconciledAt: r.reconciledAt,
      error: null,
      waiting: PAUSED,
      report: null,
    });
    expect(h.state.calls).toBe(0);
    expect(await db.jobMatch.count()).toBe(0);
  }, 60_000);

  it('AW-2: Try again while there is still no budget stays waiting, with no AI call', async () => {
    const t = await setup();
    const h = harness(db);
    h.state.blocked = PAUSED;
    await h.resumes.activate(t.u.userId, t.v2);
    await h.runQueued();

    await h.resumes.retryReconcile(t.u.userId, t.v2);
    await expect(
      h.resumes.reconcileReport(t.u.userId, t.v2),
    ).resolves.toMatchObject({
      status: 'running',
      waiting: null,
    });
    await expect(h.runQueued()).resolves.toEqual({ waiting: PAUSED });
    await expect(
      h.resumes.reconcileReport(t.u.userId, t.v2),
    ).resolves.toMatchObject({
      status: 'waiting',
      waiting: PAUSED,
    });
    expect(h.state.calls).toBe(0);
    expect(await db.jobMatch.count()).toBe(0);
  }, 60_000);

  it('AW-3: Try again once budget is available re-scores, and the report is complete', async () => {
    const t = await setup();
    const h = harness(db);
    h.state.blocked = PAUSED;
    await h.resumes.activate(t.u.userId, t.v2);
    await h.runQueued();

    h.state.blocked = null;
    h.state.answer = scoreAll(t.jobs);
    await h.resumes.retryReconcile(t.u.userId, t.v2);
    await expect(h.runQueued()).resolves.toMatchObject({
      created: 2,
      failures: 0,
    });
    const r = await h.resumes.reconcileReport(t.u.userId, t.v2);
    expect(r).toMatchObject({ status: 'complete', error: null, waiting: null });
    expect(r.report).toMatchObject({ created: 2, failures: 0 });
    expect(h.state.calls).toBe(1);
    expect(await db.jobMatch.count({ where: { resumeVersionId: t.v2 } })).toBe(
      2,
    );
  }, 60_000);

  it('AW-4: a refusal partway through is counted as failures, as before, never waiting', async () => {
    const t = await setup();
    const h = harness(db);
    h.state.answer = () => Promise.reject(new AiSpendBlockedError(SPENT));
    await h.resumes.activate(t.u.userId, t.v2);

    await expect(h.runQueued()).resolves.toMatchObject({
      created: 0,
      failures: 2,
    });
    const r = await h.resumes.reconcileReport(t.u.userId, t.v2);
    expect(r).toMatchObject({ status: 'complete', error: null, waiting: null });
    expect(r.report).toMatchObject({ created: 0, failures: 2 });
    expect(h.state.calls).toBe(1);
  }, 60_000);

  it('AW-5: an activation recorded as failed before this change still reads failed until retried', async () => {
    const t = await setup();
    const h = harness(db);
    await db.resumeVersion.update({
      where: { id: t.v2 },
      data: {
        activatedAt: new Date(),
        reconciledAt: new Date(),
        reconcileReport: { error: PAUSED },
      },
    });
    await expect(
      h.resumes.reconcileReport(t.u.userId, t.v2),
    ).resolves.toMatchObject({
      status: 'failed',
      error: PAUSED,
      waiting: null,
      report: null,
    });
    const stored = await db.resumeVersion.findUniqueOrThrow({
      where: { id: t.v2 },
      select: { reconcileReport: true },
    });
    expect(stored.reconcileReport).toEqual({ error: PAUSED });
  }, 60_000);
});
