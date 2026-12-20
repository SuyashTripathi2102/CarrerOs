import { PrismaClient } from '@prisma/client';
import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  DB_URL,
  fakeLlm,
  openDb,
  quietLogs,
  reset,
  seedCompany,
  seedJob,
  seedUser,
  services,
} from '../../../test/guard-fixtures';
import {
  bindingIdsUnderRevisionRule,
  bindingIdsUnderTimeRule,
  compareBindingSets,
} from './binding-set';
import { PIPELINE_DECISION_VERSION } from './pipeline-version';

/**
 * Migration 20261125120000_profile_revision_guard on a real Postgres (design T11 a–e and T16e).
 * Changes the schema while it runs (down-migrates, then migrates again), so it runs in band and
 * always ends migrated. While down-migrated only raw SQL is used: the generated client expects the
 * new columns. Needs BRIEF_INT_DATABASE_URL (a throwaway database marked careeros.throwaway).
 */
const describeDb = DB_URL ? describe : describe.skip;
const API_DIR = join(__dirname, '..', '..', '..');
const DOWN = join(
  API_DIR,
  'prisma',
  'rollback',
  '20261125120000_profile_revision_guard.down.sql',
);
const env = { ...process.env, DATABASE_URL: DB_URL, CHECKPOINT_DISABLE: '1' };

function downMigrate(): void {
  execFileSync(
    'npx',
    [
      'prisma',
      'db',
      'execute',
      '--file',
      DOWN,
      '--schema',
      'prisma/schema.prisma',
    ],
    {
      cwd: API_DIR,
      env,
      stdio: 'pipe',
    },
  );
}
function migrate(): void {
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: API_DIR,
    env,
    stdio: 'pipe',
  });
}

const T_EDIT = new Date('2026-11-01T00:00:00Z');
const AFTER = new Date('2026-11-02T00:00:00Z');
const BEFORE = new Date('2026-10-31T00:00:00Z');

describeDb('profile revision migration and backfill (real Postgres)', () => {
  let db: PrismaClient;
  const job: Record<string, string> = {};
  let u1: { userId: string; versionId: string };
  let u2: { userId: string; versionId: string };
  let allJobIds: string[] = [];
  let before: string[];
  const tmp = mkdtempSync(join(tmpdir(), 'binding-set-'));

  async function match(
    id: string,
    who: { userId: string; versionId: string },
    jobKey: string,
    m: {
      decidedAt: Date | null;
      decisionVersion?: number;
      verdict?: string;
      code?: string;
      overall: number;
      reasoning?: string | null;
    },
  ) {
    await db.$executeRaw`
      INSERT INTO job_matches (id, "userId", "jobId", "resumeVersionId", "overallScore", "technicalScore",
                               "experienceScore", reasoning, verdict, "verdictCode", "decidedAt", "decisionVersion")
      VALUES (${id}, ${who.userId}, ${job[jobKey]}, ${who.versionId}, ${m.overall}, ${m.overall}, ${m.overall},
              ${m.reasoning ?? null}, ${m.verdict ?? null}, ${m.code ?? null}, ${m.decidedAt}, ${m.decisionVersion ?? null})`;
  }

  beforeAll(async () => {
    quietLogs();
    db = await openDb();
    await reset(db);
    u1 = await seedUser(db, { email: 'one@example.invalid' });
    u2 = await seedUser(db, { email: 'two@example.invalid' });
    const co = await seedCompany(db);
    for (const k of ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9'])
      job[k] = await seedJob(db, co, k);
    job.f10 = await seedJob(db, co, 'f10', { description: 'Fictional.' }); // still too thin to judge
    allJobIds = Object.values(job);

    // The schema as it was before the migration.
    downMigrate();
    await db.$executeRaw`UPDATE resume_versions SET "profileUpdatedAt" = ${T_EDIT} WHERE id = ${u1.versionId}`;
    // u2's version keeps profileUpdatedAt NULL: never edited.

    const D = PIPELINE_DECISION_VERSION; // "current" for these rows; D - 1 is an older pipeline
    await match('m-f1', u1, 'f1', {
      decidedAt: AFTER,
      decisionVersion: D,
      verdict: 'APPLY',
      code: 'TARGET_ROLE_ELIGIBLE',
      overall: 90,
      reasoning: 'x',
    }); // LLM-scored, decided after the edit
    await match('m-f2', u1, 'f2', {
      decidedAt: BEFORE,
      decisionVersion: D,
      verdict: 'APPLY',
      code: 'TARGET_ROLE_ELIGIBLE',
      overall: 90,
      reasoning: 'x',
    }); // decided before the edit
    await match('m-f3', u1, 'f3', {
      decidedAt: AFTER,
      decisionVersion: D,
      verdict: 'CONSIDER',
      code: 'TARGET_ROLE_ELIGIBLE',
      overall: 70,
      reasoning: 'x',
    }); // rescored: fresh decidedAt, scores from before
    await match('m-f4', u1, 'f4', {
      decidedAt: AFTER,
      decisionVersion: D,
      verdict: 'SKIP',
      code: 'NOT_DEVELOPMENT',
      overall: 0,
    }); // gate SKIP, zero scores
    await match('m-f5', u1, 'f5', {
      decidedAt: AFTER,
      decisionVersion: D,
      verdict: 'SKIP',
      code: 'NOT_DEVELOPMENT',
      overall: 80,
      reasoning: 'x',
    }); // gate SKIP over leftover scores
    await match('m-f6', u1, 'f6', {
      decidedAt: AFTER,
      decisionVersion: D,
      verdict: 'NEEDS_REVIEW',
      code: 'INSUFFICIENT_EVIDENCE',
      overall: 0,
    }); // body has since grown
    await match('m-f7', u1, 'f7', {
      decidedAt: null,
      overall: 60,
      reasoning: 'x',
    }); // never decided, has scores
    await match('m-f9', u1, 'f9', {
      decidedAt: AFTER,
      decisionVersion: D - 1,
      verdict: 'APPLY',
      code: 'TARGET_ROLE_ELIGIBLE',
      overall: 90,
      reasoning: 'x',
    }); // old pipeline version
    await match('m-f10', u1, 'f10', {
      decidedAt: AFTER,
      decisionVersion: D,
      verdict: 'NEEDS_REVIEW',
      code: 'INSUFFICIENT_EVIDENCE',
      overall: 0,
    }); // still thin
    await match('m-f8', u2, 'f8', {
      decidedAt: AFTER,
      decisionVersion: D,
      verdict: 'APPLY',
      code: 'TARGET_ROLE_ELIGIBLE',
      overall: 90,
      reasoning: 'x',
    }); // profileUpdatedAt NULL

    before = await bindingIdsUnderTimeRule(db);
    migrate();
  }, 120_000);

  afterAll(async () => {
    try {
      migrate(); // always leave the schema migrated, whatever failed above
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      await db?.$disconnect();
    }
  }, 60_000);

  it('the fixtures bind exactly as the old time rule says (sanity)', () => {
    expect(before).toEqual(['m-f1', 'm-f10', 'm-f3', 'm-f4', 'm-f5', 'm-f8']);
  });

  it('T11a: the binding set after the migration equals the set before, by row id', async () => {
    const c = compareBindingSets(before, await bindingIdsUnderRevisionRule(db));
    expect({ missing: c.missing, added: c.added, equal: c.equal }).toEqual({
      missing: [],
      added: [],
      equal: true,
    });
  });

  it('T11b: no existing score is marked current', async () => {
    const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM job_matches WHERE "scoredOnRevision" IS NOT NULL`;
    expect(Number(n)).toBe(0);
  });

  it('T11c: a rescore right after the migration changes no row; every pre-migration row is left open', async () => {
    const snapshot = () =>
      db.$queryRaw<unknown[]>`SELECT * FROM job_matches ORDER BY id`;
    const rowsBefore = await snapshot();
    const s = services(db, null);
    const r = await s.matching.rescoreExisting(u1.userId);
    expect(r).toEqual({ rescored: 0, notified: 0, pending: 9 }); // f1–f7, f9, f10: SCORES_STALE
    expect(await snapshot()).toEqual(rowsBefore);
    expect(s.alerts).toEqual([]);
  });

  it('T11e: the deploy check passes on the real backfill and fails (exit 1) on a wrong one', async () => {
    const beforeFile = join(tmp, 'before.json');
    const afterFile = join(tmp, 'after.json');
    writeFileSync(beforeFile, JSON.stringify(before));
    const run = () =>
      spawnSync(
        'npx',
        [
          'ts-node',
          '--transpile-only',
          'src/scripts/binding-set-check.ts',
          'after',
          beforeFile,
          afterFile,
        ],
        { cwd: API_DIR, env, encoding: 'utf8' },
      );
    const ok = run();
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('binding sets are identical');
    expect(JSON.parse(readFileSync(afterFile, 'utf8'))).toEqual(before);

    // A deliberately wrong backfill: one decision left without its revision.
    await db.$executeRaw`UPDATE job_matches SET "decidedOnRevision" = NULL WHERE id = 'm-f1'`;
    try {
      const bad = run();
      expect(bad.status).toBe(1);
      expect(bad.stdout).toContain('missing after the migration: 1');
      expect(bad.stderr).toContain('BINDING SETS DIFFER');
      expect(bad.stderr).toContain('m-f1');
    } finally {
      await db.$executeRaw`UPDATE job_matches SET "decidedOnRevision" = 1 WHERE id = 'm-f1'`;
    }
  }, 120_000);

  it('T11d: the first tick after the migration sends the AI exactly the jobs it would have before', async () => {
    // Before the migration, u1's candidates were the jobs with no binding row under the time rule:
    // f2 (decided before the edit), f6 (evidence re-opened), f7 (undecided), f8 (no u1 row), f9 (old
    // pipeline version). The migration must not add a single job to that set.
    const f = fakeLlm(() => allJobIds);
    const s = services(db, f.llm);
    await s.matching.reconcileForUser(u1.userId, 100);
    // Counted, not collected into a Set: a job sent twice (paid for twice) must fail this too.
    const sent = f.calls.flat();
    const perJob: Record<string, number> = {};
    for (const id of sent) perJob[id] = (perJob[id] ?? 0) + 1;
    expect(perJob).toEqual({
      [job.f2]: 1,
      [job.f6]: 1,
      [job.f7]: 1,
      [job.f8]: 1,
      [job.f9]: 1,
    });
    expect(sent).toHaveLength(5);
  }, 60_000);

  it('T16e: down-migrate, migrate again: the binding set is re-derived and equals the time rule, by row id', async () => {
    downMigrate();
    const timeRule = await bindingIdsUnderTimeRule(db);
    migrate();
    const c = compareBindingSets(
      timeRule,
      await bindingIdsUnderRevisionRule(db),
    );
    expect({ missing: c.missing, added: c.added }).toEqual({
      missing: [],
      added: [],
    });
    expect(c.beforeCount).toBeGreaterThan(0);
  }, 120_000);
});
