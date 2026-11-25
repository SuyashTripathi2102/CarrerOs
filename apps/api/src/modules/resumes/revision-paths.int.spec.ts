import { PrismaClient } from '@prisma/client';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  DB_URL,
  openDb,
  profileJson,
  quietLogs,
  reset,
  revisionOf,
  seedUser,
} from '../../../test/guard-fixtures';
import { ResumesService } from './resumes.service';
import { ResumesRepository } from './resumes.repository';
import { ResumeIntelligenceService } from './resume-intelligence.service';
import { ResumesProcessor } from './resumes.processor';

/**
 * Every real application write to resume_versions (design R11b), driven through its real service
 * method on a real Postgres with the migration and its fail-closed check applied (T16a–d, and T16h
 * for revision changes that are not a profile save's +1), and the
 * shape of every write recorded at the DATABASE level and compared with the inventory (T16f, DB
 * half). Fake parser, fake LLM, fake embedder, fake storage and queue: no AI, no files, no network.
 * Needs BRIEF_INT_DATABASE_URL (a throwaway database marked careeros.throwaway = 'brief').
 */
const describeDb = DB_URL ? describe : describe.skip;

/** R11b: what each UPDATE path may change. An observed change set must fit inside one of these. */
const UPDATE_SHAPES: Record<string, string[]> = {
  'path 2 upload (ATS)': ['atsScore', 'atsVerdict'],
  'path 3 parseVersion': ['parsedJson'],
  'path 4 saveProfile': [
    'confirmedProfile',
    'manuallyAddedSkills',
    'profileRevision',
    'profileUpdatedAt',
    'skillProvenance',
  ],
  'path 5 activate (others)': ['activatedAt'],
  'path 6 activate': ['activatedAt', 'reconcileReport', 'reconciledAt'],
  'paths 7–9 reconcile bookkeeping': ['reconcileReport', 'reconciledAt'],
};
/** R11b path 1: the columns addVersion sets; any other non-null column must come from a DB default. */
const INSERT_COLUMNS = [
  'fileKey',
  'id',
  'parsedJson',
  'resumeId',
  'versionNumber',
];

const RESUME_TEXT =
  'Fictional Person. Backend developer with two years of experience building Node.js and ' +
  'TypeScript services, REST APIs and PostgreSQL schemas for a small fictional product team. ' +
  'Skills: node.js, typescript, postgresql, react, docker. Education: fictional university.';

const PARSED = {
  fullName: 'Fictional Person',
  headline: 'Backend developer',
  totalYearsExperience: 2,
  summaryForMatching: 'Fictional backend developer.',
  skills: [{ name: 'node.js', category: 'backend', yearsOfUse: 2 }],
  experience: [],
  education: [],
  projects: [],
  certifications: [],
};

describeDb(
  'resume_versions writes under the fail-closed check (real Postgres)',
  () => {
    let db: PrismaClient;
    const queue = { add: () => Promise.resolve({}) };
    const storage = {
      upload: () => Promise.resolve(),
      download: () => Promise.resolve(Buffer.from('')),
    };

    const resumes = () =>
      new ResumesService(
        new ResumesRepository(db as never),
        storage as never,
        db as never,
        {} as never,
        queue as never,
      );
    const intelligence = () =>
      new ResumeIntelligenceService(
        db as never,
        storage as never,
        { generateJson: () => Promise.resolve(PARSED) } as never,
        {
          embeddingModelId: 'fictional',
          embed: (texts: string[]) =>
            Promise.resolve(texts.map(() => Array<number>(1536).fill(0.1))),
        },
      );
    const processor = (reconcile: () => Promise<unknown>) =>
      new ResumesProcessor(
        intelligence(),
        db as never,
        { reconcileForUser: reconcile } as never,
      );

    async function installAudit() {
      const sql = readFileSync(
        join(__dirname, '..', '..', '..', 'test', 'rv-write-audit.sql'),
        'utf8',
      );
      for (const stmt of sql.split(/^-- next$/m)) {
        const body = stmt.replace(/^--.*$/gm, '').trim();
        if (body) await db.$executeRawUnsafe(body);
      }
    }

    beforeAll(async () => {
      quietLogs();
      db = await openDb();
      await installAudit();
    });
    afterAll(async () => db?.$disconnect());

    it('T16a: the exact profile update main performs today (no revision increment) is refused', async () => {
      await reset(db);
      const u = await seedUser(db);
      await expect(
        db.resumeVersion.update({
          where: { id: u.versionId },
          data: {
            confirmedProfile: profileJson({
              skills: ['node.js', 'go'],
              years: 3,
            }),
            skillProvenance: [],
            manuallyAddedSkills: ['go'],
            profileUpdatedAt: new Date(),
          },
        }),
      ).rejects.toThrow(/without raising profileRevision by exactly 1/);
      expect(await revisionOf(db, u.versionId)).toBe(1);
    });

    it('T16h: the revision moves only with a profile change and only by +1; decreases and jumps are refused, normal saves pass', async () => {
      await reset(db);
      const u = await seedUser(db);
      const svc = resumes();
      const save = (skills: string[]) =>
        svc.saveProfile(
          u.userId,
          u.versionId,
          profileJson({ skills, years: 2 }),
        );
      await save(['node.js', 'react']); // a normal save: 1 → 2
      expect(await revisionOf(db, u.versionId)).toBe(2);
      const MOVED = /profileRevision changed without a profile change/;
      const NOT_PLUS_ONE = /without raising profileRevision by exactly 1/;

      // Decrease, revision only (2 → 1): would make revision-1 decisions binding again.
      await expect(
        db.$executeRaw`UPDATE resume_versions SET "profileRevision" = 1 WHERE id = ${u.versionId}`,
      ).rejects.toThrow(MOVED);
      // Decrease, with a profile change (2 → 1).
      await expect(
        db.resumeVersion.update({
          where: { id: u.versionId },
          data: { profileUpdatedAt: new Date(), profileRevision: 1 },
        }),
      ).rejects.toThrow(NOT_PLUS_ONE);
      // Jump, revision only (2 → 5).
      await expect(
        db.$executeRaw`UPDATE resume_versions SET "profileRevision" = 5 WHERE id = ${u.versionId}`,
      ).rejects.toThrow(MOVED);
      // Jump, with a profile change (2 → 4).
      await expect(
        db.resumeVersion.update({
          where: { id: u.versionId },
          data: {
            profileUpdatedAt: new Date(),
            profileRevision: { increment: 2 },
          },
        }),
      ).rejects.toThrow(NOT_PLUS_ONE);
      // A bare +1 with no profile change (2 → 3).
      await expect(
        db.resumeVersion.update({
          where: { id: u.versionId },
          data: { profileRevision: { increment: 1 } },
        }),
      ).rejects.toThrow(MOVED);
      // Every refusal changed nothing.
      expect(await revisionOf(db, u.versionId)).toBe(2);

      // Normal saves still pass, one at a time and concurrently, each by exactly +1.
      await save(['node.js', 'docker']);
      expect(await revisionOf(db, u.versionId)).toBe(3);
      await Promise.all([save(['node.js']), save(['node.js', 'go'])]);
      expect(await revisionOf(db, u.versionId)).toBe(5);
      // A write that changes neither the profile nor the revision still passes.
      await db.resumeVersion.update({
        where: { id: u.versionId },
        data: { reconciledAt: new Date() },
      });
      expect(await revisionOf(db, u.versionId)).toBe(5);
    });

    it('T16b–d, T16f: every real write path, through its real method; each one writes only its own shape', async () => {
      await reset(db);
      const u = await seedUser(db);
      const now = async () =>
        (await db.$queryRaw<{ t: Date }[]>`SELECT clock_timestamp() AS t`)[0].t;
      const start = await now();
      const defaults = (
        await db.$queryRaw<{ c: string }[]>`
        SELECT column_name AS c FROM information_schema.columns
        WHERE table_name = 'resume_versions' AND column_default IS NOT NULL`
      ).map((r) => r.c);
      const insertAllowed = new Set([...INSERT_COLUMNS, ...defaults]);
      const auditSince = (t: Date) =>
        db.$queryRaw<{ op: string; rid: string; cols: string[] }[]>`
        SELECT op, rid, cols FROM zz_rv_write_audit WHERE at >= ${t} ORDER BY at`;

      /**
       * Run one path and check, at the database level, that every write it made fits ITS OWN
       * inventory shape (and that it changed something, where it must). `perRow` gives a shape per
       * row id, for a path that writes two rows two different ways (activation), and requires both
       * rows to have been written.
       */
      async function step(
        name: string,
        allowed: {
          insert?: boolean;
          update?: string[];
          perRow?: Record<string, string[]>;
        },
        run: () => Promise<unknown>,
        mustChange = true,
      ) {
        const t = await now();
        await run();
        const rows = await auditSince(t);
        const changed = rows.filter(
          (r) => r.op === 'INSERT' || r.cols.length > 0,
        );
        if (allowed.perRow) {
          for (const rid of Object.keys(allowed.perRow))
            expect({
              name,
              rid,
              written: changed.some((r) => r.rid === rid),
            }).toEqual({ name, rid, written: true });
          for (const r of changed)
            expect({
              name,
              rid: r.rid,
              outside: r.cols.filter(
                (c) => !(allowed.perRow?.[r.rid] ?? []).includes(c),
              ),
            }).toEqual({ name, rid: r.rid, outside: [] });
          return;
        }
        for (const r of changed) {
          if (r.op === 'INSERT') {
            expect({
              name,
              insertAllowedHere: allowed.insert === true,
            }).toEqual({ name, insertAllowedHere: true });
            expect({
              name,
              extra: r.cols.filter((c) => !insertAllowed.has(c)),
            }).toEqual({ name, extra: [] });
          } else {
            expect({
              name,
              outside: r.cols.filter(
                (c) => !(allowed.update ?? []).includes(c),
              ),
            }).toEqual({
              name,
              outside: [],
            });
          }
        }
        if (mustChange)
          expect({ name, observed: changed.length > 0 }).toEqual({
            name,
            observed: true,
          });
      }

      const svc = resumes();
      // Paths 1 and 2: upload (addVersion INSERT, then the ATS UPDATE). Only text extraction is faked.
      jest
        .spyOn(
          svc as unknown as { extractText: () => Promise<unknown> },
          'extractText',
        )
        .mockResolvedValue({ raw: RESUME_TEXT, clean: RESUME_TEXT });
      let v2 = '';
      await step(
        'paths 1+2 upload',
        { insert: true, update: UPDATE_SHAPES['path 2 upload (ATS)'] },
        async () => {
          const up = await svc.upload(
            u.userId,
            {
              mimetype: 'application/pdf',
              buffer: Buffer.from('%PDF-fictional'),
            } as never,
            u.resumeId,
          );
          v2 = (up as { version: { id: string } }).version.id;
        },
      );
      expect(await revisionOf(db, v2)).toBe(1); // path 1: a new version starts at revision 1

      // Path 3: parse, then re-parse. The revision does not move.
      await step(
        'path 3 parse',
        { update: UPDATE_SHAPES['path 3 parseVersion'] },
        () => intelligence().parseVersion(v2),
      );
      await step(
        'path 3 re-parse',
        { update: UPDATE_SHAPES['path 3 parseVersion'] },
        () => intelligence().parseVersion(v2),
      );
      expect(await revisionOf(db, v2)).toBe(1);

      // Path 4 (T16b): the revision-aware save passes and raises the revision by exactly 1.
      await step(
        'path 4 saveProfile',
        { update: UPDATE_SHAPES['path 4 saveProfile'] },
        () =>
          svc.saveProfile(
            u.userId,
            v2,
            profileJson({ skills: ['node.js'], years: 2 }),
          ),
      );
      expect(await revisionOf(db, v2)).toBe(2);

      // T16d: two concurrent saves both pass, and the revision rises by 2.
      await step(
        'path 4 concurrent saves',
        { update: UPDATE_SHAPES['path 4 saveProfile'] },
        () =>
          Promise.all([
            svc.saveProfile(
              u.userId,
              v2,
              profileJson({ skills: ['node.js', 'react'], years: 2 }),
            ),
            svc.saveProfile(
              u.userId,
              v2,
              profileJson({ skills: ['node.js', 'docker'], years: 2 }),
            ),
          ]),
      );
      expect(await revisionOf(db, v2)).toBe(4);

      // T16c: every other path passes and leaves both revisions alone.
      const revs = async () => [
        await revisionOf(db, u.versionId),
        await revisionOf(db, v2),
      ];
      const atStart = await revs();
      // Paths 5 and 6: activate v2, which deactivates the seeded v1 in the same transaction. Each
      // row is held to its own shape: v1 only loses activatedAt (path 5); v2 gets path 6.
      await step(
        'paths 5+6 activate',
        {
          perRow: {
            [u.versionId]: UPDATE_SHAPES['path 5 activate (others)'],
            [v2]: UPDATE_SHAPES['path 6 activate'],
          },
        },
        () => svc.activate(u.userId, v2),
      );
      // Path 7: retryReconcile. Right after activation its values are already NULL, so it may change
      // nothing; it must still stay inside its shape.
      await step(
        'path 7 retryReconcile',
        { update: UPDATE_SHAPES['paths 7–9 reconcile bookkeeping'] },
        () => svc.retryReconcile(u.userId, v2),
        false,
      );
      // Paths 8 and 9: the reconcile processor's success and failure writes.
      await step(
        'path 8 reconcile success',
        { update: UPDATE_SHAPES['paths 7–9 reconcile bookkeeping'] },
        () =>
          processor(() => Promise.resolve({ inspected: 0 })).process({
            name: 'reconcile',
            data: { resumeVersionId: v2, userId: u.userId },
          } as never),
      );
      await step(
        'path 9 reconcile failure',
        { update: UPDATE_SHAPES['paths 7–9 reconcile bookkeeping'] },
        () =>
          processor(() => Promise.reject(new Error('fictional failure')))
            .process({
              name: 'reconcile',
              data: { resumeVersionId: v2, userId: u.userId },
            } as never)
            .catch(() => undefined),
      );
      // Path 7 again, now that there is something for it to clear: it must change, inside its shape.
      await step(
        'path 7 retryReconcile (after a report)',
        { update: UPDATE_SHAPES['paths 7–9 reconcile bookkeeping'] },
        () => svc.retryReconcile(u.userId, v2),
      );
      expect(await revs()).toEqual(atStart);

      // Backstop: everything the database saw during this test fits SOME inventory shape.
      const unknown = (await auditSince(start))
        .filter((r) => r.op === 'UPDATE' && r.cols.length > 0)
        .filter(
          (r) =>
            !Object.values(UPDATE_SHAPES).some((s) =>
              r.cols.every((c) => s.includes(c)),
            ),
        )
        .map((r) => r.cols.join(','));
      expect(unknown).toEqual([]);
    }, 60_000);
  },
);
