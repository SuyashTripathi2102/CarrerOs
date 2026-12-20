import { Logger } from '@nestjs/common';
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
import { writeGateDecision, writeScores } from '../matching/match-writes';
import {
  afterSend,
  parseDelivery,
  type DeliveryState,
  type DeliveryStatus,
  type SendOutcome,
} from './alert-delivery';
import { CORRECTION_KIND, correctionTestHooks } from './alert-corrections';
import { TelegramSendError, type TelegramFailure } from './channels';
import { NotificationsService } from './notifications.service';

/**
 * Option 2, slice S2 (design revision 7.1, approved 27 Nov 2026), on a real Postgres: the
 * send pass (5.2), crashes (5.3) and repeated changes (5.4). K4, K5, K7, K8, K12, K14,
 * K17–K19, K22–K30, K32. K31 is in budget-paths.spec.ts and K33 in alert-corrections.spec.ts.
 * The last group, and the check after every test, answer the review of 1 Dec 2026.
 * No AI; a fake Telegram records what it is given and can fail or hold a send. Time is moved
 * with the pass's clock: a correction is due 30 minutes after it is created. Every name is
 * fictional. Needs BRIEF_INT_DATABASE_URL (a throwaway database marked careeros.throwaway).
 */
const describeDb = DB_URL ? describe : describe.skip;

/** In these fixtures, a stored score of 92 decides APPLY and 40 decides CONSIDER. */
const APPLY_SCORE = 92;
const CONSIDER_SCORE = 40;
const DASHBOARD = 'https://dashboard.example.com';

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

describeDb('Option 2 S2: sending corrections (real Postgres)', () => {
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
  /** Set by a test that stores a malformed delivery record on purpose. */
  let malformedOnPurpose = false;
  afterEach(async () => {
    for (const k of Object.keys(correctionTestHooks))
      delete correctionTestHooks[k as keyof typeof correctionTestHooks];
    // Review of 1 Dec: every delivery record a test leaves (written by S1, the alert path or
    // S2) holds no JSON null and reads as well formed, so the pass's query accepts it too.
    const check = !malformedOnPurpose;
    malformedOnPurpose = false;
    if (check) await expectRecordsClean();
  });

  async function expectRecordsClean() {
    const [{ nulls }] = await db.$queryRaw<{ nulls: bigint }[]>`
      SELECT count(*) AS nulls
      FROM notifications n,
           jsonb_each(CASE WHEN jsonb_typeof(n.payload->'delivery') = 'object'
                           THEN n.payload->'delivery' END) AS e
      WHERE e.value = 'null'::jsonb`;
    expect(Number(nulls)).toBe(0);
    const rows = await db.notification.findMany({
      select: { id: true, payload: true },
    });
    for (const r of rows)
      expect([r.id, parseDelivery(r.payload).ok]).toEqual([r.id, true]);
  }

  function service(
    telegram: FakeTelegram,
    on: PrismaClient = db,
    dashboard: string | null = DASHBOARD,
  ) {
    const config = {
      get: (key: string, fallback?: unknown) =>
        (
          ({
            TELEGRAM_BOT_TOKEN: '12345:AAH-int-test',
            NOTIFY_MIN_SCORE: 0,
            DASHBOARD_URL: dashboard,
          }) as Record<string, unknown>
        )[key] ?? fallback,
    };
    return new NotificationsService(
      on as never,
      telegram as never,
      config as never,
    );
  }

  /** The alert path's own outcome writer (private), as a late send would call it. */
  function recordAlert(
    svc: NotificationsService,
    rowId: string,
    claimedVersion: number,
    next: DeliveryState,
  ) {
    return (
      svc as unknown as {
        record(r: string, v: number, n: DeliveryState): Promise<void>;
      }
    ).record(rowId, claimedVersion, next);
  }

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
    return { ...u, co, job, matchId, s };
  }
  type Applied = Awaited<ReturnType<typeof appliedMatch>>;

  /** The SENDING record a claim writes, as the alert code writes it. */
  const sending = (updatedAt: Date): DeliveryState => ({
    status: 'SENDING',
    attempts: 0,
    version: 2,
    updatedAt: updatedAt.toISOString(),
    channel: 'telegram',
  });

  /** An alert row of the match. A SENDING row is version 2, claimed at `updatedAt`. */
  async function alertRow(
    t: { userId: string; matchId: string; job: string },
    status: DeliveryStatus | 'LEGACY' | 'MALFORMED',
    updatedAt = new Date(),
  ): Promise<string> {
    const delivery =
      status === 'SENDING'
        ? sending(updatedAt)
        : {
            status,
            attempts: status === 'QUEUED' ? 0 : 1,
            version: 3,
            updatedAt: updatedAt.toISOString(),
            channel: 'telegram',
          };
    const payload: Record<string, unknown> = {
      matchId: t.matchId,
      jobId: t.job,
      text: 'fictional alert',
    };
    if (status === 'MALFORMED') {
      payload.delivery = { status: 'BOGUS' };
      malformedOnPurpose = true;
    } else if (status !== 'LEGACY') payload.delivery = delivery;
    const row = await db.notification.create({
      data: {
        userId: t.userId,
        type: 'NEW_MATCHES',
        payload: payload as never,
      },
      select: { id: true },
    });
    return row.id;
  }

  /** A profile save, fresh scores, then a decision on the new revision. */
  async function reDecide(
    t: Applied,
    score: number,
    mode: 'evaluate' | 'redecide' = 'evaluate',
  ) {
    await profileSave(db, t.versionId);
    const rev = await revisionOf(db, t.versionId);
    await store(t, t.job, rev, score);
    const d = await t.s.opportunity.decideMatch(t.matchId, {
      mode,
      profileRevision: rev,
    });
    expect(d.written).toBe(true);
  }

  /** A profile save, then the role gate decides SKIP or NEEDS_REVIEW with `reason`. */
  async function gate(
    t: Applied,
    verdict: 'SKIP' | 'NEEDS_REVIEW',
    reason: string,
  ) {
    await profileSave(db, t.versionId);
    const g = await writeGateDecision(db, {
      userId: t.userId,
      jobId: t.job,
      resumeVersionId: t.versionId,
      profileRevision: await revisionOf(db, t.versionId),
      verdict,
      code: verdict === 'SKIP' ? 'NOT_DEVELOPMENT' : 'TARGET_ROLE_UNCLEAR',
      reason,
      decidedAt: new Date(),
    });
    expect(g).toMatchObject({ written: true });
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

  /** The one correction there is. */
  async function theCorrection() {
    const all = await corrections();
    expect(all).toHaveLength(1);
    return all[0];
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

  async function coverage() {
    return (
      await db.alertCorrectionCoverage.findMany({
        select: { alertRowId: true, messageRowId: true },
      })
    ).sort((a, b) => a.alertRowId.localeCompare(b.alertRowId));
  }

  /** APPLY, a SENT alert A, then CONSIDER: one correction covering A. */
  async function corrected() {
    const t = await appliedMatch();
    const a = await alertRow(t, 'SENT');
    await reDecide(t, CONSIDER_SCORE);
    const c = await theCorrection();
    expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c.id }]);
    return { t, a, c: c.id };
  }

  describe('sending', () => {
    it('SENT alert, then CONSIDER: after the settle delay one plain correction is sent; payload.sent and payload.text are what Telegram took (K32); the coverage stays', async () => {
      const { t, a, c } = await corrected();
      const telegram = new FakeTelegram();

      expect(await service(telegram).sendDueCorrections(at(31))).toBe(1);

      expect(telegram.texts).toHaveLength(1);
      const text = telegram.texts[0];
      expect(text).toContain('⚠️ <b>Update: no longer an APPLY</b>');
      expect(text).toContain('<b>Backend Engineer a</b>');
      expect(text).toContain('is now <b>🤔 CONSIDER</b>.');
      expect(text).toContain(`Details: ${DASHBOARD}/jobs/${t.job}`);
      const p = await payloadOf(c);
      expect(p.text).toBe(text);
      const m = await db.jobMatch.findUniqueOrThrow({
        where: { id: t.matchId },
        select: { verdict: true, verdictCode: true, verdictReason: true },
      });
      expect(p.sent).toEqual({
        verdict: 'CONSIDER',
        code: m.verdictCode,
        reason: m.verdictReason,
        wording: 'plain',
      });
      expect(p.delivery).toMatchObject({
        status: 'SENT',
        attempts: 1,
        channel: 'telegram',
      });
      expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c }]);

      // Delivered at most once: later passes send nothing.
      await service(telegram).sendDueCorrections(at(60));
      await service(telegram).sendDueCorrections(at(600));
      expect(telegram.attempts).toBe(1);
    });

    it('K29: the settle delay: not sent at 29 minutes, sent at 31', async () => {
      const { c } = await corrected();
      const telegram = new FakeTelegram();
      const before = await payloadOf(c);

      expect(await service(telegram).sendDueCorrections(at(29))).toBe(0);
      expect(await payloadOf(c)).toEqual(before);
      expect(await service(telegram).sendDueCorrections(at(31))).toBe(1);
      expect(telegram.texts).toHaveLength(1);
    });

    it.each([
      ['UNKNOWN', 'if-you-saw'],
      ['MALFORMED', 'if-you-saw'],
      ['LEGACY', 'plain'],
    ] as const)(
      'K4 and the S1 review: a covered %s alert is sent with the %s wording',
      async (status, wording) => {
        const t = await appliedMatch();
        await alertRow(t, status);
        await reDecide(t, CONSIDER_SCORE);
        const c = await theCorrection();
        const telegram = new FakeTelegram();

        await service(telegram).sendDueCorrections(at(31));

        expect(telegram.texts).toHaveLength(1);
        expect(telegram.texts[0]).toContain(
          wording === 'plain'
            ? 'Update: no longer an APPLY'
            : 'If you saw our earlier alert telling you to apply for this job: it no longer holds.',
        );
        expect((await payloadOf(c.id)).sent).toMatchObject({ wording });
      },
    );

    it('A SENT and B UNKNOWN: one correction covering both, plain wording', async () => {
      const t = await appliedMatch();
      await alertRow(t, 'SENT');
      await alertRow(t, 'UNKNOWN');
      await reDecide(t, CONSIDER_SCORE);
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(telegram.texts).toHaveLength(1);
      expect(telegram.texts[0]).toContain('Update: no longer an APPLY');
      expect(await coverage()).toHaveLength(2);
    });

    it('A SENT, then a re-notify B QUEUED, then CONSIDER: the correction covers A only, and B is never sent', async () => {
      const t = await appliedMatch();
      const a = await alertRow(t, 'SENT');
      await alertRow(t, 'QUEUED');
      await reDecide(t, CONSIDER_SCORE);
      const c = await theCorrection();
      const telegram = new FakeTelegram();
      const svc = service(telegram);

      await svc.retryUndelivered();
      await svc.sendDueCorrections(at(31));

      expect(telegram.texts).toHaveLength(1);
      expect(telegram.texts[0]).toContain('Update: no longer an APPLY');
      expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c.id }]);
    });
  });

  describe('K5: the verdict at send time', () => {
    it.each([
      ['SKIP', 'Fictional: not a development role', '❌ SKIP'],
      ['NEEDS_REVIEW', 'Fictional: the role is unclear', '🔎 NEEDS REVIEW'],
    ] as const)(
      'still %s: eligible and sent, with that verdict and its reason',
      async (verdict, reason, label) => {
        const t = await appliedMatch();
        await alertRow(t, 'SENT');
        await gate(t, verdict, reason);
        const c = await theCorrection();
        const telegram = new FakeTelegram();

        await service(telegram).sendDueCorrections(at(31));

        expect(telegram.texts).toHaveLength(1);
        expect(telegram.texts[0]).toContain(`is now <b>${label}</b>.`);
        expect(telegram.texts[0]).toContain(`• ${reason}`);
        expect((await deliveryOf(c.id)).status).toBe('SENT');
      },
    );

    it("back to APPLY inside the settle delay: FAILED 'superseded: APPLY again', coverage released, nothing sent", async () => {
      const { t, c } = await corrected();
      await reDecide(t, APPLY_SCORE);
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(await deliveryOf(c)).toMatchObject({
        status: 'FAILED',
        lastError: 'superseded: APPLY again',
      });
      expect(await coverage()).toEqual([]);
      expect(telegram.attempts).toBe(0);
    });

    it("the match row deleted: FAILED 'match no longer exists', coverage released, nothing sent", async () => {
      const { t, c } = await corrected();
      await db.jobMatch.delete({ where: { id: t.matchId } });
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(await deliveryOf(c)).toMatchObject({
        status: 'FAILED',
        lastError: 'match no longer exists',
      });
      expect(await coverage()).toEqual([]);
      expect(telegram.attempts).toBe(0);
    });

    it("K32: a match with no verdict (written by the test): FAILED 'match has no verdict', coverage released, nothing sent", async () => {
      const { t, c } = await corrected();
      await db.jobMatch.update({
        where: { id: t.matchId },
        data: { verdict: null },
      });
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(await deliveryOf(c)).toMatchObject({
        status: 'FAILED',
        lastError: 'match has no verdict',
      });
      expect(await coverage()).toEqual([]);
      expect(telegram.attempts).toBe(0);
    });
  });

  describe('K8: Telegram outcomes', () => {
    it('a 5xx ends UNKNOWN: the coverage stays and no later pass sends it', async () => {
      const { a, c } = await corrected();
      const telegram = new FakeTelegram();
      telegram.plan({ fail: 'server' });

      await service(telegram).sendDueCorrections(at(31));
      await service(telegram).sendDueCorrections(at(120));

      expect(await deliveryOf(c)).toMatchObject({
        status: 'UNKNOWN',
        attempts: 1,
      });
      expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c }]);
      expect(telegram.attempts).toBe(1);
      expect(telegram.texts).toEqual([]);
    });

    it('a 429 ends RETRY, and the next due pass sends it', async () => {
      const { c } = await corrected();
      const telegram = new FakeTelegram();
      telegram.plan({ fail: 'rate-limited', retryAfterSec: 30 });

      await service(telegram).sendDueCorrections(at(31));
      const retry = await deliveryOf(c);
      expect(retry).toMatchObject({ status: 'RETRY', attempts: 1 });
      expect(retry.nextAttemptAt).toBeDefined();

      await service(telegram).sendDueCorrections(at(31.25)); // 15 s later: not due yet
      expect(telegram.attempts).toBe(1);
      await service(telegram).sendDueCorrections(at(32));
      expect(await deliveryOf(c)).toMatchObject({
        status: 'SENT',
        attempts: 2,
      });
      expect(telegram.texts).toHaveLength(1);
    });

    it('a 400 ends FAILED, with the coverage released in the same transaction', async () => {
      const { c } = await corrected();
      const telegram = new FakeTelegram();
      telegram.plan({ fail: 'rejected' });

      await service(telegram).sendDueCorrections(at(31));

      expect(await deliveryOf(c)).toMatchObject({ status: 'FAILED' });
      expect(await coverage()).toEqual([]);
    });
  });

  describe('K12: the alert was SENDING when the verdict changed', () => {
    /** A SENDING alert claimed `claimedAt` minutes from now, then CONSIDER. */
    async function inFlight(claimedAt = 30) {
      const t = await appliedMatch();
      const a = await alertRow(t, 'SENDING', at(claimedAt)());
      await reDecide(t, CONSIDER_SCORE);
      const c = await theCorrection();
      expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c.id }]);
      return { t, a, c: c.id };
    }

    it('while it is still SENDING, a QUEUED correction is left exactly as it was', async () => {
      const { c } = await inFlight();
      const before = await payloadOf(c);
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(await payloadOf(c)).toEqual(before);
      expect(telegram.attempts).toBe(0);
    });

    it('while it is still SENDING, a RETRY correction keeps its state, attempts, nextAttemptAt and version', async () => {
      const { c } = await inFlight();
      const p = await payloadOf(c);
      const retry: DeliveryState = {
        status: 'RETRY',
        attempts: 2,
        version: 4,
        updatedAt: new Date().toISOString(),
        nextAttemptAt: at(10)().toISOString(),
        lastError: 'simulated rate-limited',
        channel: 'telegram',
      };
      await db.notification.update({
        where: { id: c },
        data: { payload: { ...p, delivery: retry } as never },
      });
      const before = await payloadOf(c);

      await service(new FakeTelegram()).sendDueCorrections(at(31));

      expect(await payloadOf(c)).toEqual(before);
    });

    it.each([
      ['not-sent', 'RETRY'],
      ['rejected', 'FAILED'],
    ] as const)(
      "the alert's send then ends %s (%s): the correction ends FAILED 'alert never arrived', coverage released, nothing sent",
      async (failure, status) => {
        const { a, c } = await inFlight();
        const svc = service(new FakeTelegram());
        await recordAlert(
          svc,
          a,
          2,
          afterSend(
            sending(at(30)()),
            { ok: false, failure, error: 'simulated' },
            at(30)(),
          ),
        );
        expect((await deliveryOf(a)).status).toBe(status);
        const telegram = new FakeTelegram();

        await service(telegram).sendDueCorrections(at(31));

        expect(await deliveryOf(c)).toMatchObject({
          status: 'FAILED',
          lastError: 'alert never arrived',
        });
        expect(await coverage()).toEqual([]);
        expect(telegram.attempts).toBe(0);
      },
    );

    it.each<[SendOutcome, string]>([
      [{ ok: true }, 'Update: no longer an APPLY'],
      [
        { ok: false, failure: 'ambiguous', error: 'simulated' },
        'If you saw our earlier alert',
      ],
    ])(
      "the alert's send then ends %j: the correction's wording follows it",
      async (outcome, wording) => {
        const { a } = await inFlight();
        const svc = service(new FakeTelegram());
        await recordAlert(
          svc,
          a,
          2,
          afterSend(sending(at(30)()), outcome, at(30)()),
        );
        const telegram = new FakeTelegram();

        await service(telegram).sendDueCorrections(at(31));

        expect(telegram.texts).toHaveLength(1);
        expect(telegram.texts[0]).toContain(wording);
      },
    );
  });

  it('K14: a correction superseded before sending releases A, so a later CONSIDER creates a new correction covering A', async () => {
    const { t, a, c } = await corrected();
    await reDecide(t, APPLY_SCORE);
    await service(new FakeTelegram()).sendDueCorrections(at(31));
    expect((await deliveryOf(c)).status).toBe('FAILED');
    expect(await coverage()).toEqual([]);

    await reDecide(t, CONSIDER_SCORE);

    const all = await corrections();
    expect(all).toHaveLength(2);
    expect(await coverage()).toEqual([
      { alertRowId: a, messageRowId: all[1].id },
    ]);
  });

  describe('K17: the verdict changes while a real alert send is in flight', () => {
    it.each<[Step, string]>([
      ['ok', 'Update: no longer an APPLY'],
      [{ fail: 'ambiguous' }, 'If you saw our earlier alert'],
    ])(
      'the alert send ends %j: it was covered while SENDING, and the wording follows its outcome',
      async (step, wording) => {
        const t = await appliedMatch();
        const telegram = new FakeTelegram();
        const hold = deferred();
        telegram.plan({ hold: hold.promise, then: step });
        const svc = service(telegram);

        const alert = svc.maybeNotifyMatch(t.matchId);
        await until(() => telegram.attempts === 1, 'the alert send');
        const [row] = await db.notification.findMany({
          where: { payload: { path: ['matchId'], equals: t.matchId } },
          select: { id: true },
        });
        expect((await deliveryOf(row.id)).status).toBe('SENDING');

        await reDecide(t, CONSIDER_SCORE);
        const c = await theCorrection();
        expect(await coverage()).toEqual([
          { alertRowId: row.id, messageRowId: c.id },
        ]);
        hold.resolve();
        await alert;

        await svc.sendDueCorrections(at(31));

        const sentCorrections = telegram.texts.filter((x) => x.includes('⚠️'));
        expect(sentCorrections).toHaveLength(1);
        expect(sentCorrections[0]).toContain(wording);
      },
    );
  });

  it('K18: claimed, then the verdict returns to APPLY before Telegram answers: sent and recorded SENT while the match is APPLY (accepted, C3 option (a))', async () => {
    const { t, c } = await corrected();
    const telegram = new FakeTelegram();
    const hold = deferred();
    telegram.plan({ hold: hold.promise });

    const pass = service(telegram).sendDueCorrections(at(31));
    await until(() => telegram.attempts === 1, 'the correction send');
    expect((await deliveryOf(c)).status).toBe('SENDING');
    await reDecide(t, APPLY_SCORE);
    hold.resolve();
    await pass;

    expect((await matchRow(db, t.userId, t.job))?.verdict).toBe('APPLY');
    expect((await deliveryOf(c)).status).toBe('SENT');
    expect(telegram.texts).toHaveLength(1);
  });

  it('K19: fresh content: APPLY → CONSIDER (the correction) → SKIP before the send: the text gives SKIP and its reason, never CONSIDER', async () => {
    const { t, c } = await corrected();
    const createdFor = (await payloadOf(c)).createdFor as {
      verdict: string;
      reason: string | null;
    };
    expect(createdFor.verdict).toBe('CONSIDER');
    expect(createdFor.reason).toBeTruthy();
    await gate(t, 'SKIP', 'Fictional: not a development role');
    expect(await corrections()).toHaveLength(1); // CONSIDER → SKIP owes nothing new
    const telegram = new FakeTelegram();

    await service(telegram).sendDueCorrections(at(31));

    const text = telegram.texts[0];
    expect(text).toContain('is now <b>❌ SKIP</b>.');
    expect(text).toContain('• Fictional: not a development role');
    expect(text).not.toContain('CONSIDER');
    for (const line of createdFor.reason!.split('\n'))
      expect(text).not.toContain(line);
    expect((await payloadOf(c)).sent).toMatchObject({ verdict: 'SKIP' });
  });

  describe('K22: a dead alert send, and its late outcome (A1)', () => {
    /** A SENDING alert claimed now; the pass runs 31 minutes later, when it is long dead. */
    async function dead() {
      const t = await appliedMatch();
      const claimedAt = new Date();
      const a = await alertRow(t, 'SENDING', claimedAt);
      await reDecide(t, CONSIDER_SCORE);
      const c = await theCorrection();
      return { t, a, c: c.id, claimedAt };
    }

    it('settled: the pass marks it UNKNOWN and sends the correction once, with the "if you saw" wording', async () => {
      const { a, c } = await dead();
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(await deliveryOf(a)).toMatchObject({
        status: 'UNKNOWN',
        version: 3,
        lastError: 'the attempt stopped before its outcome was recorded',
      });
      expect(telegram.texts).toHaveLength(1);
      expect(telegram.texts[0]).toContain('If you saw our earlier alert');
      expect((await deliveryOf(c)).status).toBe('SENT');
    });

    it.each<[SendOutcome, DeliveryStatus]>([
      [{ ok: false, failure: 'not-sent', error: 'late' }, 'UNKNOWN'],
      [{ ok: false, failure: 'rejected', error: 'late' }, 'UNKNOWN'],
      [{ ok: false, failure: 'server', error: 'late' }, 'UNKNOWN'],
      [{ ok: true }, 'SENT'],
    ])(
      'its late outcome %j after the settlement leaves the alert %s; the coverage is unchanged and nothing more is sent or created',
      async (outcome, status) => {
        const { a, c, claimedAt } = await dead();
        const telegram = new FakeTelegram();
        const svc = service(telegram);
        await svc.sendDueCorrections(at(31));
        expect((await deliveryOf(a)).status).toBe('UNKNOWN');

        await recordAlert(
          svc,
          a,
          2,
          afterSend(sending(claimedAt), outcome, new Date()),
        );

        expect((await deliveryOf(a)).status).toBe(status);
        expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c }]);
        await svc.sendDueCorrections(at(120));
        expect(telegram.attempts).toBe(1);
        expect(await corrections()).toHaveLength(1);
      },
    );

    it("its outcome lands between the pass's read and its write: the settlement is not written, the correction waits, and the next pass judges that outcome", async () => {
      const { a, c, claimedAt } = await dead();
      const telegram = new FakeTelegram();
      const svc = service(telegram);
      let landed = false;
      correctionTestHooks.afterClaimRead = async () => {
        if (landed) return;
        landed = true;
        await recordAlert(
          svc,
          a,
          2,
          afterSend(
            sending(claimedAt),
            { ok: false, failure: 'not-sent', error: 'late' },
            new Date(),
          ),
        );
      };
      const before = await payloadOf(c);

      await svc.sendDueCorrections(at(31));

      expect(landed).toBe(true);
      expect((await deliveryOf(a)).status).toBe('RETRY'); // the recorded outcome stands
      expect(await payloadOf(c)).toEqual(before); // the correction waited

      await svc.sendDueCorrections(at(32));

      expect(await deliveryOf(c)).toMatchObject({
        status: 'FAILED',
        lastError: 'alert never arrived',
      });
      expect(await coverage()).toEqual([]);
      expect(telegram.attempts).toBe(0);
    });
  });

  describe('K23: a correction left SENDING, and its late outcome (A2, A6)', () => {
    it('after a crash between its claim and the send, the first pass after 5 minutes marks it UNKNOWN; never re-sent, coverage kept', async () => {
      const { a, c } = await corrected();
      const telegram = new FakeTelegram();
      correctionTestHooks.beforeSend = () =>
        Promise.reject(new Error('simulated crash before the send'));

      await service(telegram).sendDueCorrections(at(31));
      expect((await deliveryOf(c)).status).toBe('SENDING');
      delete correctionTestHooks.beforeSend;

      await service(telegram).sendDueCorrections(at(34)); // 3 min: may still be live
      expect((await deliveryOf(c)).status).toBe('SENDING');
      await service(telegram).sendDueCorrections(at(37));
      expect(await deliveryOf(c)).toMatchObject({
        status: 'UNKNOWN',
        lastError: 'the attempt stopped before its outcome was recorded',
      });
      await service(telegram).sendDueCorrections(at(300));
      expect(telegram.attempts).toBe(0);
      expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c }]);
    });

    it.each<[Step, DeliveryStatus]>([
      [{ fail: 'rejected' }, 'UNKNOWN'],
      ['ok', 'SENT'],
    ])(
      'the send returns %j after a second pass marked it UNKNOWN: the record ends %s and the coverage stays',
      async (step, status) => {
        const { a, c } = await corrected();
        const telegram = new FakeTelegram();
        const hold = deferred();
        telegram.plan({ hold: hold.promise, then: step });

        const first = service(telegram).sendDueCorrections(at(31));
        await until(() => telegram.attempts === 1, 'the correction send');
        await service(telegram, db2).sendDueCorrections(at(37));
        expect((await deliveryOf(c)).status).toBe('UNKNOWN');
        hold.resolve();
        await first;

        expect((await deliveryOf(c)).status).toBe(status);
        expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c }]);
      },
    );
  });

  describe('K7: crash points (5.3)', () => {
    it.each([
      ['after Telegram accepted it, before the outcome write', 'beforeOutcome'],
      ['the outcome write fails every time', 'inOutcomeWrite'],
    ] as const)(
      '%s: it stays SENDING, then becomes UNKNOWN; sent once, never again; coverage kept',
      async (_, hook) => {
        const { a, c } = await corrected();
        const telegram = new FakeTelegram();
        correctionTestHooks[hook] = () =>
          Promise.reject(new Error('simulated crash'));

        await service(telegram).sendDueCorrections(at(31));
        expect(telegram.texts).toHaveLength(1);
        expect((await deliveryOf(c)).status).toBe('SENDING');
        delete correctionTestHooks[hook];

        await service(telegram).sendDueCorrections(at(37));
        await service(telegram).sendDueCorrections(at(300));
        expect((await deliveryOf(c)).status).toBe('UNKNOWN');
        expect(telegram.attempts).toBe(1);
        expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c }]);
      },
    );

    it('during a FAILED-and-release transaction before the send: rolled back, still QUEUED with its coverage; the next pass decides again', async () => {
      const { t, a, c } = await corrected();
      await reDecide(t, APPLY_SCORE);
      correctionTestHooks.beforeRelease = () =>
        Promise.reject(new Error('simulated crash'));
      const before = await payloadOf(c);

      await service(new FakeTelegram()).sendDueCorrections(at(31));
      expect(await payloadOf(c)).toEqual(before);
      expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c }]);
      delete correctionTestHooks.beforeRelease;

      await service(new FakeTelegram()).sendDueCorrections(at(32));
      expect((await deliveryOf(c)).status).toBe('FAILED');
      expect(await coverage()).toEqual([]);
    });

    it('during a FAILED outcome and its release after the send (a 400), between the two writes: rolled back, still SENDING with its coverage; later UNKNOWN; never re-sent', async () => {
      const { a, c } = await corrected();
      const telegram = new FakeTelegram();
      telegram.plan({ fail: 'rejected' });
      correctionTestHooks.beforeRelease = () =>
        Promise.reject(new Error('simulated crash'));

      await service(telegram).sendDueCorrections(at(31));
      expect((await deliveryOf(c)).status).toBe('SENDING');
      expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c }]);
      delete correctionTestHooks.beforeRelease;

      await service(telegram).sendDueCorrections(at(37));
      await service(telegram).sendDueCorrections(at(300));
      expect((await deliveryOf(c)).status).toBe('UNKNOWN');
      expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c }]);
      expect(telegram.attempts).toBe(1);
    });
  });

  it("K24: a correction 49 h old ends FAILED 'expired', its coverage released, nothing sent", async () => {
    const { c } = await corrected();
    await db.notification.update({
      where: { id: c },
      data: { createdAt: new Date(Date.now() - 49 * 3_600_000) },
    });
    const telegram = new FakeTelegram();

    await service(telegram).sendDueCorrections(at(31));

    expect(await deliveryOf(c)).toMatchObject({
      status: 'FAILED',
      lastError: 'expired',
    });
    expect(await coverage()).toEqual([]);
    expect(telegram.attempts).toBe(0);
  });

  it('K25: no Telegram configured: recorded SENT in-app with payload.sent and payload.text; nothing sent; coverage stays', async () => {
    const { a, c } = await corrected();
    const telegram = new FakeTelegram();
    telegram.configured = false;

    expect(await service(telegram).sendDueCorrections(at(31))).toBe(0);

    const p = await payloadOf(c);
    expect(p.delivery).toMatchObject({ status: 'SENT', channel: 'in-app' });
    expect(p.sent).toMatchObject({ verdict: 'CONSIDER', wording: 'plain' });
    expect(p.text).toContain('Update: no longer an APPLY');
    expect(telegram.attempts).toBe(0);
    expect(await coverage()).toEqual([{ alertRowId: a, messageRowId: c }]);
  });

  it.each([
    ['APPLIED', 'FAILED'],
    ['SAVED', 'SENT'],
  ] as const)(
    'K26: an application %s: the correction ends %s',
    async (status, outcome) => {
      const { t, c } = await corrected();
      await db.application.create({
        data: { userId: t.userId, jobId: t.job, status },
      });
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      const d = await deliveryOf(c);
      expect(d.status).toBe(outcome);
      if (outcome === 'FAILED') {
        expect(d.lastError).toBe('already acted on');
        expect(await coverage()).toEqual([]);
        expect(telegram.attempts).toBe(0);
      } else {
        expect(telegram.texts).toHaveLength(1);
      }
    },
  );

  it('K27: while Telegram is held, nothing is written and nothing is sent; after the restart it is sent', async () => {
    const { c } = await corrected();
    const telegram = new FakeTelegram();
    telegram.held = 'Telegram refused the bot configuration (simulated)';
    const before = await payloadOf(c);

    await service(telegram).sendDueCorrections(at(31));
    expect(await payloadOf(c)).toEqual(before);
    expect(telegram.attempts).toBe(0);

    telegram.held = null; // the restart with a corrected token
    await service(telegram).sendDueCorrections(at(32));
    expect(telegram.texts).toHaveLength(1);
  });

  it('K28: a malformed correction record is never sent and never written; one warning', async () => {
    malformedOnPurpose = true;
    const t = await appliedMatch();
    const payload = {
      kind: CORRECTION_KIND,
      correctsMatchId: t.matchId,
      jobId: t.job,
      delivery: { status: 'BOGUS' },
    };
    const row = await db.notification.create({
      data: {
        userId: t.userId,
        type: 'NEW_MATCHES',
        payload: payload as never,
      },
      select: { id: true },
    });
    const warn = jest.spyOn(Logger.prototype, 'warn'); // the spy quietLogs() installed
    warn.mockClear();
    const telegram = new FakeTelegram();

    await service(telegram).sendDueCorrections(at(31));

    expect(await payloadOf(row.id)).toEqual(payload);
    expect(telegram.attempts).toBe(0);
    const warnings = warn.mock.calls.filter((call) =>
      String(call[0]).includes('malformed correction record'),
    );
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0][0])).toContain(row.id);
  });

  it('K30: two passes genuinely at once, on separate connections, over the same due correction: exactly one Telegram send', async () => {
    const { c } = await corrected();
    const telegram = new FakeTelegram();
    const gateOpen = deferred();
    let first: string | null = null;
    correctionTestHooks.afterClaimRead = async (id) => {
      if (first) return;
      first = id;
      await gateOpen.promise; // hold the first claim transaction, and its lock, open
    };

    const one = service(telegram, db).sendDueCorrections(at(31));
    await until(() => first === c, 'the first claim');
    const two = service(telegram, db2).sendDueCorrections(at(31));
    // The second selected the same row, and now waits for the per-alert lock.
    await waitForLockWait(db, 'pg_advisory_xact_lock');
    gateOpen.resolve();
    const sent = await Promise.all([one, two]);

    expect(sent.sort()).toEqual([0, 1]);
    expect(telegram.attempts).toBe(1);
    expect(telegram.texts).toHaveLength(1);
    expect((await deliveryOf(c)).status).toBe('SENT');
  });

  describe('review of 1 Dec: malformed records, JSON null and the session time zone', () => {
    /** Clears the warn spy quietLogs() installed; returns a reader of the malformed warnings. */
    function watchWarnings() {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      warn.mockClear();
      return () =>
        warn.mock.calls
          .map((call) => String(call[0]))
          .filter((m) => m.includes('malformed correction record'));
    }

    it.each<[string, (t: Applied) => Record<string, unknown>]>([
      [
        'no delivery record',
        (t) => ({
          kind: CORRECTION_KIND,
          correctsMatchId: t.matchId,
          jobId: t.job,
        }),
      ],
      [
        'no correctsMatchId',
        (t) => ({
          kind: CORRECTION_KIND,
          jobId: t.job,
          delivery: {
            status: 'QUEUED',
            attempts: 0,
            version: 1,
            updatedAt: new Date().toISOString(),
          },
        }),
      ],
    ])(
      'a correction with %s is named in the one warning, and never sent or written',
      async (problem, make) => {
        const t = await appliedMatch();
        const payload = make(t);
        const row = await db.notification.create({
          data: {
            userId: t.userId,
            type: 'NEW_MATCHES',
            payload: payload as never,
          },
          select: { id: true },
        });
        const warnings = watchWarnings();
        const telegram = new FakeTelegram();

        await service(telegram).sendDueCorrections(at(31));

        expect(await payloadOf(row.id)).toEqual(payload);
        expect(telegram.attempts).toBe(0);
        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]).toContain(`notification ${row.id}: ${problem}`);
      },
    );

    it.each(['nextAttemptAt', 'lastError', 'channel'])(
      'an explicit JSON null in %s is malformed to the query itself, as to parseDelivery(): a SENT record holding one is named in the warning and never sent again',
      async (field) => {
        malformedOnPurpose = true;
        const { c } = await corrected();
        const telegram = new FakeTelegram();
        await service(telegram).sendDueCorrections(at(31));
        expect((await deliveryOf(c)).status).toBe('SENT');
        await db.$executeRaw`
          UPDATE notifications
          SET payload = jsonb_set(payload, ARRAY['delivery', ${field}::text], 'null'::jsonb)
          WHERE id = ${c}`;
        const stored = await payloadOf(c);
        expect(stored.delivery).toMatchObject({ [field]: null });
        expect(parseDelivery(stored).ok).toBe(false);
        const warnings = watchWarnings();

        // A SENT record is never due or stale: only the query's malformed test can select it.
        await service(telegram).sendDueCorrections(at(60));

        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]).toContain(`notification ${c}: `);
        expect(warnings()[0]).toContain(`${field} null`);
        expect(await payloadOf(c)).toEqual(stored);
        expect(telegram.attempts).toBe(1);
      },
    );

    it('the session time zone does not move due times: on a UTC+14 session, a QUEUED correction with no nextAttemptAt is due at once, from its createdAt', async () => {
      const tz = await openDb('Pacific/Kiritimati');
      try {
        const [{ zone }] = await tz.$queryRaw<{ zone: string }[]>`
          SELECT current_setting('TimeZone') AS zone`;
        expect(zone).toBe('Pacific/Kiritimati');
        const { c } = await corrected();
        // With no nextAttemptAt, the text the query makes of createdAt decides when it is due.
        await db.$executeRaw`
          UPDATE notifications SET payload = payload #- '{delivery,nextAttemptAt}'
          WHERE id = ${c}`;
        expect(parseDelivery(await payloadOf(c)).ok).toBe(true);
        const telegram = new FakeTelegram();

        expect(await service(telegram, tz).sendDueCorrections(at(0))).toBe(1);
        expect(telegram.texts).toHaveLength(1);
      } finally {
        await tz.$disconnect();
      }
    });

    it('the settle delay holds on a UTC+14 session too: not sent at 29 minutes, sent at 31', async () => {
      const tz = await openDb('Pacific/Kiritimati');
      try {
        const { c } = await corrected();
        const telegram = new FakeTelegram();

        expect(await service(telegram, tz).sendDueCorrections(at(29))).toBe(0);
        expect(await service(telegram, tz).sendDueCorrections(at(31))).toBe(1);
        expect((await deliveryOf(c)).status).toBe('SENT');
      } finally {
        await tz.$disconnect();
      }
    });

    it('a correction naming a match id that never existed ends FAILED "match no longer exists" in one pass, with no error logged', async () => {
      const t = await appliedMatch();
      const row = await db.notification.create({
        data: {
          userId: t.userId,
          type: 'NEW_MATCHES',
          payload: {
            kind: CORRECTION_KIND,
            correctsMatchId: 'not-a-match-id',
            jobId: t.job,
            delivery: {
              status: 'QUEUED',
              attempts: 0,
              version: 1,
              updatedAt: new Date().toISOString(),
            },
          } as never,
        },
        select: { id: true },
      });
      const error = jest.spyOn(Logger.prototype, 'error'); // the spy quietLogs() installed
      error.mockClear();
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));
      await service(telegram).sendDueCorrections(at(60));

      expect(await deliveryOf(row.id)).toMatchObject({
        status: 'FAILED',
        lastError: 'match no longer exists',
        version: 2,
      });
      expect(error).not.toHaveBeenCalled();
      expect(telegram.attempts).toBe(0);
    });
  });
});
