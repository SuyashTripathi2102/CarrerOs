import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  DB_URL,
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
import { writeGateDecision, writeScores } from '../matching/match-writes';
import {
  afterSend,
  parseDelivery,
  type DeliveryState,
  type DeliveryStatus,
} from './alert-delivery';
import {
  CORRECTION_KIND,
  CORRECTION_SUMMARY_KIND,
  correctionTestHooks,
} from './alert-corrections';
import { TelegramSendError, type TelegramFailure } from './channels';
import { NotificationsService } from './notifications.service';

/**
 * Option 2, slice S3 (design revision 7.2, approved 2 Dec 2026), on a real Postgres:
 * summaries (5.5). K10, K15, K19's summary case and K34–K43; K44 is in
 * alert-correction-summaries.spec.ts. No AI; a fake Telegram records what it is given and can
 * fail or hold a send. Time is moved with the pass's clock: a correction is due 30 minutes
 * after it is created. Every name is fictional. Needs BRIEF_INT_DATABASE_URL (a throwaway
 * database marked careeros.throwaway).
 */
const describeDb = DB_URL ? describe : describe.skip;

/** In these fixtures, a stored score of 92 decides APPLY and 40 decides CONSIDER. */
const APPLY_SCORE = 92;
const CONSIDER_SCORE = 40;
const DASHBOARD = 'https://dashboard.example.com';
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

type AlertSpec = { status: DeliveryStatus; updatedAt?: Date };

describeDb('Option 2 S3: summaries (real Postgres)', () => {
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
            DASHBOARD_URL: DASHBOARD,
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

  /** The individual path alone, for one correction (private). */
  function sendOne(
    svc: NotificationsService,
    rowId: string,
    matchId: string,
    version: number,
    clock: () => Date,
  ) {
    return (
      svc as unknown as {
        sendCorrection(
          r: string,
          m: string,
          v: number,
          c: () => Date,
        ): Promise<boolean>;
      }
    ).sendCorrection(rowId, matchId, version, clock);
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

  /** The SENDING record a claim writes, as the alert code writes it. */
  const sending = (updatedAt: Date): DeliveryState => ({
    status: 'SENDING',
    attempts: 0,
    version: 2,
    updatedAt: updatedAt.toISOString(),
    channel: 'telegram',
  });

  async function alertRow(
    userId: string,
    matchId: string,
    job: string,
    spec: AlertSpec,
  ): Promise<string> {
    const updatedAt = spec.updatedAt ?? new Date();
    const delivery =
      spec.status === 'SENDING'
        ? sending(updatedAt)
        : {
            status: spec.status,
            attempts: spec.status === 'QUEUED' ? 0 : 1,
            version: 3,
            updatedAt: updatedAt.toISOString(),
            channel: 'telegram',
          };
    const row = await db.notification.create({
      data: {
        userId,
        type: 'NEW_MATCHES',
        payload: {
          matchId,
          jobId: job,
          text: 'fictional alert',
          delivery,
        } as never,
      },
      select: { id: true },
    });
    return row.id;
  }

  type Flipped = Awaited<ReturnType<typeof flips>>;

  /**
   * A user whose `n` alerted APPLY matches all change to CONSIDER in one re-decision (one
   * profile save, then a decision per match): `n` corrections, created in match order.
   */
  async function flips(
    n: number,
    alert: (i: number) => AlertSpec = () => ({ status: 'SENT' }),
  ) {
    const tag = `u${++seq}`;
    const u = await seedUser(db, { email: `${tag}@example.invalid` });
    const co = await seedCompany(db);
    const s = services(db, null);
    const matches: { matchId: string; job: string; alert: string }[] = [];
    for (let i = 0; i < n; i++) {
      const job = await seedJob(db, co, `${tag}-${i}`);
      const matchId = await store(u, job, 1, APPLY_SCORE);
      const d = await s.opportunity.decideMatch(matchId, {
        mode: 'evaluate',
        profileRevision: 1,
      });
      expect(d.written).toBe(true);
      matches.push({
        matchId,
        job,
        alert: await alertRow(u.userId, matchId, job, alert(i)),
      });
    }
    await profileSave(db, u.versionId);
    const rev = await revisionOf(db, u.versionId);
    for (const m of matches) {
      await store(u, m.job, rev, CONSIDER_SCORE);
      const d = await s.opportunity.decideMatch(m.matchId, {
        mode: 'evaluate',
        profileRevision: rev,
      });
      expect(d.written).toBe(true);
    }
    const corrections = await rowsOf(CORRECTION_KIND, u.userId);
    expect(corrections).toHaveLength(n);
    return { ...u, tag, s, matches, corrections };
  }

  /** A profile save, fresh scores for one match, then its decision on the new revision. */
  async function reDecide(t: Flipped, i: number, score: number) {
    await profileSave(db, t.versionId);
    const rev = await revisionOf(db, t.versionId);
    await store(t, t.matches[i].job, rev, score);
    const d = await t.s.opportunity.decideMatch(t.matches[i].matchId, {
      mode: 'evaluate',
      profileRevision: rev,
    });
    expect(d.written).toBe(true);
  }

  /** A profile save, then the role gate decides SKIP for one match. */
  async function gateSkip(
    t: Flipped,
    i: number,
    reason: string,
    on: PrismaClient = db,
  ) {
    await profileSave(db, t.versionId);
    const g = await writeGateDecision(on, {
      userId: t.userId,
      jobId: t.matches[i].job,
      resumeVersionId: t.versionId,
      profileRevision: await revisionOf(db, t.versionId),
      verdict: 'SKIP',
      code: 'NOT_DEVELOPMENT',
      reason,
      decidedAt: new Date(),
    });
    expect(g).toMatchObject({ written: true });
  }

  async function rowsOf(kind: string, userId?: string) {
    const rows = await db.notification.findMany({
      where: {
        payload: { path: ['kind'], equals: kind },
        ...(userId ? { userId } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, userId: true, payload: true },
    });
    return rows.map((r) => ({
      id: r.id,
      userId: r.userId,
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

  /** For each alert row, the message that covers it (null when none does). */
  async function coverageOf(alertRowIds: string[], on: PrismaClient = db) {
    const rows = await on.alertCorrectionCoverage.findMany({
      where: { alertRowId: { in: alertRowIds } },
      select: { alertRowId: true, messageRowId: true },
    });
    return alertRowIds.map(
      (a) => rows.find((r) => r.alertRowId === a)?.messageRowId ?? null,
    );
  }

  async function summaryOf(userId: string) {
    const all = await rowsOf(CORRECTION_SUMMARY_KIND, userId);
    expect(all).toHaveLength(1);
    return all[0];
  }

  /** Wait until some backend waits on the advisory lock with this key (pg_locks). */
  async function waitForAdvisory(key: string) {
    const end = Date.now() + 4000;
    for (;;) {
      const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
          AND classid::bigint = (hashtextextended(${key}, 0) >> 32) & 4294967295
          AND objid::bigint = hashtextextended(${key}, 0) & 4294967295`;
      if (Number(n) > 0) return;
      if (Date.now() > end)
        throw new Error(`no backend waited on the advisory lock ${key}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  function malformedWarnings() {
    const warn = jest.spyOn(Logger.prototype, 'warn'); // the spy quietLogs() installed
    warn.mockClear();
    return () =>
      warn.mock.calls
        .map((call) => String(call[0]))
        .filter((m) => m.includes('malformed correction record'));
  }

  /**
   * Runs `body` while `gate` holds work open, then always opens the gate and waits for every
   * piece of work in `started` (which `body` may add to), even when `body` fails. So a failing
   * test never leaves a transaction open for the next one. The work's own results are then
   * read with Promise.all, so its errors still fail the test.
   */
  async function whileHeld(
    gate: { resolve: () => void },
    started: Promise<unknown>[],
    body: () => Promise<void>,
  ) {
    try {
      await body();
    } finally {
      gate.resolve();
      await Promise.allSettled(started);
    }
    return Promise.all(started);
  }

  /** The longer timeout of a test that holds work open and waits for a lock to be seen. */
  const HOLDS = 30_000;

  it('K10: 5 alerted APPLYs change in one re-decision; one pass sends one summary listing all 5, and nothing more is ever sent', async () => {
    const t = await flips(5);
    const telegram = new FakeTelegram();

    expect(await service(telegram).sendDueCorrections(at(31))).toBe(1);

    expect(telegram.texts).toHaveLength(1);
    const text = telegram.texts[0];
    expect(text).toContain('⚠️ <b>Update: 5 jobs are no longer an APPLY</b>');
    const s = await summaryOf(t.userId);
    const p = await payloadOf(s.id);
    expect(p.text).toBe(text);
    expect(p.delivery).toMatchObject({
      status: 'SENT',
      attempts: 1,
      channel: 'telegram',
    });
    expect((p.sent as { items: unknown[] }).items).toHaveLength(5);
    for (const c of t.corrections)
      expect(await deliveryOf(c.id)).toMatchObject({
        status: 'FAILED',
        lastError: `summarised in ${s.id}`,
      });
    expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual(
      t.matches.map(() => s.id),
    );
    // Items in the order their corrections were created.
    const positions = t.matches.map((m) =>
      text.indexOf(`${DASHBOARD}/jobs/${m.job}`),
    );
    expect(positions.every((x) => x > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    await service(telegram).sendDueCorrections(at(60));
    await service(telegram).sendDueCorrections(at(600));
    expect(telegram.attempts).toBe(1);
  });

  it.each([
    [3, 3, 0],
    [4, 1, 1],
  ])(
    'K34, the threshold: %i corrections due → %i Telegram message(s), %i summary',
    async (n, messages, summaries) => {
      const t = await flips(n);
      const telegram = new FakeTelegram();

      expect(await service(telegram).sendDueCorrections(at(31))).toBe(messages);

      expect(telegram.texts).toHaveLength(messages);
      expect(await rowsOf(CORRECTION_SUMMARY_KIND, t.userId)).toHaveLength(
        summaries,
      );
    },
  );

  describe('K35: counting after the checks (B1)', () => {
    it('5 due, 2 back to APPLY: those 2 end FAILED with their coverage released, and the 3 left are sent one by one', async () => {
      const t = await flips(5);
      await reDecide(t, 0, APPLY_SCORE);
      await reDecide(t, 1, APPLY_SCORE);
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      for (const i of [0, 1])
        expect(await deliveryOf(t.corrections[i].id)).toMatchObject({
          status: 'FAILED',
          lastError: 'superseded: APPLY again',
        });
      expect(
        await coverageOf([t.matches[0].alert, t.matches[1].alert]),
      ).toEqual([null, null]);
      expect(telegram.corrections()).toHaveLength(3);
      expect(telegram.summaries()).toHaveLength(0);
      expect(await rowsOf(CORRECTION_SUMMARY_KIND)).toHaveLength(0);
    });

    it('5 due, one waiting on an alert in flight: nothing is sent in this pass; one summary of 5 follows once that alert has an outcome', async () => {
      const t = await flips(5, (i) =>
        i === 2
          ? { status: 'SENDING', updatedAt: at(30)() }
          : { status: 'SENT' },
      );
      const telegram = new FakeTelegram();
      const svc = service(telegram);
      const before = await Promise.all(
        t.corrections.map((c) => payloadOf(c.id)),
      );

      await svc.sendDueCorrections(at(31));

      expect(telegram.attempts).toBe(0);
      expect(
        await Promise.all(t.corrections.map((c) => payloadOf(c.id))),
      ).toEqual(before);
      expect(await rowsOf(CORRECTION_SUMMARY_KIND)).toHaveLength(0);

      await recordAlert(
        svc,
        t.matches[2].alert,
        2,
        afterSend(sending(at(30)()), { ok: true }, at(30)()),
      );
      await svc.sendDueCorrections(at(32));

      expect(telegram.texts).toHaveLength(1);
      expect(telegram.texts[0]).toContain('Update: 5 jobs are no longer');
    });

    it('a group that waits is held whatever its count: 4 due, 1 back to APPLY, 1 waiting: nothing sent now, the 3 left one by one in the next pass', async () => {
      const t = await flips(4, (i) =>
        i === 1
          ? { status: 'SENDING', updatedAt: at(30)() }
          : { status: 'SENT' },
      );
      await reDecide(t, 0, APPLY_SCORE);
      const telegram = new FakeTelegram();
      const svc = service(telegram);

      await svc.sendDueCorrections(at(31));

      expect(telegram.attempts).toBe(0);
      expect(await deliveryOf(t.corrections[0].id)).toMatchObject({
        status: 'FAILED',
        lastError: 'superseded: APPLY again',
      });

      await recordAlert(
        svc,
        t.matches[1].alert,
        2,
        afterSend(sending(at(30)()), { ok: true }, at(30)()),
      );
      await svc.sendDueCorrections(at(32));

      expect(telegram.corrections()).toHaveLength(3);
      expect(telegram.summaries()).toHaveLength(0);
    });
  });

  describe('K36: drops at claim time', () => {
    it('an item back to APPLY, one acted on and one past 48 h are dropped, their coverage released and recorded; the others are sent', async () => {
      const t = await flips(5);
      const telegram = new FakeTelegram();
      const svc = service(telegram);
      await formOnly(svc, at(31));
      const s = await summaryOf(t.userId);
      await reDecide(t, 0, APPLY_SCORE);
      await db.application.create({
        data: { userId: t.userId, jobId: t.matches[1].job, status: 'APPLIED' },
      });
      const p = await payloadOf(s.id);
      const items = p.items as { correctsMatchId: string; createdAt: string }[];
      for (const item of items)
        if (item.correctsMatchId === t.matches[2].matchId)
          item.createdAt = new Date(Date.now() - 49 * 3_600_000).toISOString();
      await db.notification.update({
        where: { id: s.id },
        data: { payload: p as never },
      });

      await svc.sendDueCorrections(at(31));

      expect(telegram.texts).toHaveLength(1);
      expect(telegram.texts[0]).toContain('Update: 2 jobs are no longer');
      for (const i of [3, 4])
        expect(telegram.texts[0]).toContain(`/jobs/${t.matches[i].job}`);
      for (const i of [0, 1, 2])
        expect(telegram.texts[0]).not.toContain(`/jobs/${t.matches[i].job}`);
      expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual([
        null,
        null,
        null,
        s.id,
        s.id,
      ]);
      const after = await payloadOf(s.id);
      expect(
        (after.dropped as { correctsMatchId: string; reason: string }[]).map(
          (d) => [d.correctsMatchId, d.reason],
        ),
      ).toEqual([
        [t.matches[0].matchId, 'superseded: APPLY again'],
        [t.matches[1].matchId, 'already acted on'],
        [t.matches[2].matchId, 'expired'],
      ]);
      expect((after.sent as { items: unknown[] }).items).toHaveLength(2);
    });

    it("all items dropped: FAILED 'no item left', all coverage released, nothing sent", async () => {
      const t = await flips(4);
      const telegram = new FakeTelegram();
      const svc = service(telegram);
      await formOnly(svc, at(31));
      const s = await summaryOf(t.userId);
      for (const i of [0, 1, 2, 3]) await reDecide(t, i, APPLY_SCORE);

      await svc.sendDueCorrections(at(31));

      expect(await deliveryOf(s.id)).toMatchObject({
        status: 'FAILED',
        lastError: 'no item left',
      });
      expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual([
        null,
        null,
        null,
        null,
      ]);
      expect(telegram.attempts).toBe(0);
    });
  });

  describe('K37: a dropped item never returns (B7)', () => {
    it('5 items, 2 dropped at the claim, a 429, the 2 corrected anew, the retry: only the 3 are listed again', async () => {
      const t = await flips(5);
      const telegram = new FakeTelegram();
      const svc = service(telegram);
      // 1. A summary of 5 is formed. Before its claim, 2 of its matches go back to APPLY.
      await formOnly(svc, at(31));
      const s = await summaryOf(t.userId);
      await reDecide(t, 0, APPLY_SCORE);
      await reDecide(t, 1, APPLY_SCORE);
      // 2. The claim drops those 2 and sends the other 3; Telegram answers 429.
      telegram.plan({ fail: 'rate-limited', retryAfterSec: 30 });
      await svc.sendDueCorrections(at(31));
      expect(await deliveryOf(s.id)).toMatchObject({ status: 'RETRY' });
      // 3. Those 2 matches move to CONSIDER again: S1 creates new corrections covering them.
      await reDecide(t, 0, CONSIDER_SCORE);
      await reDecide(t, 1, CONSIDER_SCORE);
      const fresh = (await rowsOf(CORRECTION_KIND, t.userId)).slice(5);
      expect(fresh).toHaveLength(2);
      const freshIds = fresh.map((c) => c.id);
      expect(
        await coverageOf([t.matches[0].alert, t.matches[1].alert]),
      ).toEqual(freshIds);

      // 4. The retry claim runs.
      await svc.sendDueCorrections(at(32));

      const summaries = telegram.summaries();
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toContain('Update: 3 jobs are no longer');
      for (const i of [0, 1])
        expect(summaries[0]).not.toContain(`/jobs/${t.matches[i].job}`);
      const after = await payloadOf(s.id);
      expect(after.delivery).toMatchObject({ status: 'SENT' });
      expect((after.sent as { items: unknown[] }).items).toHaveLength(3);
      expect(after.dropped as unknown[]).toHaveLength(2);
      // Their coverage still belongs to the new corrections, each its own message.
      expect(
        await coverageOf([t.matches[0].alert, t.matches[1].alert]),
      ).toEqual(freshIds);
      expect(telegram.corrections()).toHaveLength(2);
    });

    it('a release only ever deletes this summary rows: a planted row of another message on a dropped item alert is never touched', async () => {
      const t = await flips(4);
      const telegram = new FakeTelegram();
      const svc = service(telegram);
      await formOnly(svc, at(31));
      const s = await summaryOf(t.userId);
      // Planted: a second alert of match 0, covered by another message, named in the item.
      const other = await alertRow(
        t.userId,
        t.matches[0].matchId,
        t.matches[0].job,
        { status: 'SENT' },
      );
      const owner = await db.notification.create({
        data: {
          userId: t.userId,
          type: 'NEW_MATCHES',
          payload: {
            kind: CORRECTION_KIND,
            correctsMatchId: t.matches[0].matchId,
            jobId: t.matches[0].job,
            delivery: {
              status: 'QUEUED',
              attempts: 0,
              version: 1,
              updatedAt: new Date().toISOString(),
              nextAttemptAt: at(24 * 60)().toISOString(),
            },
          } as never,
        },
        select: { id: true },
      });
      await db.alertCorrectionCoverage.create({
        data: { alertRowId: other, messageRowId: owner.id },
      });
      const p = await payloadOf(s.id);
      for (const item of p.items as {
        correctsMatchId: string;
        alertRowIds: string[];
      }[])
        if (item.correctsMatchId === t.matches[0].matchId)
          item.alertRowIds.push(other);
      await db.notification.update({
        where: { id: s.id },
        data: { payload: p as never },
      });
      await reDecide(t, 0, APPLY_SCORE);

      await svc.sendDueCorrections(at(31));

      expect(await coverageOf([t.matches[0].alert, other])).toEqual([
        null,
        owner.id,
      ]);
      expect(telegram.summaries()[0]).toContain('Update: 3 jobs are no longer');
    });
  });

  describe('K38: summary outcomes', () => {
    it('a 5xx ends UNKNOWN: the coverage stays and no later pass sends it', async () => {
      const t = await flips(4);
      const telegram = new FakeTelegram();
      telegram.plan({ fail: 'server' });

      await service(telegram).sendDueCorrections(at(31));
      await service(telegram).sendDueCorrections(at(120));

      const s = await summaryOf(t.userId);
      expect(await deliveryOf(s.id)).toMatchObject({
        status: 'UNKNOWN',
        attempts: 1,
      });
      expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual(
        t.matches.map(() => s.id),
      );
      expect(telegram.attempts).toBe(1);
    });

    it('a 429 ends RETRY, and the next claim sends it with fresh content', async () => {
      const t = await flips(4);
      const telegram = new FakeTelegram();
      telegram.plan({ fail: 'rate-limited', retryAfterSec: 30 });

      await service(telegram).sendDueCorrections(at(31));
      const s = await summaryOf(t.userId);
      expect(await deliveryOf(s.id)).toMatchObject({ status: 'RETRY' });
      await gateSkip(t, 0, 'Fictional: not a development role');
      await service(telegram).sendDueCorrections(at(32));

      expect(await deliveryOf(s.id)).toMatchObject({
        status: 'SENT',
        attempts: 2,
      });
      expect(telegram.texts).toHaveLength(1);
      expect(telegram.texts[0]).toContain('now <b>❌ SKIP</b>');
      expect(telegram.texts[0]).toContain('Fictional: not a development role');
    });

    it('a 400 ends FAILED with all its coverage released, so a later CONSIDER creates a new correction for one of those alerts', async () => {
      const t = await flips(4);
      const telegram = new FakeTelegram();
      telegram.plan({ fail: 'rejected' });

      await service(telegram).sendDueCorrections(at(31));

      const s = await summaryOf(t.userId);
      expect(await deliveryOf(s.id)).toMatchObject({ status: 'FAILED' });
      expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual([
        null,
        null,
        null,
        null,
      ]);
      await reDecide(t, 0, APPLY_SCORE);
      await reDecide(t, 0, CONSIDER_SCORE);
      const fresh = (await rowsOf(CORRECTION_KIND, t.userId)).slice(4);
      expect(fresh).toHaveLength(1);
      expect(await coverageOf([t.matches[0].alert])).toEqual([fresh[0].id]);
    });
  });

  describe('K39: a summary left SENDING, and its late outcome (A2, A6)', () => {
    it('after a crash between its claim and the send, the first pass after 5 minutes marks it UNKNOWN; never re-sent, coverage kept', async () => {
      const t = await flips(4);
      const telegram = new FakeTelegram();
      correctionTestHooks.beforeSend = () =>
        Promise.reject(new Error('simulated crash before the send'));

      await service(telegram).sendDueCorrections(at(31));
      const s = await summaryOf(t.userId);
      expect((await deliveryOf(s.id)).status).toBe('SENDING');
      delete correctionTestHooks.beforeSend;

      await service(telegram).sendDueCorrections(at(34));
      expect((await deliveryOf(s.id)).status).toBe('SENDING');
      await service(telegram).sendDueCorrections(at(37));
      expect(await deliveryOf(s.id)).toMatchObject({
        status: 'UNKNOWN',
        lastError: 'the attempt stopped before its outcome was recorded',
      });
      await service(telegram).sendDueCorrections(at(300));
      expect(telegram.attempts).toBe(0);
      expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual(
        t.matches.map(() => s.id),
      );
    });

    it.each<[Step, DeliveryStatus]>([
      [{ fail: 'rejected' }, 'UNKNOWN'],
      ['ok', 'SENT'],
    ])(
      'the send returns %j after a second pass marked it UNKNOWN: the record ends %s and the coverage stays',
      async (step, status) => {
        const t = await flips(4);
        const telegram = new FakeTelegram();
        const hold = deferred();
        telegram.plan({ hold: hold.promise, then: step });

        const started: Promise<unknown>[] = [
          service(telegram).sendDueCorrections(at(31)),
        ];
        await whileHeld(hold, started, async () => {
          await until(() => telegram.attempts === 1, 'the summary send');
          await service(telegram, db2).sendDueCorrections(at(37));
          const s = await summaryOf(t.userId);
          expect((await deliveryOf(s.id)).status).toBe('UNKNOWN');
        });

        const s = await summaryOf(t.userId);
        expect((await deliveryOf(s.id)).status).toBe(status);
        expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual(
          t.matches.map(() => s.id),
        );
      },
      HOLDS,
    );

    it('a crash between a FAILED outcome (a 400) and its release rolls both back: still SENDING with its coverage; later UNKNOWN; never re-sent', async () => {
      const t = await flips(4);
      const telegram = new FakeTelegram();
      telegram.plan({ fail: 'rejected' });
      correctionTestHooks.beforeRelease = () =>
        Promise.reject(new Error('simulated crash'));

      await service(telegram).sendDueCorrections(at(31));
      const s = await summaryOf(t.userId);
      expect((await deliveryOf(s.id)).status).toBe('SENDING');
      expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual(
        t.matches.map(() => s.id),
      );
      delete correctionTestHooks.beforeRelease;

      await service(telegram).sendDueCorrections(at(37));
      await service(telegram).sendDueCorrections(at(300));
      expect((await deliveryOf(s.id)).status).toBe('UNKNOWN');
      expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual(
        t.matches.map(() => s.id),
      );
      expect(telegram.attempts).toBe(1);
    });
  });

  describe('K40: concurrency, on separate connections', () => {
    it(
      'two passes forming for the same user: the second waits on the per-user lock; one summary, one Telegram message',
      async () => {
        const t = await flips(5);
        const telegram = new FakeTelegram();
        const gate = deferred();
        let held = false;
        correctionTestHooks.formingLocked = async () => {
          if (held) return;
          held = true;
          await gate.promise; // the first forming transaction holds the per-user lock
        };

        const started: Promise<unknown>[] = [
          service(telegram, db).sendDueCorrections(at(31)),
        ];
        await whileHeld(gate, started, async () => {
          await until(() => held, 'the first forming');
          started.push(service(telegram, db2).sendDueCorrections(at(31)));
          await waitForAdvisory(`careeros-corrections:${t.userId}`);
        });

        expect(await rowsOf(CORRECTION_SUMMARY_KIND)).toHaveLength(1);
        expect(telegram.attempts).toBe(1);
        expect(telegram.summaries()).toHaveLength(1);
      },
      HOLDS,
    );

    it(
      'two passes claiming the same summary: the second waits on the per-user lock; one send',
      async () => {
        const t = await flips(4);
        const telegram = new FakeTelegram();
        await formOnly(service(telegram), at(31));
        const gate = deferred();
        let held = false;
        correctionTestHooks.afterSummaryClaimRead = async () => {
          if (held) return;
          held = true;
          await gate.promise;
        };

        const started: Promise<unknown>[] = [
          service(telegram, db).sendDueCorrections(at(31)),
        ];
        await whileHeld(gate, started, async () => {
          await until(() => held, 'the first claim');
          started.push(service(telegram, db2).sendDueCorrections(at(31)));
          await waitForAdvisory(`careeros-corrections:${t.userId}`);
        });

        expect(telegram.attempts).toBe(1);
        expect((await deliveryOf((await summaryOf(t.userId)).id)).status).toBe(
          'SENT',
        );
      },
      HOLDS,
    );

    it(
      "a gate write on one item's match while the claim holds its locks: the write waits on the per-alert lock, then completes; no deadlock; the correction it owes follows C1",
      async () => {
        const t = await flips(4);
        const telegram = new FakeTelegram();
        await formOnly(service(telegram), at(31));
        const s = await summaryOf(t.userId);
        await reDecide(t, 0, APPLY_SCORE);
        await profileSave(db, t.versionId); // so the gate may write over APPLY
        const gate = deferred();
        let held = false;
        correctionTestHooks.afterSummaryClaimRead = async () => {
          if (held) return;
          held = true;
          await gate.promise;
        };

        const revision = await revisionOf(db, t.versionId);
        const started: Promise<unknown>[] = [
          service(telegram, db).sendDueCorrections(at(31)),
        ];
        const [, written] = await whileHeld(gate, started, async () => {
          await until(() => held, 'the claim');
          started.push(
            writeGateDecision(db2, {
              userId: t.userId,
              jobId: t.matches[0].job,
              resumeVersionId: t.versionId,
              profileRevision: revision,
              verdict: 'SKIP',
              code: 'NOT_DEVELOPMENT',
              reason: 'Fictional: not a development role',
              decidedAt: new Date(),
            }),
          );
          await waitForAdvisory(`careeros-alert:${t.matches[0].matchId}`);
        });

        expect(written).toMatchObject({ written: true });
        // The claim read match 0 as APPLY: dropped, its coverage released.
        expect(telegram.summaries()[0]).toContain(
          'Update: 3 jobs are no longer',
        );
        const after = await payloadOf(s.id);
        expect(after.dropped as unknown[]).toHaveLength(1);
        // Then the gate turned APPLY into SKIP: one new correction covers the alert.
        const fresh = (await rowsOf(CORRECTION_KIND, t.userId)).slice(4);
        expect(fresh).toHaveLength(1);
        expect(await coverageOf([t.matches[0].alert])).toEqual([fresh[0].id]);
      },
      HOLDS,
    );
  });

  describe('K41: no Telegram, or held (B3)', () => {
    it('with no Telegram configured, no summary is formed and each correction is recorded in-app', async () => {
      const t = await flips(5);
      const telegram = new FakeTelegram();
      telegram.configured = false;

      expect(await service(telegram).sendDueCorrections(at(31))).toBe(0);

      expect(await rowsOf(CORRECTION_SUMMARY_KIND)).toHaveLength(0);
      for (const c of t.corrections)
        expect(await deliveryOf(c.id)).toMatchObject({
          status: 'SENT',
          channel: 'in-app',
        });
      expect(telegram.attempts).toBe(0);
    });

    it('while Telegram is held, nothing is formed or written; after the restart one summary is sent', async () => {
      const t = await flips(5);
      const telegram = new FakeTelegram();
      telegram.held = 'Telegram refused the bot configuration (simulated)';
      const before = await Promise.all(
        t.corrections.map((c) => payloadOf(c.id)),
      );

      await service(telegram).sendDueCorrections(at(31));

      expect(
        await Promise.all(t.corrections.map((c) => payloadOf(c.id))),
      ).toEqual(before);
      expect(await rowsOf(CORRECTION_SUMMARY_KIND)).toHaveLength(0);
      expect(telegram.attempts).toBe(0);

      telegram.held = null;
      await service(telegram).sendDueCorrections(at(32));
      expect(telegram.summaries()).toHaveLength(1);
      expect(telegram.corrections()).toHaveLength(0);
    });
  });

  describe('K42: the limits (B4)', () => {
    it('25 due for one user: a summary of 20 now and a summary of 5 in the next pass, with no individual message', async () => {
      const t = await flips(25);
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(telegram.texts).toHaveLength(1);
      expect(telegram.texts[0]).toContain('Update: 20 jobs are no longer');
      const left: DeliveryStatus[] = [];
      for (const c of t.corrections.slice(20))
        left.push((await deliveryOf(c.id)).status);
      expect(left).toEqual(['QUEUED', 'QUEUED', 'QUEUED', 'QUEUED', 'QUEUED']);

      await service(telegram).sendDueCorrections(at(41));

      expect(telegram.texts).toHaveLength(2);
      expect(telegram.texts[1]).toContain('Update: 5 jobs are no longer');
      expect(telegram.corrections()).toHaveLength(0);
    }, 120_000);

    it('21 users with 5 due each: 20 summaries in the first pass and no individual message for the 21st user, whose summary comes in the next pass', async () => {
      const users: Flipped[] = [];
      for (let u = 0; u < 21; u++) users.push(await flips(5));
      const last = users[20];
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(telegram.texts).toHaveLength(20);
      expect(telegram.corrections()).toHaveLength(0);
      expect(await rowsOf(CORRECTION_SUMMARY_KIND, last.userId)).toHaveLength(
        0,
      );
      for (const c of last.corrections)
        expect((await deliveryOf(c.id)).status).toBe('QUEUED');

      await service(telegram).sendDueCorrections(at(41));

      expect(telegram.texts).toHaveLength(21);
      expect(telegram.corrections()).toHaveLength(0);
      expect(await rowsOf(CORRECTION_SUMMARY_KIND, last.userId)).toHaveLength(
        1,
      );
    }, 300_000);

    it('two users with 5 and 2 due: one summary and two individual messages', async () => {
      await flips(5);
      await flips(2);
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(telegram.summaries()).toHaveLength(1);
      expect(telegram.corrections()).toHaveLength(2);
    });
  });

  it.each<[string, (items: unknown[]) => unknown]>([
    ['an item list that is not a list', () => 'not a list'],
    [
      'an item that is not well formed',
      (items) => [{ broken: true }, ...items.slice(1)],
    ],
  ])(
    'K43: a summary with %s is never sent and never written; one warning; its coverage stays',
    async (_, corrupt) => {
      const t = await flips(4);
      const telegram = new FakeTelegram();
      const svc = service(telegram);
      await formOnly(svc, at(31));
      const s = await summaryOf(t.userId);
      const p = await payloadOf(s.id);
      p.items = corrupt(p.items as unknown[]);
      await db.notification.update({
        where: { id: s.id },
        data: { payload: p as never },
      });
      const warnings = malformedWarnings();

      await svc.sendDueCorrections(at(31));

      expect(await payloadOf(s.id)).toEqual(p);
      expect(telegram.attempts).toBe(0);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain(`notification ${s.id}: `);
      expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual(
        t.matches.map(() => s.id),
      );
    },
  );

  describe('K15: atomicity', () => {
    it('a failure forced inside the forming transaction leaves every correction and its coverage as it was, and no summary; nothing is sent one by one', async () => {
      const t = await flips(5);
      const telegram = new FakeTelegram();
      correctionTestHooks.inForming = () =>
        Promise.reject(new Error('simulated failure inside forming'));
      const before = await Promise.all(
        t.corrections.map((c) => payloadOf(c.id)),
      );

      await service(telegram).sendDueCorrections(at(31));

      expect(
        await Promise.all(t.corrections.map((c) => payloadOf(c.id))),
      ).toEqual(before);
      expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual(
        t.corrections.map((c) => c.id),
      );
      expect(await rowsOf(CORRECTION_SUMMARY_KIND)).toHaveLength(0);
      expect(telegram.attempts).toBe(0);
    });

    it('a SENDING correction is never absorbed: one of 5 is mid-send, and the summary absorbs the other 4', async () => {
      const t = await flips(5);
      const c0 = t.corrections[0];
      const p = await payloadOf(c0.id);
      const sendingRecord: DeliveryState = {
        status: 'SENDING',
        attempts: 0,
        version: (p.delivery as DeliveryState).version + 1,
        updatedAt: at(31)().toISOString(),
        channel: 'telegram',
      };
      await db.notification.update({
        where: { id: c0.id },
        data: { payload: { ...p, delivery: sendingRecord } as never },
      });
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      const s = await summaryOf(t.userId);
      const items = (await payloadOf(s.id)).items as { correctionId: string }[];
      expect(items.map((i) => i.correctionId)).toEqual(
        t.corrections.slice(1).map((c) => c.id),
      );
      expect(await deliveryOf(c0.id)).toEqual(sendingRecord);
      expect(await coverageOf([t.matches[0].alert])).toEqual([c0.id]);
    });

    it(
      'never both: the individual path claims and sends one correction while forming waits on the per-user lock; the summary absorbs the other 4',
      async () => {
        const t = await flips(5);
        const telegram = new FakeTelegram();
        const gate = deferred();
        let held = false;
        correctionTestHooks.formingLocked = async () => {
          if (held) return;
          held = true;
          await gate.promise;
        };
        const c0 = t.corrections[0];
        const v0 = (await deliveryOf(c0.id)).version;

        const started: Promise<unknown>[] = [
          service(telegram, db).sendDueCorrections(at(31)),
        ];
        await whileHeld(gate, started, async () => {
          await until(() => held, 'forming');
          expect(
            await sendOne(
              service(telegram, db2),
              c0.id,
              t.matches[0].matchId,
              v0,
              at(31),
            ),
          ).toBe(true);
        });

        expect(telegram.corrections()).toHaveLength(1);
        expect(telegram.summaries()).toHaveLength(1);
        expect(telegram.summaries()[0]).toContain(
          'Update: 4 jobs are no longer',
        );
        expect((await deliveryOf(c0.id)).status).toBe('SENT');
        const s = await summaryOf(t.userId);
        const items = (await payloadOf(s.id)).items as {
          correctionId: string;
        }[];
        expect(items.map((i) => i.correctionId)).not.toContain(c0.id);

        // And the other way round: once absorbed, the individual path finds it changed.
        const c1 = t.corrections[1];
        expect(
          await sendOne(
            service(telegram),
            c1.id,
            t.matches[1].matchId,
            1,
            at(31),
          ),
        ).toBe(false);
        expect(telegram.attempts).toBe(2);
      },
      HOLDS,
    );

    it('a write that does not take the per-alert lock lands between the judgement and the absorption: the compare-and-set refuses it, and nothing is formed', async () => {
      const t = await flips(5);
      const c0 = t.corrections[0];
      let planted: DeliveryState | null = null;
      correctionTestHooks.beforeAbsorb = async (id) => {
        if (id !== c0.id || planted) return;
        const p = await payloadOf(c0.id);
        planted = {
          ...(p.delivery as DeliveryState),
          status: 'SENDING',
          version: (p.delivery as DeliveryState).version + 1,
          updatedAt: at(31)().toISOString(),
          channel: 'telegram',
        };
        await db.notification.update({
          where: { id: c0.id },
          data: { payload: { ...p, delivery: planted } as never },
        });
      };
      const telegram = new FakeTelegram();

      await service(telegram).sendDueCorrections(at(31));

      expect(planted).not.toBeNull();
      expect(await deliveryOf(c0.id)).toEqual(planted);
      expect(await rowsOf(CORRECTION_SUMMARY_KIND)).toHaveLength(0);
      for (const c of t.corrections.slice(1))
        expect((await deliveryOf(c.id)).status).toBe('QUEUED');
      expect(await coverageOf(t.matches.map((m) => m.alert))).toEqual(
        t.corrections.map((c) => c.id),
      );
      expect(telegram.attempts).toBe(0);
    });

    it(
      'the transfer never leaves an alert uncovered: polled from another connection, each covered alert always has exactly one row, first the correction, then the summary',
      async () => {
        const t = await flips(5);
        const telegram = new FakeTelegram();
        const gate = deferred();
        let summaryId: string | null = null;
        correctionTestHooks.inForming = async (id) => {
          summaryId = id;
          await gate.promise; // the transfer is written but not committed
        };
        const alerts = t.matches.map((m) => m.alert);

        const started: Promise<unknown>[] = [
          service(telegram).sendDueCorrections(at(31)),
        ];
        await whileHeld(gate, started, async () => {
          await until(() => summaryId !== null, 'the transfer');
          for (let k = 0; k < 5; k++) {
            const rows = await db2.alertCorrectionCoverage.findMany({
              where: { alertRowId: { in: alerts } },
            });
            expect(rows).toHaveLength(5);
            expect(await coverageOf(alerts, db2)).toEqual(
              t.corrections.map((c) => c.id),
            );
            await new Promise((r) => setTimeout(r, 20));
          }
        });

        expect(await coverageOf(alerts, db2)).toEqual(
          alerts.map(() => summaryId),
        );
      },
      HOLDS,
    );
  });

  it('K19, the summary case: one of 4 listed matches moves CONSIDER → SKIP before the claim; that line shows SKIP and its reason, nothing from createdFor', async () => {
    const t = await flips(4);
    const telegram = new FakeTelegram();
    const svc = service(telegram);
    await formOnly(svc, at(31));
    const createdFor = (t.corrections[0].payload.createdFor ?? {}) as {
      verdict: string;
      reason: string | null;
    };
    expect(createdFor.verdict).toBe('CONSIDER');
    await gateSkip(t, 0, 'Fictional: not a development role');

    await svc.sendDueCorrections(at(31));

    const text = telegram.texts[0];
    const block = text
      .split('\n\n')
      .find((b) => b.includes(`/jobs/${t.matches[0].job}`))!;
    expect(block).toContain('now <b>❌ SKIP</b>');
    expect(block).toContain('Fictional: not a development role');
    expect(block).not.toContain('CONSIDER');
    for (const line of (createdFor.reason ?? '').split('\n').filter(Boolean))
      expect(block).not.toContain(line);
    const sent = (await payloadOf((await summaryOf(t.userId)).id)).sent as {
      items: { correctsMatchId: string; verdict: string }[];
    };
    expect(
      sent.items.find((i) => i.correctsMatchId === t.matches[0].matchId),
    ).toMatchObject({ verdict: 'SKIP' });
  });

  it('every delivery record S3 writes reads as well formed and holds no JSON null', async () => {
    await flips(5);
    const telegram = new FakeTelegram();
    telegram.plan({ fail: 'rate-limited', retryAfterSec: 30 });
    await service(telegram).sendDueCorrections(at(31));
    await service(telegram).sendDueCorrections(at(32));

    const [{ nulls }] = await db.$queryRaw<{ nulls: bigint }[]>`
      SELECT count(*) AS nulls
      FROM notifications n,
           jsonb_each(CASE WHEN jsonb_typeof(n.payload->'delivery') = 'object'
                           THEN n.payload->'delivery' END) AS e
      WHERE e.value = 'null'::jsonb`;
    expect(Number(nulls)).toBe(0);
    for (const r of await db.notification.findMany({
      select: { payload: true },
    }))
      expect(parseDelivery(r.payload).ok).toBe(true);
    expect(telegram.summaries()).toHaveLength(1);
  });
});
