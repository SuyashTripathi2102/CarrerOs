import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { NotificationsService } from './notifications.service';

/**
 * The alert retry pass and settle() tie each alert row to its match's user (the retry-pass
 * ownership fix, plan revision 2, approved 4 Dec 2026). Real Postgres, fake Telegram.
 *
 * A row R of user A whose payload names user B's match M can only come from a corrupted or
 * hand-edited row: no code writes one. These tests plant such rows and check that the pass and
 * settle() leave R and M exactly as they were, while B's own alert is handled as if R did not
 * exist (R1–R4). R5 checks that a match deleted under settle() is settled as before.
 *
 * "Unchanged" means the whole row, every column, as Postgres stores it (row_to_json), and for a
 * delivery record also its status, updatedAt and version by name: neither table has an updatedAt
 * column, and an alert row's delivery status and time live in payload.delivery.
 *
 * Needs BRIEF_INT_DATABASE_URL: a THROWAWAY database named 'brief' and marked
 * `careeros.throwaway = 'brief'`, never a live one. Both are checked before any test, and again
 * inside the database in the same statement as every TRUNCATE. Without the variable the suite is
 * skipped. Every name and id is fictional.
 */

const URL = process.env.BRIEF_INT_DATABASE_URL;
const THROWAWAY_DB = 'brief';
const THROWAWAY_MARKER = 'brief';
const describeDb = URL ? describe : describe.skip;

const GUARDED_TRUNCATE = `
DO $guard$
BEGIN
  IF current_database() <> '${THROWAWAY_DB}' THEN
    RAISE EXCEPTION 'refusing to truncate: database % is not ${THROWAWAY_DB}', current_database();
  END IF;
  IF current_setting('careeros.throwaway', true) IS DISTINCT FROM '${THROWAWAY_MARKER}' THEN
    RAISE EXCEPTION 'refusing to truncate: database % is not marked as a throwaway', current_database();
  END IF;
  TRUNCATE users, companies, jobs RESTART IDENTITY CASCADE;
END
$guard$`;

const config = {
  get: (key: string, fallback?: unknown) =>
    (
      ({
        TELEGRAM_BOT_TOKEN: '12345:AAH-int-test',
        NOTIFY_MIN_SCORE: 70,
      }) as Record<string, unknown>
    )[key] ?? fallback,
};

/** Delivers every message; records the texts. */
class FakeTelegram {
  readonly texts: string[] = [];
  isConfigured() {
    return true;
  }
  heldReason(): string | null {
    return null;
  }
  send(text: string): Promise<void> {
    this.texts.push(text);
    return Promise.resolve();
  }
}

/** A row as the retry query returns it to settle(). */
type OpenAlertArg = {
  bucket: 'settle';
  matchId: string;
  rowId: string;
  userId: string;
  payload: unknown;
  createdAt: Date;
};
type Marking = { id: string };

const iso = (minAgo: number) =>
  new Date(Date.now() - minAgo * 60_000).toISOString();
/** RETRY, fallen due `minAgo` minutes ago. */
const dueRetry = (minAgo: number) => ({
  status: 'RETRY',
  attempts: 1,
  version: 3,
  updatedAt: iso(90),
  nextAttemptAt: iso(minAgo),
});
const sentRecord = () => ({
  status: 'SENT',
  attempts: 1,
  version: 3,
  updatedAt: iso(30),
  channel: 'telegram',
});
/** SENDING for 10 minutes: no live attempt can still own it. */
const staleSending = () => ({
  status: 'SENDING',
  attempts: 0,
  version: 2,
  updatedAt: iso(10),
  channel: 'telegram',
});

jest.setTimeout(30_000);

describeDb(
  "alert retry pass: each row is tied to its match's user (real Postgres)",
  () => {
    let db: PrismaClient;
    let seq = 0;

    beforeAll(async () => {
      if (URL === process.env.DATABASE_URL)
        throw new Error(
          "refusing to run: BRIEF_INT_DATABASE_URL is the application's database",
        );
      db = new PrismaClient({ datasourceUrl: URL });
      const [d] = await db.$queryRaw<{ name: string; marker: string | null }[]>`
      SELECT current_database() AS name,
             current_setting('careeros.throwaway', true) AS marker`;
      if (d.name !== THROWAWAY_DB || d.marker !== THROWAWAY_MARKER) {
        await db.$disconnect();
        throw new Error(
          `refusing to run: ${d.name} is not the marked throwaway database`,
        );
      }
    });
    afterAll(() => db?.$disconnect());
    beforeEach(() => db.$executeRawUnsafe(GUARDED_TRUNCATE));
    afterEach(() => jest.restoreAllMocks());

    /** A user with a primary resume and an activated version, as production writes them, and one APPLY match on its own ACTIVE job. */
    async function seedUser(tag: string) {
      const n = ++seq;
      const user = await db.user.create({
        data: { email: `retry-own-${tag}-${n}@example.test` },
      });
      const resume = await db.resume.create({
        data: { userId: user.id, isPrimary: true },
      });
      const version = await db.resumeVersion.create({
        data: {
          resumeId: resume.id,
          versionNumber: 1,
          fileKey: 'k',
          activatedAt: new Date(),
        },
      });
      const company = await db.company.create({
        data: { name: `Fictional Co ${tag} ${n}` },
      });
      const job = await db.job.create({
        data: {
          companyId: company.id,
          externalId: `retry-own-${n}`,
          title: `Platform Role ${tag.toUpperCase()}${n}`,
          description: 'd',
          url: `https://jobs.example.com/retry-own/${n}`,
          country: 'IN',
          location: 'Bengaluru',
          postedAt: new Date(),
        },
      });
      const match = await db.jobMatch.create({
        data: {
          userId: user.id,
          jobId: job.id,
          resumeVersionId: version.id,
          overallScore: 80,
          technicalScore: 80,
          experienceScore: 80,
          opportunityScore: 90,
          verdict: 'APPLY',
          verdictCode: 'TARGET_ROLE_ELIGIBLE',
          verdictReason: 'Strong match',
          decidedAt: new Date(Date.now() - 60 * 60_000),
        },
      });
      return { userId: user.id, matchId: match.id, title: job.title };
    }

    /** An alert row of `userId` naming `matchId`, created `minAgo` minutes ago. */
    const alertRow = async (
      userId: string,
      matchId: string,
      delivery: unknown,
      minAgo: number,
    ) =>
      (
        await db.notification.create({
          data: {
            userId,
            type: 'NEW_MATCHES',
            payload: { matchId, text: 'x', delivery } as Prisma.InputJsonValue,
            createdAt: new Date(Date.now() - minAgo * 60_000),
          },
          select: { id: true },
        })
      ).id;

    /** The whole row, every column, as Postgres stores it. */
    const rowText = async (id: string) =>
      (
        await db.$queryRaw<{ r: string }[]>`
        SELECT row_to_json(n)::text AS r FROM notifications n WHERE n.id = ${id}`
      )[0]?.r;
    const matchText = async (id: string) =>
      (
        await db.$queryRaw<{ r: string }[]>`
        SELECT row_to_json(m)::text AS r FROM job_matches m WHERE m.id = ${id}`
      )[0]?.r;
    const deliveryOf = async (id: string) =>
      (
        await db.$queryRaw<
          {
            d: { status: string; updatedAt: string; version: number } | null;
          }[]
        >`SELECT payload->'delivery' AS d FROM notifications WHERE id = ${id}`
      )[0]?.d;
    const rowsOf = async (userId: string) =>
      (
        await db.notification.findMany({
          where: { userId },
          select: { id: true },
        })
      ).map((r) => r.id);
    const notifiedAt = async (matchId: string) =>
      (
        await db.jobMatch.findUniqueOrThrow({
          where: { id: matchId },
          select: { notifiedAt: true },
        })
      ).notifiedAt;

    const service = (telegram: FakeTelegram) =>
      new NotificationsService(db as never, telegram as never, config as never);
    /** Every markNotified() call, through the real method. */
    const spyMarkNotified = () =>
      jest.spyOn(
        NotificationsService.prototype as unknown as {
          markNotified(m: Marking): Promise<void>;
        },
        'markNotified',
      );
    const markedIds = (spy: jest.SpyInstance<Promise<void>, [Marking]>) =>
      spy.mock.calls.map(([m]) => m.id);
    const quiet = (level: 'warn' | 'error') =>
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    /** How many logged lines name `text`. */
    const logged = (spy: jest.SpyInstance<void, unknown[]>, text: string) =>
      spy.mock.calls.filter((c) => String(c[0]).includes(text)).length;
    /** settle() alone (private), with the row as the retry query returns it. */
    async function settleAs(
      svc: NotificationsService,
      rowId: string,
      matchId: string,
    ) {
      const row = await db.notification.findUniqueOrThrow({
        where: { id: rowId },
      });
      const alert: OpenAlertArg = {
        bucket: 'settle',
        matchId,
        rowId: row.id,
        userId: row.userId,
        payload: row.payload,
        createdAt: row.createdAt,
      };
      return (
        svc as unknown as { settle(a: OpenAlertArg): Promise<void> }
      ).settle(alert);
    }

    it("R1: an already-SENT row of user A naming B's match does not mark the match, and does not hide B's own waiting alert", async () => {
      const a = await seedUser('a');
      const b = await seedUser('b');
      const own = await alertRow(b.userId, b.matchId, dueRetry(30), 60);
      const r = await alertRow(a.userId, b.matchId, sentRecord(), 10);
      const rBefore = await rowText(r);
      const telegram = new FakeTelegram();
      const marked = spyMarkNotified();

      await expect(service(telegram).retryUndelivered()).resolves.toBe(1);

      expect(await rowText(r)).toBe(rBefore);
      expect(telegram.texts).toHaveLength(1);
      expect(telegram.texts[0]).toContain(b.title);
      expect((await deliveryOf(own))?.status).toBe('SENT');
      // Marked once, by B's own send.
      expect(markedIds(marked)).toEqual([b.matchId]);
      expect(await rowsOf(a.userId)).toEqual([r]);
    });

    it("R2: a stale SENDING row of user A naming B's match is left exactly as it is; A's own stale row is still settled", async () => {
      const a = await seedUser('a');
      const b = await seedUser('b');
      const r = await alertRow(a.userId, b.matchId, staleSending(), 10);
      const control = await alertRow(a.userId, a.matchId, staleSending(), 10);
      const rBefore = await rowText(r);
      const recordBefore = await deliveryOf(r);
      const mBefore = await matchText(b.matchId);
      const marked = spyMarkNotified();
      quiet('warn'); // the control's settlement is logged as a warning

      await service(new FakeTelegram()).retryUndelivered();

      expect(await rowText(r)).toBe(rBefore);
      expect(await deliveryOf(r)).toMatchObject({
        status: 'SENDING',
        updatedAt: recordBefore!.updatedAt,
        version: recordBefore!.version,
      });
      expect(await matchText(b.matchId)).toBe(mBefore);
      expect(markedIds(marked)).toEqual([]);
      expect((await deliveryOf(control))?.status).toBe('UNKNOWN');
    });

    it.each<[string, () => unknown]>([
      [
        'FAILED',
        () => ({
          status: 'FAILED',
          attempts: 1,
          version: 3,
          updatedAt: iso(20),
          lastError: 'simulated',
          channel: 'telegram',
        }),
      ],
      [
        'UNKNOWN',
        () => ({
          status: 'UNKNOWN',
          attempts: 1,
          version: 3,
          updatedAt: iso(20),
          channel: 'telegram',
        }),
      ],
      [
        'fresh SENDING',
        () => ({
          status: 'SENDING',
          attempts: 0,
          version: 2,
          updatedAt: iso(1),
          channel: 'telegram',
        }),
      ],
      [
        'RETRY not yet due',
        () => ({ ...dueRetry(0), nextAttemptAt: iso(-60) }),
      ],
      ["RETRY due, after B's row", () => dueRetry(10)],
      ['malformed', () => ({ ...dueRetry(10), version: 'x' })],
    ])(
      "R3 (%s): a newer row of user A naming B's match does not hide B's own waiting alert, and is left as it is",
      async (_status, delivery) => {
        const a = await seedUser('a');
        const b = await seedUser('b');
        const own = await alertRow(b.userId, b.matchId, dueRetry(30), 60);
        const r = await alertRow(a.userId, b.matchId, delivery(), 10);
        const rBefore = await rowText(r);
        const telegram = new FakeTelegram();
        const marked = spyMarkNotified();
        const warn = quiet('warn');

        await service(telegram).retryUndelivered();

        expect(await rowText(r)).toBe(rBefore);
        expect(telegram.texts).toHaveLength(1);
        expect(telegram.texts[0]).toContain(b.title);
        expect((await deliveryOf(own))?.status).toBe('SENT');
        expect(markedIds(marked)).toEqual([b.matchId]);
        expect(await rowsOf(a.userId)).toEqual([r]);
        expect(logged(warn, r)).toBe(0);
      },
    );

    it("R4: settle() on its own neither reads nor writes a row of user A naming B's match, and never marks the match; B's own SENT row still marks it", async () => {
      const a = await seedUser('a');
      const b = await seedUser('b');
      const rSent = await alertRow(a.userId, b.matchId, sentRecord(), 10);
      const rStale = await alertRow(a.userId, b.matchId, staleSending(), 9);
      const control = await alertRow(b.userId, b.matchId, sentRecord(), 20);
      const sentBefore = await rowText(rSent);
      const staleBefore = await rowText(rStale);
      const staleRecord = await deliveryOf(rStale);
      const mBefore = await matchText(b.matchId);
      const svc = service(new FakeTelegram());
      const marked = spyMarkNotified();
      const error = quiet('error');

      await settleAs(svc, rSent, b.matchId);
      await settleAs(svc, rStale, b.matchId);

      expect(await rowText(rSent)).toBe(sentBefore);
      expect(await rowText(rStale)).toBe(staleBefore);
      expect(await deliveryOf(rStale)).toMatchObject({
        status: 'SENDING',
        updatedAt: staleRecord!.updatedAt,
        version: staleRecord!.version,
      });
      expect(await matchText(b.matchId)).toBe(mBefore);
      expect(markedIds(marked)).toEqual([]);
      expect(logged(error, rSent)).toBe(1);
      expect(logged(error, rStale)).toBe(1);

      // Control: the legitimate same-owner SENT row.
      await settleAs(svc, control, b.matchId);
      expect(markedIds(marked)).toEqual([b.matchId]);
      expect(await notifiedAt(b.matchId)).not.toBeNull();
    });

    it('R5: a match deleted after the query read it is settled as before: a stale SENDING row becomes UNKNOWN, a SENT row marks nothing', async () => {
      const a = await seedUser('a');
      const stale = await alertRow(a.userId, a.matchId, staleSending(), 10);
      const sent = await alertRow(a.userId, a.matchId, sentRecord(), 9);
      await db.jobMatch.delete({ where: { id: a.matchId } });
      const sentBefore = await rowText(sent);
      const svc = service(new FakeTelegram());
      const marked = spyMarkNotified();
      const error = quiet('error');
      quiet('warn'); // the stale row's settlement is logged as a warning

      await settleAs(svc, stale, a.matchId);
      await settleAs(svc, sent, a.matchId);

      expect((await deliveryOf(stale))?.status).toBe('UNKNOWN');
      expect(await rowText(sent)).toBe(sentBefore);
      expect(markedIds(marked)).toEqual([]);
      expect(error).not.toHaveBeenCalled();
    });
  },
);
