import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  DB_URL,
  addVersion,
  deferred,
  openDb,
  profileSave,
  quietLogs,
  reset,
  revisionOf,
  seedCompany,
  seedJob,
  seedUser,
  services,
} from '../../../test/guard-fixtures';
import { writeScores } from '../matching/match-writes';
import { type DeliveryState, type DeliveryStatus } from './alert-delivery';
import {
  CORRECTION_KIND,
  CORRECTION_SUMMARY_KIND,
  correctionTestHooks,
} from './alert-corrections';
import { TelegramSendError, type TelegramFailure } from './channels';
import {
  NotificationsService,
  dueMatchesSql,
  formingPickSql,
  formingUsersSql,
  overUsersSql,
} from './notifications.service';

/**
 * Option 2, slice S4 (plan revision 4, approved 3 Dec 2026), on a real Postgres: F-a and F-c in
 * claim() (K9, K16a–d), A7 (K45–K47, K53), the duplicate checks of a summary (K49), one
 * correction per match in forming and the B4 count (K50, K51, K51b, K54, K55), forming's own
 * check (K52) and progress (K56). No AI; a fake Telegram records what it is given. Time is moved
 * with the pass's clock: a correction is due 30 minutes after it is created. Every name and id is
 * fictional. Needs BRIEF_INT_DATABASE_URL (a throwaway database marked careeros.throwaway).
 */
const describeDb = DB_URL ? describe : describe.skip;

/** In these fixtures, a stored score of 92 decides APPLY and 40 decides CONSIDER. */
const APPLY_SCORE = 92;
const CONSIDER_SCORE = 40;
const PROFILE = { skills: ['node.js'], years: 2 };
const HEADLINE = /Update: (\d+) jobs? (is|are) no longer an APPLY/;

type Step =
  | 'ok'
  | { fail: TelegramFailure; retryAfterSec?: number }
  | { hold: Promise<void>; then?: Step };

/** Takes a planned step per send ('ok' when none is planned); records the texts it took. */
class FakeTelegram {
  configured = true;
  held: string | null = null;
  readonly texts: string[] = [];
  attempts = 0;
  private readonly steps: Step[] = [];

  plan(...steps: Step[]) {
    this.steps.push(...steps);
  }
  isConfigured() {
    return this.configured;
  }
  heldReason() {
    return this.held;
  }
  async send(text: string): Promise<void> {
    this.attempts++;
    let step: Step = this.steps.shift() ?? 'ok';
    while (typeof step === 'object' && 'hold' in step) {
      await step.hold;
      step = step.then ?? 'ok';
    }
    if (step === 'ok') {
      this.texts.push(text);
      return;
    }
    throw new TelegramSendError(
      step.fail,
      `simulated ${step.fail}`,
      undefined,
      step.retryAfterSec,
    );
  }
  summaries() {
    return this.texts.filter((t) => HEADLINE.test(t));
  }
  corrections() {
    return this.texts.filter((t) => !HEADLINE.test(t));
  }
}

/** `minutes` from now, read afresh at every call, as the pass reads its clock. */
const at = (minutes: number) => () => new Date(Date.now() + minutes * 60_000);

async function until(cond: () => boolean | Promise<boolean>, what: string) {
  const end = Date.now() + 4000;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A fictional cuid: 'c' and 24 lowercase letters or digits. */
const cuid = (tag: string) => `c${tag.padEnd(24, '0')}`;

/**
 * Every test here uses a real Postgres, and a whole run is sometimes 3–5× slower than usual
 * (r2, measured: K56's tests, about 0.9 s normally, took up to 4.1 s, and twice passed jest's 5 s
 * default in one run of 20). 30 s leaves room for that and still fails a hang quickly.
 */
jest.setTimeout(30_000);

describeDb(
  'Option 2 S4: claim-time checks, A7, summary integrity (real Postgres)',
  () => {
    let db: PrismaClient;
    let db2: PrismaClient;
    let seq = 0;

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
      for (const k of Object.keys(correctionTestHooks))
        delete correctionTestHooks[k as keyof typeof correctionTestHooks];
    });

    function service(telegram: FakeTelegram, on: PrismaClient = db) {
      const config = {
        get: (key: string, fallback?: unknown) =>
          (
            ({
              TELEGRAM_BOT_TOKEN: '12345:AAH-int-test',
              NOTIFY_MIN_SCORE: 0,
              DASHBOARD_URL: 'https://dashboard.example.com',
            }) as Record<string, unknown>
          )[key] ?? fallback,
      };
      return new NotificationsService(
        on as never,
        telegram as never,
        config as never,
      );
    }

    /** Forming alone, without the rest of the pass (private). */
    function formOnly(svc: NotificationsService, clock: () => Date) {
      return (
        svc as unknown as {
          formSummaries(c: () => Date): Promise<unknown>;
        }
      ).formSummaries(clock);
    }

    async function store(
      userId: string,
      versionId: string,
      jobId: string,
      score: number,
    ): Promise<string> {
      const w = await writeScores(db, {
        userId,
        jobId,
        resumeVersionId: versionId,
        profileRevision: await revisionOf(db, versionId),
        overallScore: score,
        technicalScore: score,
        experienceScore: 90,
        missingSkills: [],
        reasoning: 'fictional',
      });
      expect(w.written).toBe(true);
      return (w as { id: string }).id;
    }

    /** Scores and then the decision for one job under one resume version: the match's id. */
    async function decideFor(
      userId: string,
      versionId: string,
      jobId: string,
      score: number,
    ): Promise<string> {
      const matchId = await store(userId, versionId, jobId, score);
      const d = await services(db, null).opportunity.decideMatch(matchId, {
        mode: 'evaluate',
        profileRevision: await revisionOf(db, versionId),
      });
      expect(d.written).toBe(true);
      return matchId;
    }

    /** Activation as ResumesService.activate() writes it: one version active, atomically. */
    async function activate(versionId: string, on: PrismaClient = db) {
      const v = await on.resumeVersion.findUniqueOrThrow({
        where: { id: versionId },
        select: { resume: { select: { userId: true } } },
      });
      await on.$transaction([
        on.resumeVersion.updateMany({
          where: {
            resume: { userId: v.resume.userId },
            activatedAt: { not: null },
            id: { not: versionId },
          },
          data: { activatedAt: null },
        }),
        on.resumeVersion.update({
          where: { id: versionId },
          data: { activatedAt: new Date() },
        }),
      ]);
    }

    function record(
      status: DeliveryStatus,
      over: Partial<DeliveryState> = {},
    ): DeliveryState {
      return {
        status,
        attempts: status === 'QUEUED' ? 0 : 1,
        version: 3,
        updatedAt: new Date().toISOString(),
        channel: 'telegram',
        ...over,
      };
    }

    async function alertRow(
      userId: string,
      matchId: string,
      jobId: string,
      delivery: DeliveryState,
    ): Promise<string> {
      return (
        await db.notification.create({
          data: {
            userId,
            type: 'NEW_MATCHES',
            payload: {
              matchId,
              jobId,
              text: 'fictional alert',
              delivery,
            } as never,
          },
          select: { id: true },
        })
      ).id;
    }

    async function rowsOf(kind: string, userId?: string) {
      const rows = await db.notification.findMany({
        where: {
          payload: { path: ['kind'], equals: kind },
          ...(userId ? { userId } : {}),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, payload: true },
      });
      return rows.map((r) => ({
        id: r.id,
        payload: r.payload as Record<string, unknown>,
      }));
    }

    async function payloadOf(id: string) {
      return (
        await db.notification.findUniqueOrThrow({
          where: { id },
          select: { payload: true },
        })
      ).payload as Record<string, unknown>;
    }

    async function deliveryOf(id: string) {
      return (await payloadOf(id)).delivery as DeliveryState;
    }

    async function coverageOf(alertRowIds: string[]) {
      const rows = await db.alertCorrectionCoverage.findMany({
        where: { alertRowId: { in: alertRowIds } },
        select: { alertRowId: true, messageRowId: true },
      });
      return alertRowIds.map(
        (a) => rows.find((r) => r.alertRowId === a)?.messageRowId ?? null,
      );
    }

    /** The alert rows of one match. */
    async function alertsOf(matchId: string) {
      return db.notification.findMany({
        where: { payload: { path: ['matchId'], equals: matchId } },
        select: { id: true, payload: true },
      });
    }

    /** Corrections of a user still waiting to be sent (QUEUED or RETRY). */
    async function waitingCorrections(userId: string) {
      const all = await rowsOf(CORRECTION_KIND, userId);
      return all.filter((c) =>
        ['QUEUED', 'RETRY'].includes(
          (c.payload.delivery as DeliveryState | undefined)?.status ?? '',
        ),
      );
    }

    type Flipped = Awaited<ReturnType<typeof flips>>;

    /**
     * A user whose `n` alerted APPLY matches (resume version 1, active) all change to CONSIDER
     * in one re-decision: `n` corrections, in match order. `alert(i)` is each alert's record.
     */
    async function flips(
      n: number,
      alert: (i: number) => DeliveryState = () => record('SENT'),
    ) {
      const tag = `s4u${++seq}`;
      const u = await seedUser(db, { email: `${tag}@example.invalid` });
      const co = await seedCompany(db);
      const s = services(db, null);
      const matches: { matchId: string; job: string; alert: string }[] = [];
      for (let i = 0; i < n; i++) {
        const job = await seedJob(db, co, `${tag}-${i}`);
        const matchId = await decideFor(
          u.userId,
          u.versionId,
          job,
          APPLY_SCORE,
        );
        matches.push({
          matchId,
          job,
          alert: await alertRow(u.userId, matchId, job, alert(i)),
        });
      }
      await profileSave(db, u.versionId);
      for (const m of matches) await reDecide(u, m, CONSIDER_SCORE, s);
      const corrections = await rowsOf(CORRECTION_KIND, u.userId);
      expect(corrections).toHaveLength(n);
      return { ...u, tag, s, co, matches, corrections };
    }

    /** Fresh scores for one match on the version's current revision, then its decision. */
    async function reDecide(
      u: { userId: string; versionId: string },
      m: { matchId: string; job: string },
      score: number,
      s = services(db, null),
    ) {
      await store(u.userId, u.versionId, m.job, score);
      const d = await s.opportunity.decideMatch(m.matchId, {
        mode: 'evaluate',
        profileRevision: await revisionOf(db, u.versionId),
      });
      expect(d.written).toBe(true);
    }

    /**
     * Section 2's sequence 1: match `i` goes back to APPLY while its correction still waits, a
     * re-notify alert is SENT, and the match flips again. S1 then writes a second correction for
     * the same match, covering the new alert. Returns that second correction's id.
     */
    async function secondCorrection(t: Flipped, i: number): Promise<string> {
      const m = t.matches[i];
      await profileSave(db, t.versionId);
      await reDecide(t, m, APPLY_SCORE, t.s);
      await alertRow(t.userId, m.matchId, m.job, record('SENT'));
      await profileSave(db, t.versionId);
      await reDecide(t, m, CONSIDER_SCORE, t.s);
      const forMatch = (await waitingCorrections(t.userId)).filter(
        (c) => c.payload.correctsMatchId === m.matchId,
      );
      expect(forMatch).toHaveLength(2); // the control: two waiting corrections for one match
      return forMatch[1].id;
    }

    /** How many times a job appears in a message (its details link). */
    const mentions = (text: string, job: string) =>
      text.split(`/jobs/${job}`).length - 1;

    function warningsContaining(fragment: string) {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      warn.mockClear();
      return () =>
        warn.mock.calls
          .map((call) => String(call[0]))
          .filter((m) => m.includes(fragment));
    }

    function errorsContaining(fragment: string) {
      const error = jest.spyOn(Logger.prototype, 'error');
      error.mockClear();
      return () =>
        error.mock.calls
          .map((call) => String(call[0]))
          .filter((m) => m.includes(fragment));
    }

    function logsContaining(fragment: string) {
      const log = jest.spyOn(Logger.prototype, 'log');
      log.mockClear();
      return () =>
        log.mock.calls
          .map((call) => String(call[0]))
          .filter((m) => m.includes(fragment));
    }

    /** The longer timeout of a test that holds work open. */
    const HOLDS = 30_000;

    // ---------------------------------------------------------------- alerts: F-a and F-c

    /** A user with one APPLY match under its active version 1, never alerted. */
    async function applyMatch() {
      const tag = `s4a${++seq}`;
      const u = await seedUser(db, { email: `${tag}@example.invalid` });
      const co = await seedCompany(db);
      const job = await seedJob(db, co, tag);
      const matchId = await decideFor(u.userId, u.versionId, job, APPLY_SCORE);
      return { ...u, job, matchId };
    }

    /** A waiting (RETRY, due) alert row for a match that has none SENT. */
    const retryRow = (a: { userId: string; matchId: string; job: string }) =>
      alertRow(
        a.userId,
        a.matchId,
        a.job,
        record('RETRY', {
          nextAttemptAt: new Date(Date.now() - 60_000).toISOString(),
          lastError: 'simulated rate-limited',
        }),
      );

    describe('K9: F-a, the verdict changes between the read and the claim', () => {
      it.each([true, false])(
        'Telegram configured: %s. First send: nothing sent, no row; the log says why',
        async (configured) => {
          const a = await applyMatch();
          const telegram = new FakeTelegram();
          telegram.configured = configured;
          const svc = service(telegram);
          correctionTestHooks.beforeAlertClaim = async () => {
            await profileSave(db, a.versionId);
            await reDecide(
              a,
              { matchId: a.matchId, job: a.job },
              CONSIDER_SCORE,
            );
          };
          const why = logsContaining('not APPLY');

          expect(await svc.maybeNotifyMatch(a.matchId)).toBe(false);

          expect(telegram.attempts).toBe(0);
          expect(await alertsOf(a.matchId)).toHaveLength(0);
          if (configured) expect(why()).toHaveLength(1);
        },
      );

      it('an existing RETRY row is left byte for byte as it was', async () => {
        const a = await applyMatch();
        const row = await retryRow(a);
        const before = await payloadOf(row);
        const telegram = new FakeTelegram();
        correctionTestHooks.beforeAlertClaim = async () => {
          await profileSave(db, a.versionId);
          await reDecide(a, { matchId: a.matchId, job: a.job }, CONSIDER_SCORE);
        };

        expect(await service(telegram).maybeNotifyMatch(a.matchId)).toBe(false);

        expect(await payloadOf(row)).toEqual(before);
        expect(telegram.attempts).toBe(0);
      });

      it('control: with no change, the same alert is sent', async () => {
        const a = await applyMatch();
        const telegram = new FakeTelegram();
        expect(await service(telegram).maybeNotifyMatch(a.matchId)).toBe(true);
        expect(telegram.texts).toHaveLength(1);
      });
    });

    describe('K16: F-c, the active version', () => {
      it.each([true, false])(
        'K16a, Telegram configured: %s. Another version activated before the decision point: first send creates no row, nothing sent',
        async (configured) => {
          const a = await applyMatch();
          const v2 = await addVersion(db, a.resumeId, 2, PROFILE, false);
          const telegram = new FakeTelegram();
          telegram.configured = configured;
          correctionTestHooks.beforeAlertClaim = () => activate(v2);

          expect(await service(telegram).maybeNotifyMatch(a.matchId)).toBe(
            false,
          );

          expect(telegram.attempts).toBe(0);
          expect(await alertsOf(a.matchId)).toHaveLength(0);
        },
      );

      it("K16a: an existing RETRY row ends FAILED 'version no longer active' by compare-and-set; nothing sent", async () => {
        const a = await applyMatch();
        const row = await retryRow(a);
        const before = await deliveryOf(row);
        const v2 = await addVersion(db, a.resumeId, 2, PROFILE, false);
        const telegram = new FakeTelegram();
        correctionTestHooks.beforeAlertClaim = () => activate(v2);

        expect(await service(telegram).maybeNotifyMatch(a.matchId)).toBe(false);

        expect(await deliveryOf(row)).toMatchObject({
          status: 'FAILED',
          lastError: 'version no longer active',
          version: before.version + 1,
          attempts: before.attempts,
        });
        expect(telegram.attempts).toBe(0);
      });

      it(
        'K16b: activation during the Telegram call, after the claim committed: sent and recorded SENT, no correction (the documented limit)',
        async () => {
          const a = await applyMatch();
          const v2 = await addVersion(db, a.resumeId, 2, PROFILE, false);
          const telegram = new FakeTelegram();
          const gate = deferred();
          telegram.plan({ hold: gate.promise });
          const sent = service(telegram).maybeNotifyMatch(a.matchId);
          try {
            await until(() => telegram.attempts === 1, 'the send');
            await activate(v2, db2);
          } finally {
            gate.resolve();
          }
          expect(await sent).toBe(true);

          const rows = await alertsOf(a.matchId);
          expect(rows).toHaveLength(1);
          expect((await deliveryOf(rows[0].id)).status).toBe('SENT');
          expect(await rowsOf(CORRECTION_KIND, a.userId)).toHaveLength(0);
        },
        HOLDS,
      );

      it('K16c: no active version at all (nothing activated; the primary flag moved): nothing sent', async () => {
        const a = await applyMatch();
        await db.resumeVersion.update({
          where: { id: a.versionId },
          data: { activatedAt: null },
        });
        const telegram = new FakeTelegram();
        expect(await service(telegram).maybeNotifyMatch(a.matchId)).toBe(false);

        const b = await applyMatch();
        await db.resume.update({
          where: { id: b.resumeId },
          data: { isPrimary: false },
        });
        await db.resume.create({
          data: { userId: b.userId, title: 'Fictional other', isPrimary: true },
        });
        expect(await service(telegram).maybeNotifyMatch(b.matchId)).toBe(false);

        expect(telegram.attempts).toBe(0);
        expect(await alertsOf(a.matchId)).toHaveLength(0);
        expect(await alertsOf(b.matchId)).toHaveLength(0);
      });

      it('K16d: activation right after the decision-point statement, inside the claim: still sent (the documented limit)', async () => {
        const a = await applyMatch();
        const v2 = await addVersion(db, a.resumeId, 2, PROFILE, false);
        const telegram = new FakeTelegram();
        let activated = false;
        correctionTestHooks.afterAlertDecision = async () => {
          await activate(v2, db2);
          activated = true;
        };

        expect(await service(telegram).maybeNotifyMatch(a.matchId)).toBe(true);

        expect(activated).toBe(true);
        expect(telegram.texts).toHaveLength(1);
        const rows = await alertsOf(a.matchId);
        expect(rows).toHaveLength(1);
        expect((await deliveryOf(rows[0].id)).status).toBe('SENT');
      });
    });

    // ---------------------------------------------------------------- A7

    describe('A7: a correction about an older resume version', () => {
      it('K45: v2 active with an APPLY match for the job: the correction ends FAILED, its coverage released, nothing sent', async () => {
        const t = await flips(1);
        const v2 = await addVersion(db, t.resumeId, 2, PROFILE, false);
        await decideFor(t.userId, v2, t.matches[0].job, APPLY_SCORE);
        await activate(v2);
        const telegram = new FakeTelegram();

        await service(telegram).sendDueCorrections(at(31));

        expect(await deliveryOf(t.corrections[0].id)).toMatchObject({
          status: 'FAILED',
          lastError: 'superseded by the active version',
        });
        expect(await coverageOf([t.matches[0].alert])).toEqual([null]);
        expect(telegram.attempts).toBe(0);
      });

      it('K45, a summary item: dropped with that reason and recorded, only its coverage released, the other items sent', async () => {
        const t = await flips(5);
        const telegram = new FakeTelegram();
        const svc = service(telegram);
        await formOnly(svc, at(31));
        const [s] = await rowsOf(CORRECTION_SUMMARY_KIND, t.userId);
        const v2 = await addVersion(db, t.resumeId, 2, PROFILE, false);
        await decideFor(t.userId, v2, t.matches[0].job, APPLY_SCORE);
        await activate(v2);

        await svc.sendDueCorrections(at(31));

        expect(telegram.texts).toHaveLength(1);
        expect(telegram.texts[0]).toContain('Update: 4 jobs are no longer');
        expect(mentions(telegram.texts[0], t.matches[0].job)).toBe(0);
        const p = await payloadOf(s.id);
        expect(p.dropped).toEqual([
          expect.objectContaining({
            correctsMatchId: t.matches[0].matchId,
            reason: 'superseded by the active version',
          }),
        ]);
        expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual([
          null,
          s.id,
          s.id,
          s.id,
          s.id,
        ]);
      });

      it.each(['CONSIDER', 'none'] as const)(
        'K46: v2 active with %s for the job: the v1 correction is sent, with v1 verdict',
        async (v2Has) => {
          const t = await flips(1);
          const v2 = await addVersion(db, t.resumeId, 2, PROFILE, false);
          if (v2Has === 'CONSIDER')
            await decideFor(t.userId, v2, t.matches[0].job, CONSIDER_SCORE);
          await activate(v2);
          const telegram = new FakeTelegram();

          await service(telegram).sendDueCorrections(at(31));

          expect(telegram.corrections()).toHaveLength(1);
          expect(telegram.texts[0]).toContain('CONSIDER');
          expect((await deliveryOf(t.corrections[0].id)).status).toBe('SENT');
        },
      );

      it('K47: v1 still active (a v2 with an APPLY match exists, not activated): unchanged, sent', async () => {
        const t = await flips(1);
        const v2 = await addVersion(db, t.resumeId, 2, PROFILE, false);
        await decideFor(t.userId, v2, t.matches[0].job, APPLY_SCORE);
        const telegram = new FakeTelegram();

        await service(telegram).sendDueCorrections(at(31));

        expect(telegram.corrections()).toHaveLength(1);
        expect((await deliveryOf(t.corrections[0].id)).status).toBe('SENT');
      });

      describe('K53: the A7 decision point is one statement', () => {
        async function setup() {
          const t = await flips(1);
          const v2 = await addVersion(db, t.resumeId, 2, PROFILE, false);
          await decideFor(t.userId, v2, t.matches[0].job, APPLY_SCORE);
          await activate(v2);
          const v3 = await addVersion(db, t.resumeId, 3, PROFILE, false);
          await decideFor(t.userId, v3, t.matches[0].job, CONSIDER_SCORE);
          return { t, v3 };
        }

        it('v3 activated just before the statement: v3 is active and its match is not APPLY, so the correction is sent', async () => {
          const { t, v3 } = await setup();
          let done = false;
          correctionTestHooks.beforeJudgementRead = async () => {
            if (done) return;
            done = true;
            await activate(v3, db2);
          };
          const telegram = new FakeTelegram();

          await service(telegram).sendDueCorrections(at(31));

          expect(done).toBe(true);
          expect(telegram.corrections()).toHaveLength(1);
          expect((await deliveryOf(t.corrections[0].id)).status).toBe('SENT');
        });

        it('v3 activated just after it: v2 was active and APPLY in that snapshot, so the correction ends FAILED', async () => {
          const { t, v3 } = await setup();
          let done = false;
          correctionTestHooks.afterJudgementRead = async () => {
            if (done) return;
            done = true;
            await activate(v3, db2);
          };
          const telegram = new FakeTelegram();

          await service(telegram).sendDueCorrections(at(31));

          expect(done).toBe(true);
          expect(telegram.attempts).toBe(0);
          expect(await deliveryOf(t.corrections[0].id)).toMatchObject({
            status: 'FAILED',
            lastError: 'superseded by the active version',
          });
        });
      });
    });

    // ---------------------------------------------------------------- summaries

    describe('K49: a summary with a duplicate is never sent, never written, and its coverage stays', () => {
      type Items = {
        correctionId: string;
        correctsMatchId: string;
        alertRowIds: string[];
      }[];
      it.each<[string, (items: Items) => void, string]>([
        [
          'the same correction twice',
          (items) => (items[1].correctionId = items[0].correctionId),
          'duplicate correctionId in items 0 and 1',
        ],
        [
          'the same match twice',
          (items) => (items[1].correctsMatchId = items[0].correctsMatchId),
          'duplicate correctsMatchId in items 0 and 1',
        ],
        [
          'the same alert row twice within one item',
          (items) =>
            (items[0].alertRowIds = [
              items[0].alertRowIds[0],
              items[0].alertRowIds[0],
            ]),
          'item 0 lists an alert row twice',
        ],
        [
          'the same alert row under two items',
          (items) => (items[1].alertRowIds = [items[0].alertRowIds[0]]),
          'the same alert row in items 0 and 1',
        ],
      ])('%s', async (_, plant, problem) => {
        const t = await flips(4);
        const telegram = new FakeTelegram();
        const svc = service(telegram);
        await formOnly(svc, at(31));
        const [s] = await rowsOf(CORRECTION_SUMMARY_KIND, t.userId);
        const p = await payloadOf(s.id);
        plant(p.items as Items);
        await db.notification.update({
          where: { id: s.id },
          data: { payload: p as never },
        });
        const coverage = await coverageOf(t.matches.map((m) => m.alert));
        const warned = warningsContaining('malformed correction record');

        await svc.sendDueCorrections(at(31));

        expect(await payloadOf(s.id)).toEqual(p);
        expect(telegram.attempts).toBe(0);
        expect(warned()).toHaveLength(1);
        expect(warned()[0]).toContain(`notification ${s.id}: ${problem}`);
        expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual(
          coverage,
        );
      });

      it('a SENDING summary with a duplicate is never settled to UNKNOWN', async () => {
        const t = await flips(4);
        const svc = service(new FakeTelegram());
        await formOnly(svc, at(31));
        const [s] = await rowsOf(CORRECTION_SUMMARY_KIND, t.userId);
        const p = await payloadOf(s.id);
        const items = p.items as { correctsMatchId: string }[];
        items[1].correctsMatchId = items[0].correctsMatchId;
        p.delivery = record('SENDING', {
          attempts: 0,
          updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
        });
        await db.notification.update({
          where: { id: s.id },
          data: { payload: p as never },
        });

        await svc.sendDueCorrections(at(31));

        expect(await payloadOf(s.id)).toEqual(p);
      });
    });

    it('K50: two waiting corrections for one match (the control shows them); the summary lists the match once, and the second goes out on its own', async () => {
      const t = await flips(4);
      const second = await secondCorrection(t, 0);
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(telegram.summaries()).toHaveLength(1);
      expect(mentions(telegram.summaries()[0], t.matches[0].job)).toBe(1);
      const [s] = await rowsOf(CORRECTION_SUMMARY_KIND, t.userId);
      const items = (await payloadOf(s.id)).items as {
        correctionId: string;
        correctsMatchId: string;
      }[];
      expect(new Set(items.map((i) => i.correctsMatchId)).size).toBe(4);
      expect(items.map((i) => i.correctionId)).toContain(t.corrections[0].id);
      expect(items.map((i) => i.correctionId)).not.toContain(second);
      // The known limit (D-S4-2 (c)): the second correction is sent on its own.
      expect(telegram.corrections()).toHaveLength(1);
      expect((await deliveryOf(second)).status).toBe('SENT');
    });

    it('K51: 4 due corrections on 3 matches: no summary; the B4 count (3) lets the individual path send all 4 in the same pass', async () => {
      const t = await flips(3);
      await secondCorrection(t, 0);
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(telegram.summaries()).toHaveLength(0);
      expect(telegram.corrections()).toHaveLength(4);
      expect(await waitingCorrections(t.userId)).toHaveLength(0);
    });

    it('K51b: an expired pick; pass 1 sends nothing, pass 2 forms and sends a summary of 4 listing X once', async () => {
      const t = await flips(4);
      const x2 = await secondCorrection(t, 0);
      const x1 = t.corrections[0].id;
      await db.notification.update({
        where: { id: x1 },
        data: { createdAt: new Date(Date.now() - 49 * 3_600_000) },
      });
      const telegram = new FakeTelegram();
      const svc = service(telegram);

      await svc.sendDueCorrections(at(31));

      expect(telegram.attempts).toBe(0);
      expect(await deliveryOf(x1)).toMatchObject({
        status: 'FAILED',
        lastError: 'expired',
      });
      expect(
        (await waitingCorrections(t.userId)).map((c) => c.id).sort(),
      ).toEqual([x2, ...t.corrections.slice(1).map((c) => c.id)].sort());

      await svc.sendDueCorrections(at(32));

      expect(telegram.texts).toHaveLength(1);
      expect(telegram.summaries()).toHaveLength(1);
      expect(telegram.texts[0]).toContain('Update: 4 jobs are no longer');
      expect(mentions(telegram.texts[0], t.matches[0].job)).toBe(1);
      expect(await waitingCorrections(t.userId)).toHaveLength(0);
    });

    it("K52: forming's own check: a duplicate forced into the payload rolls forming back; nothing absorbed, nothing sent, an error logged", async () => {
      const t = await flips(4);
      const before = await Promise.all(
        t.corrections.map((c) => payloadOf(c.id)),
      );
      correctionTestHooks.beforeSummaryWrite = (payload) => {
        payload.items[1] = { ...(payload.items[0] as object) };
        return Promise.resolve();
      };
      const errors = errorsContaining(
        'forming would write a malformed summary',
      );
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(await rowsOf(CORRECTION_SUMMARY_KIND)).toHaveLength(0);
      expect(
        await Promise.all(t.corrections.map((c) => payloadOf(c.id))),
      ).toEqual(before);
      expect(telegram.attempts).toBe(0);
      expect(errors()).toHaveLength(1);
    });

    describe('K54: the tie, behaviour only', () => {
      /** Two due corrections for one match, same due time, explicit ids, inserted in `order`. */
      async function tie(order: 'larger first' | 'smaller first') {
        const u = await seedUser(db, { email: `s4t${++seq}@example.invalid` });
        const small = cuid(`tie${seq}a`);
        const large = cuid(`tie${seq}b`);
        const due = new Date(Date.now() - 60_000).toISOString();
        for (const id of order === 'larger first'
          ? [large, small]
          : [small, large])
          await db.notification.create({
            data: {
              id,
              userId: u.userId,
              type: 'NEW_MATCHES',
              payload: {
                kind: CORRECTION_KIND,
                correctsMatchId: 'fictional-match-tie',
                jobId: 'fictional-job-tie',
                delivery: record('QUEUED', { version: 1, nextAttemptAt: due }),
              } as never,
            },
          });
        const picked = await db.$queryRaw<{ id: string }[]>(
          formingPickSql(new Date().toISOString(), u.userId),
        );
        return { picked: picked.map((p) => p.id), small };
      }

      it.each(['larger first', 'smaller first'] as const)(
        'inserted %s: the pick returns the smaller id',
        async (order) => {
          const r = await tie(order);
          expect(r.picked).toEqual([r.small]);
        },
      );
    });

    it('K55: parity: the users forming considers are the users B4 counts, and the matches it picks are the matches B4 counts', async () => {
      const now = new Date();
      const past = new Date(now.getTime() - 60_000).toISOString();
      const future = new Date(now.getTime() + 3_600_000).toISOString();
      async function correction(
        userId: string,
        match: string,
        payload: Record<string, unknown>,
      ) {
        await db.notification.create({
          data: {
            userId,
            type: 'NEW_MATCHES',
            payload: {
              kind: CORRECTION_KIND,
              correctsMatchId: match,
              jobId: `fictional-job-${match}`,
              ...payload,
            } as never,
          },
        });
      }
      const due = (status: 'QUEUED' | 'RETRY') => ({
        delivery: record(status, { version: 1, nextAttemptAt: past }),
      });
      const many = (
        await seedUser(db, { email: `s4p${++seq}@example.invalid` })
      ).userId;
      await correction(many, 'm1', due('QUEUED'));
      await correction(many, 'm2', due('RETRY'));
      await correction(many, 'm3', due('QUEUED'));
      await correction(many, 'm4', due('QUEUED'));
      await correction(many, 'm4', due('RETRY')); // two for one match
      await correction(many, 'm5', {
        delivery: record('QUEUED', { version: 1, nextAttemptAt: future }),
      });
      await correction(many, 'm6', {
        delivery: record('SENDING', { version: 2 }),
      });
      await correction(many, 'm7', { delivery: record('SENT') });
      await correction(many, 'm8', { delivery: record('FAILED') });
      await correction(many, 'm9', { delivery: { status: 'QUEUED' } }); // malformed
      const three = (
        await seedUser(db, { email: `s4p${++seq}@example.invalid` })
      ).userId;
      await correction(three, 'n1', due('QUEUED'));
      await correction(three, 'n2', due('QUEUED'));
      await correction(three, 'n3', due('QUEUED'));
      await correction(three, 'n3', due('RETRY'));
      // On the threshold: 3 due matches and a 4th not yet due. Counted by status alone it
      // would be 4 (M77); by the due rule it is 3, so neither forming nor B4 takes it.
      const edge = (
        await seedUser(db, { email: `s4p${++seq}@example.invalid` })
      ).userId;
      await correction(edge, 'e1', due('QUEUED'));
      await correction(edge, 'e2', due('RETRY'));
      await correction(edge, 'e3', due('QUEUED'));
      await correction(edge, 'e4', {
        delivery: record('QUEUED', { version: 1, nextAttemptAt: future }),
      });

      const iso = now.toISOString();
      const forming = await db.$queryRaw<{ userId: string }[]>(
        formingUsersSql(iso),
      );
      const over = await db.$queryRaw<{ userId: string }[]>(overUsersSql(iso));
      expect(forming.map((r) => r.userId).sort()).toEqual([many]);
      expect(over.map((r) => r.userId).sort()).toEqual([many]);

      for (const userId of [many, three, edge]) {
        const picked = await db.$queryRaw<{ id: string }[]>(
          formingPickSql(iso, userId),
        );
        const pickedMatches = await db.notification.findMany({
          where: { id: { in: picked.map((p) => p.id) } },
          select: { payload: true },
        });
        const counted = await db.$queryRaw<{ matchId: string }[]>(
          dueMatchesSql(iso, userId),
        );
        expect(
          pickedMatches
            .map(
              (r) => (r.payload as { correctsMatchId: string }).correctsMatchId,
            )
            .sort(),
        ).toEqual(counted.map((c) => c.matchId).sort());
      }
      const manyCounted = await db.$queryRaw<{ matchId: string }[]>(
        dueMatchesSql(iso, many),
      );
      expect(manyCounted.map((c) => c.matchId).sort()).toEqual([
        'm1',
        'm2',
        'm3',
        'm4',
      ]);
    });

    describe('K57: ownership, a match must belong to the alert or correction user (r2)', () => {
      /** claim() alone (private), as deliver() calls it, with a given user. */
      function claimAs(
        svc: NotificationsService,
        matchId: string,
        userId: string,
      ) {
        return (
          svc as unknown as {
            claim(
              m: string,
              u: string,
              n: Date | null,
              c: Record<string, unknown>,
            ): Promise<{ kind: string; reason?: string }>;
          }
        ).claim(matchId, userId, null, { text: 'fictional', matchId });
      }

      /** User B's match: CONSIDER, never alerted, so no correction of its own. */
      async function otherUsersMatch() {
        const b = await applyMatch();
        await profileSave(db, b.versionId);
        await reDecide(b, { matchId: b.matchId, job: b.job }, CONSIDER_SCORE);
        return b;
      }

      it("K57a: claim() with another user's match is held as no match, and writes nothing", async () => {
        const a = await applyMatch();
        const b = await applyMatch();
        const svc = service(new FakeTelegram());

        expect(await claimAs(svc, b.matchId, a.userId)).toEqual({
          kind: 'held',
          reason: 'its match no longer exists',
        });
        expect(await alertsOf(b.matchId)).toHaveLength(0);

        // Control: the match's own user claims it.
        expect((await claimAs(svc, b.matchId, b.userId)).kind).toBe('send');
      });

      it("K57b: a correction whose payload names another user's match ends FAILED 'match no longer exists'; nothing is sent", async () => {
        const t = await flips(1);
        const b = await otherUsersMatch();
        const c = t.corrections[0];
        const p = await payloadOf(c.id);
        await db.notification.update({
          where: { id: c.id },
          data: { payload: { ...p, correctsMatchId: b.matchId } as never },
        });
        const telegram = new FakeTelegram();

        await service(telegram).sendDueCorrections(at(31));

        expect(await deliveryOf(c.id)).toMatchObject({
          status: 'FAILED',
          lastError: 'match no longer exists',
        });
        expect(telegram.attempts).toBe(0);
      });

      it("K57c: a summary item naming another user's match is dropped; the other items are sent, and B's job is never mentioned", async () => {
        const t = await flips(4);
        const b = await otherUsersMatch();
        const telegram = new FakeTelegram();
        const svc = service(telegram);
        await formOnly(svc, at(31));
        const [s] = await rowsOf(CORRECTION_SUMMARY_KIND, t.userId);
        const p = await payloadOf(s.id);
        (p.items as { correctsMatchId: string }[])[0].correctsMatchId =
          b.matchId;
        await db.notification.update({
          where: { id: s.id },
          data: { payload: p as never },
        });

        await svc.sendDueCorrections(at(31));

        expect(telegram.texts).toHaveLength(1);
        expect(telegram.texts[0]).toContain('Update: 3 jobs are no longer');
        expect(mentions(telegram.texts[0], b.job)).toBe(0);
        expect((await payloadOf(s.id)).dropped).toEqual([
          expect.objectContaining({
            correctsMatchId: b.matchId,
            reason: 'match no longer exists',
          }),
        ]);
      });

      it("K57d (r3): a stale SENDING row naming another user's match is left byte for byte; the ownership check comes before any write", async () => {
        const a = await applyMatch();
        const b = await applyMatch();
        const stale = () =>
          record('SENDING', {
            updatedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
          });
        // A corrupted row: user A's, naming B's match, its send interrupted long ago.
        const row = await alertRow(a.userId, b.matchId, b.job, stale());
        const before = await payloadOf(row);
        const svc = service(new FakeTelegram());

        expect(await claimAs(svc, b.matchId, a.userId)).toEqual({
          kind: 'held',
          reason: 'its match no longer exists',
        });
        expect(await payloadOf(row)).toEqual(before);

        // Control: the same stale row on A's own match is settled to UNKNOWN by the same call.
        const own = await alertRow(a.userId, a.matchId, a.job, stale());
        expect(await claimAs(svc, a.matchId, a.userId)).toEqual({
          kind: 'held',
          reason: 'an interrupted send may have arrived; not re-sent',
        });
        expect((await deliveryOf(own)).status).toBe('UNKNOWN');
      });
    });

    describe('K56: progress, bounded', () => {
      /**
       * Runs passes 6 minutes apart until the user has no waiting correction, at most `bound`
       * passes. Every pass must send, end at least one correction, or find the user's group
       * waiting on an alert still in flight: an alert covered by one of that user's waiting
       * corrections (r2: tied to the held group, not any SENDING row of the user).
       */
      async function drain(
        userId: string,
        telegram: FakeTelegram,
        bound: number,
      ) {
        const svc = service(telegram);
        for (let pass = 0; pass < bound; pass++) {
          const minutes = 31 + pass * 6;
          const waitingBefore = (await waitingCorrections(userId)).length;
          if (waitingBefore === 0) return pass;
          const textsBefore = telegram.texts.length;
          await svc.sendDueCorrections(at(minutes));
          const sent = telegram.texts.length > textsBefore;
          const waitingAfter = await waitingCorrections(userId);
          const ended = waitingAfter.length < waitingBefore;
          const covered = await db.alertCorrectionCoverage.findMany({
            where: { messageRowId: { in: waitingAfter.map((c) => c.id) } },
            select: { alertRowId: true },
          });
          const inFlight = (
            await db.notification.findMany({
              where: { id: { in: covered.map((c) => c.alertRowId) } },
              select: { payload: true },
            })
          ).some((r) => {
            const d = (r.payload as { delivery?: DeliveryState }).delivery;
            return (
              d?.status === 'SENDING' &&
              new Date(d.updatedAt).getTime() >
                Date.now() + (minutes - 5) * 60_000
            );
          });
          expect({ pass, progress: sent || ended || inFlight }).toEqual({
            pass,
            progress: true,
          });
        }
        expect(await waitingCorrections(userId)).toHaveLength(0);
        return bound;
      }

      it('every pick passes', async () => {
        const t = await flips(5);
        const telegram = new FakeTelegram();
        await drain(t.userId, telegram, 5 + 2);
        expect(telegram.summaries()).toHaveLength(1);
      });

      it('one pick expires (K51b)', async () => {
        const t = await flips(4);
        await secondCorrection(t, 0);
        await db.notification.update({
          where: { id: t.corrections[0].id },
          data: { createdAt: new Date(Date.now() - 49 * 3_600_000) },
        });
        await drain(t.userId, new FakeTelegram(), 5 + 2);
      });

      it('several picks fail (acted on, APPLY again)', async () => {
        const t = await flips(6);
        for (const i of [0, 1])
          await db.application.create({
            data: {
              userId: t.userId,
              jobId: t.matches[i].job,
              status: 'APPLIED',
            },
          });
        await profileSave(db, t.versionId);
        await reDecide(t, t.matches[2], APPLY_SCORE, t.s);
        await drain(t.userId, new FakeTelegram(), 6 + 2);
      });

      it('two corrections for most matches', async () => {
        const t = await flips(4);
        for (const i of [0, 1, 2]) await secondCorrection(t, i);
        await drain(t.userId, new FakeTelegram(), 7 + 2);
      });

      it('a group that waits on an alert in flight until it goes stale', async () => {
        const t = await flips(4, (i) =>
          i === 0
            ? record('SENDING', {
                version: 2,
                attempts: 0,
                // In flight at the first pass (31 min from now), stale 6 minutes later.
                updatedAt: new Date(Date.now() + 30 * 60_000).toISOString(),
              })
            : record('SENT'),
        );
        const telegram = new FakeTelegram();
        await drain(t.userId, telegram, 4 + 2);
        expect(telegram.summaries()).toHaveLength(1);
      });
    });
  },
);
