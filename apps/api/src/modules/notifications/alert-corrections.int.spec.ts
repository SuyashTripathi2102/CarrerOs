import { PrismaClient } from '@prisma/client';
import {
  DB_URL,
  deferred,
  matchRow,
  openDb,
  profileSave,
  quietLogs,
  reset,
  revisionOf,
  seedCompany,
  seedJob,
  seedUser,
  services,
  waitForLockWait,
} from '../../../test/guard-fixtures';
import {
  gateWriteTestHooks,
  writeGateDecision,
  writeScores,
} from '../matching/match-writes';
import type { DeliveryStatus } from './alert-delivery';
import {
  CORRECTION_KIND,
  CORRECTION_SUMMARY_KIND,
  SETTLE_DELAY_MS,
  correctionTestHooks,
  countOrdinaryNotificationsSince,
} from './alert-corrections';
import { NotificationsService } from './notifications.service';

/**
 * Option 2, slice S1 (design revision 6, approved 26 Nov 2026), on a real Postgres:
 * a verdict change away from APPLY records a correction and its coverage in the same
 * transaction, on both decision paths (K1–K4, K6, K13, K20), and the admin count leaves
 * corrections out (K21). Sending corrections is slice S2: here they are only recorded.
 * Fake LLM-free scores, no Telegram (a fake records sends). Every name is fictional.
 * Needs BRIEF_INT_DATABASE_URL (a throwaway database marked careeros.throwaway = 'brief').
 */
const describeDb = DB_URL ? describe : describe.skip;

/** In these fixtures, a stored score of 92 decides APPLY and 40 decides CONSIDER. */
const APPLY_SCORE = 92;
const CONSIDER_SCORE = 40;

describeDb(
  'Option 2 S1: corrections are recorded with the verdict change (real Postgres)',
  () => {
    let db: PrismaClient;
    let db2: PrismaClient;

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
    });
    afterEach(() => {
      delete correctionTestHooks.afterWrite;
      delete gateWriteTestHooks.afterEmptyRead;
    });

    async function store(
      t: { userId: string; versionId: string },
      jobId: string,
      revision: number,
      score: number,
    ): Promise<string> {
      const w = await writeScores(db, {
        userId: t.userId,
        jobId,
        resumeVersionId: t.versionId,
        profileRevision: revision,
        overallScore: score,
        technicalScore: score,
        experienceScore: 90,
        missingSkills: [],
        reasoning: 'fictional',
      });
      expect(w.written).toBe(true);
      return (w as { id: string }).id;
    }

    /** A user with one job whose match is decided APPLY on revision 1. */
    async function appliedMatch() {
      const u = await seedUser(db);
      const co = await seedCompany(db);
      const job = await seedJob(db, co, 'a');
      const matchId = await store(u, job, 1, APPLY_SCORE);
      const s = services(db, null);
      const d = await s.opportunity.decideMatch(matchId, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      expect(d.written).toBe(true);
      expect((await matchRow(db, u.userId, job))?.verdict).toBe('APPLY');
      return { ...u, co, job, matchId, s };
    }

    /** An alert row of the match, in the given delivery state (as the alert code writes it). */
    async function alertRow(
      t: { userId: string; matchId: string; job: string },
      status: DeliveryStatus,
      createdAt?: Date,
    ): Promise<string> {
      const delivery: Record<string, unknown> = {
        status,
        attempts: status === 'QUEUED' ? 0 : 1,
        version: 2,
        updatedAt: new Date().toISOString(),
        channel: 'telegram',
      };
      if (status === 'RETRY')
        delivery.nextAttemptAt = new Date(Date.now() - 60_000).toISOString(); // already due
      const row = await db.notification.create({
        data: {
          userId: t.userId,
          type: 'NEW_MATCHES',
          payload: {
            matchId: t.matchId,
            jobId: t.job,
            text: 'fictional alert',
            delivery,
          } as never,
          ...(createdAt ? { createdAt } : {}),
        },
        select: { id: true },
      });
      return row.id;
    }

    /** A profile save (the revision rises), fresh scores, then a decision on the new revision. */
    async function reDecide(
      t: Awaited<ReturnType<typeof appliedMatch>>,
      score: number,
      mode: 'evaluate' | 'redecide' = 'evaluate',
    ) {
      await profileSave(db, t.versionId);
      const rev = await revisionOf(db, t.versionId);
      await store(t, t.job, rev, score);
      return t.s.opportunity.decideMatch(t.matchId, {
        mode,
        profileRevision: rev,
      });
    }

    async function corrections() {
      const rows = await db.notification.findMany({
        where: { payload: { path: ['kind'], equals: CORRECTION_KIND } },
        orderBy: { createdAt: 'asc' },
        select: { id: true, payload: true },
      });
      return rows.map((r) => ({
        id: r.id,
        payload: r.payload as Record<string, unknown>,
      }));
    }

    async function coverage() {
      return (
        await db.alertCorrectionCoverage.findMany({
          select: { alertRowId: true, messageRowId: true },
        })
      ).sort((a, b) => a.alertRowId.localeCompare(b.alertRowId));
    }

    /** The real alert service with a fake Telegram that counts sends. */
    function alertService() {
      let sent = 0;
      const telegram = {
        isConfigured: () => true,
        heldReason: () => null,
        send: () => {
          sent++;
          return Promise.resolve();
        },
      };
      const config = {
        get: (key: string, fallback?: unknown) =>
          (
            ({
              TELEGRAM_BOT_TOKEN: '12345:AAH-int-test',
              NOTIFY_MIN_SCORE: 70,
            }) as Record<string, unknown>
          )[key] ?? fallback,
      };
      const service = new NotificationsService(
        db as never,
        telegram as never,
        config as never,
      );
      return { service, sent: () => sent };
    }

    it('K1: SENT alert, then CONSIDER: one correction and one coverage row, in the verdict transaction; a forced error leaves nothing', async () => {
      const t = await appliedMatch();
      const a = await alertRow(t, 'SENT');

      // A forced error after the correction insert rolls back the verdict, the correction and
      // the coverage together.
      correctionTestHooks.afterWrite = () =>
        Promise.reject(new Error('fictional failure'));
      const failed = await reDecide(t, CONSIDER_SCORE);
      expect(failed).toMatchObject({ written: false, reason: 'TX_FAILED' });
      expect((await matchRow(db, t.userId, t.job))?.verdict).toBe('APPLY');
      expect(await corrections()).toEqual([]);
      expect(await coverage()).toEqual([]);
      delete correctionTestHooks.afterWrite;

      // The scores are on the current revision now; the decision runs again and lands.
      const before = Date.now();
      const rev = await revisionOf(db, t.versionId);
      const d = await t.s.opportunity.decideMatch(t.matchId, {
        mode: 'evaluate',
        profileRevision: rev,
      });
      expect(d.written).toBe(true);
      expect((await matchRow(db, t.userId, t.job))?.verdict).toBe('CONSIDER');
      const [c, ...more] = await corrections();
      expect(more).toEqual([]);
      expect(c.payload).toMatchObject({
        kind: CORRECTION_KIND,
        correctsMatchId: t.matchId,
        jobId: t.job,
        coversAlertRowIds: [a],
        fromVerdict: 'APPLY',
        createdFor: { verdict: 'CONSIDER' },
        cause: 'evaluation',
        delivery: { status: 'QUEUED', attempts: 0, version: 1 },
      });
      expect(c.payload).not.toHaveProperty('matchId'); // invisible to the alert queries (K11)
      expect(c.payload).not.toHaveProperty('text'); // built at claim time (S2)
      const due = Date.parse(
        (c.payload.delivery as { nextAttemptAt: string }).nextAttemptAt,
      );
      expect(due).toBeGreaterThanOrEqual(before + SETTLE_DELAY_MS - 1_000);
      expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c.id }]);
    });

    it("K1 (rescore): the same change made by a rescore records cause 'rescore'", async () => {
      const t = await appliedMatch();
      await alertRow(t, 'SENT');
      const d = await reDecide(t, CONSIDER_SCORE, 'redecide');
      expect(d.written).toBe(true);
      const [c] = await corrections();
      expect(c.payload.cause).toBe('rescore');
    });

    it('K2: alerts only QUEUED or RETRY: no correction, and the retry pass never sends them', async () => {
      const t = await appliedMatch();
      await alertRow(t, 'QUEUED');
      await alertRow(t, 'RETRY');
      expect((await reDecide(t, CONSIDER_SCORE)).written).toBe(true);
      expect(await corrections()).toEqual([]);
      expect(await coverage()).toEqual([]);
      const alerts = alertService();
      await alerts.service.retryUndelivered(); // both rows are due, but the match is not APPLY
      expect(alerts.sent()).toBe(0);
    });

    it('K3: alerts only FAILED: no correction', async () => {
      const t = await appliedMatch();
      await alertRow(t, 'FAILED');
      expect((await reDecide(t, CONSIDER_SCORE)).written).toBe(true);
      expect(await corrections()).toEqual([]);
    });

    it('K4 (S1 part): an UNKNOWN alert is covered by a correction (its "if you saw" wording is S2)', async () => {
      const t = await appliedMatch();
      const a = await alertRow(t, 'UNKNOWN');
      expect((await reDecide(t, CONSIDER_SCORE)).written).toBe(true);
      const [c] = await corrections();
      expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c.id }]);
    });

    it('K6: APPLY→CONSIDER then CONSIDER→SKIP: exactly one correction; the coverage key refuses a second', async () => {
      const t = await appliedMatch();
      const a = await alertRow(t, 'SENT');
      expect((await reDecide(t, CONSIDER_SCORE)).written).toBe(true);
      await profileSave(db, t.versionId);
      const gate = await writeGateDecision(db, {
        userId: t.userId,
        jobId: t.job,
        resumeVersionId: t.versionId,
        profileRevision: await revisionOf(db, t.versionId),
        verdict: 'SKIP',
        code: 'NOT_DEVELOPMENT',
        reason: 'fictional',
        decidedAt: new Date(),
      });
      expect(gate.written).toBe(true);
      expect((await matchRow(db, t.userId, t.job))?.verdict).toBe('SKIP');
      expect(await corrections()).toHaveLength(1); // CONSIDER → SKIP is not a change away from APPLY
      // C2 in the database: a second live message cannot cover the same alert row.
      const other = await db.notification.create({
        data: {
          userId: t.userId,
          type: 'NEW_MATCHES',
          payload: { kind: CORRECTION_KIND },
        },
        select: { id: true },
      });
      await expect(
        db.alertCorrectionCoverage.create({
          data: { alertRowId: a, messageRowId: other.id },
        }),
      ).rejects.toThrow();
    });

    describe('K13: which alert rows a correction covers', () => {
      it('A SENT, then a re-notify B QUEUED, then CONSIDER: one correction covering A only; B is never sent', async () => {
        const t = await appliedMatch();
        const a = await alertRow(t, 'SENT', new Date(Date.now() - 120_000));
        const b = await alertRow(t, 'QUEUED');
        expect((await reDecide(t, CONSIDER_SCORE)).written).toBe(true);
        const [c, ...more] = await corrections();
        expect(more).toEqual([]);
        expect(await coverage()).toEqual([
          { alertRowId: a, messageRowId: c.id },
        ]);
        const alerts = alertService();
        await alerts.service.retryUndelivered();
        expect(alerts.sent()).toBe(0);
        const bRow = await db.notification.findUniqueOrThrow({
          where: { id: b },
        });
        expect(
          (bRow.payload as { delivery: { status: string } }).delivery.status,
        ).toBe('QUEUED');
      });

      it('A SENT and B UNKNOWN: one correction covering both', async () => {
        const t = await appliedMatch();
        const a = await alertRow(t, 'SENT', new Date(Date.now() - 120_000));
        const b = await alertRow(t, 'UNKNOWN');
        expect((await reDecide(t, CONSIDER_SCORE)).written).toBe(true);
        const [c, ...more] = await corrections();
        expect(more).toEqual([]);
        expect(await coverage()).toEqual(
          [
            { alertRowId: a, messageRowId: c.id },
            { alertRowId: b, messageRowId: c.id },
          ].sort((x, y) => x.alertRowId.localeCompare(y.alertRowId)),
        );
      });

      it('A already covered by a SENT correction, a re-notify C SENT, then CONSIDER: a new correction covering C only', async () => {
        const t = await appliedMatch();
        const a = await alertRow(t, 'SENT', new Date(Date.now() - 240_000));
        // An earlier cycle: A was corrected (SENT), then the match went back to APPLY.
        const earlier = await db.notification.create({
          data: {
            userId: t.userId,
            type: 'NEW_MATCHES',
            payload: {
              kind: CORRECTION_KIND,
              correctsMatchId: t.matchId,
              delivery: {
                status: 'SENT',
                attempts: 1,
                version: 3,
                updatedAt: new Date().toISOString(),
                channel: 'telegram',
              },
            },
          },
          select: { id: true },
        });
        await db.alertCorrectionCoverage.create({
          data: { alertRowId: a, messageRowId: earlier.id },
        });
        const c = await alertRow(t, 'SENT');
        expect((await reDecide(t, CONSIDER_SCORE)).written).toBe(true);
        const all = await corrections();
        expect(all).toHaveLength(2);
        const fresh = all.find((x) => x.id !== earlier.id)!;
        expect(fresh.payload.coversAlertRowIds).toEqual([c]);
        expect(await coverage()).toEqual(
          [
            { alertRowId: a, messageRowId: earlier.id },
            { alertRowId: c, messageRowId: fresh.id },
          ].sort((x, y) => x.alertRowId.localeCompare(y.alertRowId)),
        );
      });
    });

    it('an alert row whose delivery record cannot be read counts as UNKNOWN: it is covered; a QUEUED row beside it is not', async () => {
      // Reviewer decision (26 Nov): nothing shows an unreadable record failed, so the alert may
      // have arrived. QUEUED, RETRY and FAILED stay excluded (K2, K3).
      const t = await appliedMatch();
      const bad = await db.notification.create({
        data: {
          userId: t.userId,
          type: 'NEW_MATCHES',
          payload: {
            matchId: t.matchId,
            jobId: t.job,
            text: 'fictional alert',
            delivery: { status: 'NOT_A_STATUS', version: 1 }, // parseDelivery cannot read it
          },
        },
        select: { id: true },
      });
      await alertRow(t, 'QUEUED');
      expect((await reDecide(t, CONSIDER_SCORE)).written).toBe(true);
      const [c, ...more] = await corrections();
      expect(more).toEqual([]);
      expect(c.payload.coversAlertRowIds).toEqual([bad.id]);
      expect(await coverage()).toEqual([
        { alertRowId: bad.id, messageRowId: c.id },
      ]);
    });

    describe('K20: the gate path (5.1b)', () => {
      const gate = (
        t: { userId: string; versionId: string },
        jobId: string,
        revision: number,
        verdict: 'SKIP' | 'NEEDS_REVIEW' = 'SKIP',
        on: PrismaClient = db,
      ) =>
        writeGateDecision(on, {
          userId: t.userId,
          jobId,
          resumeVersionId: t.versionId,
          profileRevision: revision,
          verdict,
          code: verdict === 'SKIP' ? 'NOT_DEVELOPMENT' : 'TARGET_ROLE_UNCLEAR',
          reason: 'fictional',
          decidedAt: new Date(),
        });

      it.each(['SKIP', 'NEEDS_REVIEW'] as const)(
        "a non-binding APPLY row with a SENT alert, gated to %s: one correction, cause 'gate', in the gate write's transaction",
        async (verdict) => {
          const t = await appliedMatch();
          const a = await alertRow(t, 'SENT');
          await profileSave(db, t.versionId); // revision 2: the APPLY decision is no longer binding
          const g = await gate(t, t.job, 2, verdict);
          expect(g).toEqual({ written: true, id: t.matchId });
          expect((await matchRow(db, t.userId, t.job))?.verdict).toBe(verdict);
          const [c, ...more] = await corrections();
          expect(more).toEqual([]);
          expect(c.payload).toMatchObject({
            cause: 'gate',
            createdFor: { verdict },
            coversAlertRowIds: [a],
          });
          expect(await coverage()).toEqual([
            { alertRowId: a, messageRowId: c.id },
          ]);
        },
      );

      it('a binding APPLY row: ALREADY_DECIDED, the verdict stays APPLY, no correction and no coverage', async () => {
        const t = await appliedMatch();
        await alertRow(t, 'SENT');
        const g = await gate(t, t.job, 1); // revision 1: the APPLY decision is binding
        expect(g).toMatchObject({ written: false, reason: 'ALREADY_DECIDED' });
        expect((await matchRow(db, t.userId, t.job))?.verdict).toBe('APPLY');
        expect(await corrections()).toEqual([]);
        expect(await coverage()).toEqual([]);
      });

      it('an initial gate decision (no row before it): written, no correction', async () => {
        const u = await seedUser(db);
        const job = await seedJob(db, await seedCompany(db), 'new');
        const g = await gate(u, job, 1);
        expect(g.written).toBe(true);
        expect((await matchRow(db, u.userId, job))?.verdict).toBe('SKIP');
        expect(await corrections()).toEqual([]);
      });

      it('a non-binding APPLY row whose alerts are QUEUED, RETRY and FAILED: no correction', async () => {
        const t = await appliedMatch();
        await alertRow(t, 'QUEUED');
        await alertRow(t, 'RETRY');
        await alertRow(t, 'FAILED');
        await profileSave(db, t.versionId);
        expect((await gate(t, t.job, 2)).written).toBe(true);
        expect(await corrections()).toEqual([]);
      });

      it('a non-APPLY row (CONSIDER): no correction', async () => {
        const u = await seedUser(db);
        const job = await seedJob(db, await seedCompany(db), 'c');
        const id = await store(u, job, 1, CONSIDER_SCORE);
        const s = services(db, null);
        await s.opportunity.decideMatch(id, {
          mode: 'evaluate',
          profileRevision: 1,
        });
        expect((await matchRow(db, u.userId, job))?.verdict).toBe('CONSIDER');
        await alertRow({ userId: u.userId, matchId: id, job }, 'SENT');
        await profileSave(db, u.versionId);
        expect((await gate(u, job, 2)).written).toBe(true);
        expect(await corrections()).toEqual([]);
      });

      it('the row appears between step 1 and step 3: nothing is written (ALREADY_DECIDED), the new row is not overwritten', async () => {
        const u = await seedUser(db);
        const job = await seedJob(db, await seedCompany(db), 'race');
        gateWriteTestHooks.afterEmptyRead = async () => {
          // A second connection creates the row (scores only) in the window.
          const w = await writeScores(db2, {
            userId: u.userId,
            jobId: job,
            resumeVersionId: u.versionId,
            profileRevision: 1,
            overallScore: 80,
            technicalScore: 80,
            experienceScore: 90,
            missingSkills: [],
            reasoning: 'fictional',
          });
          expect(w.written).toBe(true);
        };
        const g = await gate(u, job, 1);
        expect(g).toMatchObject({ written: false, reason: 'ALREADY_DECIDED' });
        const row = await matchRow(db, u.userId, job);
        expect(row).toMatchObject({ verdict: null, overallScore: 80 });
        expect(await corrections()).toEqual([]);
      });

      it('a gate write and a decideMatch on the same row: the gate write waits on the row lock; exactly one correction', async () => {
        const t = await appliedMatch();
        await alertRow(t, 'SENT');
        await profileSave(db, t.versionId);
        await store(t, t.job, 2, CONSIDER_SCORE);
        const locked = deferred();
        const release = deferred();
        t.s.opportunity.beforeDecisionWrite = async () => {
          locked.resolve();
          await release.promise;
        };
        const decision = t.s.opportunity.decideMatch(t.matchId, {
          mode: 'evaluate',
          profileRevision: 2,
        });
        await locked.promise; // the decision holds the row FOR UPDATE
        const gateWrite = gate(t, t.job, 2, 'SKIP', db2);
        await waitForLockWait(db, 'SELECT m.id, m.verdict'); // step 1 waits on that lock
        release.resolve();
        expect((await decision).written).toBe(true);
        expect(await gateWrite).toMatchObject({
          written: false,
          reason: 'ALREADY_DECIDED', // it read the committed CONSIDER, binding on revision 2
        });
        expect((await matchRow(db, t.userId, t.job))?.verdict).toBe('CONSIDER');
        const [c, ...more] = await corrections();
        expect(more).toEqual([]);
        expect(c.payload.cause).toBe('evaluation');
      }, 20_000);

      it('a forced error after the correction insert leaves no verdict change, no correction and no coverage', async () => {
        const t = await appliedMatch();
        await alertRow(t, 'SENT');
        await profileSave(db, t.versionId);
        correctionTestHooks.afterWrite = () =>
          Promise.reject(new Error('fictional failure'));
        const g = await gate(t, t.job, 2);
        expect(g).toMatchObject({ written: false, reason: 'TX_FAILED' });
        expect((await matchRow(db, t.userId, t.job))?.verdict).toBe('APPLY');
        expect(await corrections()).toEqual([]);
        expect(await coverage()).toEqual([]);
      });
    });

    it('K21: the admin count leaves out corrections and summaries; ordinary rows (with or without a kind) still count', async () => {
      const u = await seedUser(db);
      const make = (payload: Record<string, unknown>, createdAt?: Date) =>
        db.notification.create({
          data: {
            userId: u.userId,
            type: 'NEW_MATCHES',
            payload: payload as never,
            ...(createdAt ? { createdAt } : {}),
          },
        });
      await make({ matchId: 'fictional-match', text: 'an alert' }); // no kind
      await make({ kind: 'daily-brief', day: '2026-11-26' }); // another kind
      await make({ kind: CORRECTION_KIND });
      await make({ kind: CORRECTION_SUMMARY_KIND });
      await make({ text: 'old' }, new Date(Date.now() - 2 * 86_400_000)); // outside the window
      const dayAgo = new Date(Date.now() - 86_400_000);
      expect(await countOrdinaryNotificationsSince(db, dayAgo)).toBe(2);
    });
  },
);
