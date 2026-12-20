import { Logger } from '@nestjs/common';
import { NotificationType, Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaBriefDeliveryStore } from './brief-delivery';
import { TelegramSendError } from './channels';
import { DailyBriefService, istDay } from './daily-brief.service';
import { NotificationsController } from './notifications.controller';
import { countNotificationsSince } from '../admin/admin.controller';

/**
 * The brief's durable delivery record against a real Postgres. "An API process" is a
 * PrismaClient plus a DailyBriefService built on it; restarting the API is disconnecting that
 * client and building another, so nothing survives in memory and only the database remembers.
 * The real compose() runs (users with a primary resume, no jobs); Telegram is a fake.
 *
 * Needs a THROWAWAY database, never a live one:
 *   BRIEF_INT_DATABASE_URL  the current schema (prisma migrate deploy)
 * The database must be marked `ALTER DATABASE ... SET careeros.throwaway = 'brief'`; the suite
 * refuses to run without that marker. Without the variable it is skipped. All data is fictional.
 */
const URL = process.env.BRIEF_INT_DATABASE_URL;
const describeDb = URL ? describe : describe.skip;

const atWake = new Date('2026-11-22T16:39:13Z'); // 22:09 IST
const minutesAfterWake = (m: number) => new Date(atWake.getTime() + m * 60_000);
const day = istDay(atWake);

describeDb('the brief delivery record (real Postgres)', () => {
  const clients: PrismaClient[] = [];
  let db: PrismaClient;

  /**
   * The phone: who received a brief. `plan` scripts each user's next sends: 'ok', an error (not
   * delivered), or { acceptedThen } (delivered, and then CareerOS gets that error).
   */
  type Step = 'ok' | Error | { acceptedThen: Error };
  function fakeTelegram(plan: Record<string, Step[]> = {}) {
    const delivered: string[] = [];
    return {
      delivered,
      isConfigured: () => true,
      send: (text: string) => {
        const user = /Good morning ([^.\s]+)/.exec(text)?.[1] ?? text;
        const next = plan[user]?.shift() ?? 'ok';
        if (next === 'ok') {
          delivered.push(user);
          return Promise.resolve();
        }
        if (next instanceof Error) return Promise.reject(next);
        delivered.push(user);
        return Promise.reject(next.acceptedThen);
      },
    };
  }

  function apiProcess(telegram: ReturnType<typeof fakeTelegram>) {
    const prisma = new PrismaClient({ datasourceUrl: URL });
    clients.push(prisma);
    const service = new DailyBriefService(
      prisma as never,
      telegram as never,
      { get: () => undefined } as never,
    );
    return { prisma, service, stop: () => prisma.$disconnect() };
  }

  async function userWithResume(firstName: string): Promise<string> {
    const user = await db.user.create({
      data: {
        email: `${firstName}@example.invalid`,
        name: `${firstName} Fictional`,
      },
    });
    const resume = await db.resume.create({
      data: { userId: user.id, title: 'Fictional resume', isPrimary: true },
    });
    const version = await db.resumeVersion.create({
      data: {
        resumeId: resume.id,
        versionNumber: 1,
        fileKey: 'fictional/resume.pdf',
        activatedAt: new Date(),
      },
    });
    await db.$executeRaw`
      INSERT INTO resume_embeddings (id, "resumeVersionId", model, vector)
      VALUES (${randomUUID()}, ${version.id}, 'fictional', array_fill(0.1::real, ARRAY[1536])::vector)
    `;
    return user.id;
  }

  /** The user's brief delivery records (DAILY_DIGEST rows of kind 'daily-brief'). */
  async function records(userId: string) {
    const rows = await db.notification.findMany({
      where: {
        userId,
        type: NotificationType.DAILY_DIGEST,
        payload: { path: ['kind'], equals: 'daily-brief' },
      },
    });
    return rows.map((r) => r.payload as { day: string; status: string });
  }

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    db = new PrismaClient({ datasourceUrl: URL });
    const [{ marker }] = await db.$queryRaw<{ marker: string | null }[]>`
      SELECT current_setting('careeros.throwaway', true) AS marker
    `;
    if (marker !== 'brief') {
      await db.$disconnect();
      throw new Error(
        'refusing to run: this database is not marked as a brief throwaway',
      );
    }
  });

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.$disconnect()));
    await db?.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRaw`TRUNCATE users, companies, jobs RESTART IDENTITY CASCADE`;
  });

  afterEach(() => jest.restoreAllMocks());

  it('API restart between Telegram delivering it and the worker getting the answer: the retried job in the new process sends nothing', async () => {
    const userId = await userWithResume('Asha');
    const telegram = fakeTelegram();

    const before = apiProcess(telegram);
    await expect(before.service.sendAll(atWake)).resolves.toEqual({
      sent: 1,
      skipped: 0,
    });
    await before.stop(); // the API restarts; its answer never reached the worker

    const after = apiProcess(telegram);
    await expect(after.service.sendAll(minutesAfterWake(1))).resolves.toEqual({
      sent: 0,
      skipped: 1,
    });
    expect(telegram.delivered).toEqual(['Asha']);
    expect(await records(userId)).toMatchObject([{ day, status: 'SENT' }]);
  });

  it('the API died after Telegram accepted it but before SENT was written: the record stays SENDING, and nothing is resent', async () => {
    const userId = await userWithResume('Asha');
    const telegram = fakeTelegram();

    const before = apiProcess(telegram);
    jest
      .spyOn(PrismaBriefDeliveryStore.prototype, 'settle')
      .mockRejectedValueOnce(new Error('process killed'));
    await before.service.sendAll(atWake);
    await before.stop();
    expect(await records(userId)).toMatchObject([{ day, status: 'SENDING' }]);

    const after = apiProcess(telegram);
    await expect(after.service.sendAll(minutesAfterWake(1))).resolves.toEqual({
      sent: 0,
      skipped: 1,
    });
    expect(telegram.delivered).toEqual(['Asha']);
  });

  it('several users: one succeeds, one fails (not sent); the retry, after a restart, sends only to the one that failed', async () => {
    const asha = await userWithResume('Asha');
    const ravi = await userWithResume('Ravi');
    const telegram = fakeTelegram({
      Ravi: [
        new TelegramSendError('not-sent', 'Telegram not reached: EAI_AGAIN'),
      ],
    });

    const first = apiProcess(telegram);
    await expect(first.service.sendAll(atWake)).rejects.toThrow(
      /not delivered to 1 user\(s\); sent 1, skipped 0: retry/,
    );
    await first.stop();
    expect(telegram.delivered).toEqual(['Asha']);
    expect(await records(ravi)).toMatchObject([{ status: 'RETRY' }]);

    const retry = apiProcess(telegram);
    await expect(retry.service.sendAll(minutesAfterWake(1))).resolves.toEqual({
      sent: 1,
      skipped: 1,
    });
    expect([...telegram.delivered].sort()).toEqual(['Asha', 'Ravi']);
    expect(await records(asha)).toMatchObject([{ status: 'SENT' }]);
    expect(await records(ravi)).toMatchObject([{ status: 'SENT' }]);
  });

  it('two API instances run the brief at once: one sends, the other finds the claim held and fails its job for a retry', async () => {
    await userWithResume('Asha');
    const telegram = fakeTelegram();
    const a = apiProcess(telegram);
    const b = apiProcess(telegram);

    const results = await Promise.allSettled([
      a.service.sendAll(atWake),
      b.service.sendAll(atWake),
    ]);

    expect(telegram.delivered).toEqual(['Asha']);
    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
  });

  it('the store: twenty concurrent claims from two connections grant exactly one', async () => {
    const userId = await userWithResume('Asha');
    const one = new PrismaBriefDeliveryStore(apiProcess(fakeTelegram()).prisma);
    const two = new PrismaBriefDeliveryStore(apiProcess(fakeTelegram()).prisma);

    const claims = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        (i % 2 ? one : two).claim(userId, day, atWake),
      ),
    );

    expect(claims.filter((c) => c.claimed)).toHaveLength(1);
    expect(await records(userId)).toHaveLength(1);
  });

  it('the store: the next IST day is a new record', async () => {
    const userId = await userWithResume('Asha');
    const store = new PrismaBriefDeliveryStore(db);
    const today = await store.claim(userId, day, atWake);
    if (!today.claimed) throw new Error('expected a claim');
    await store.settle(userId, day, today.token, 'SENT', atWake);

    expect((await store.claim(userId, day, minutesAfterWake(60))).claimed).toBe(
      false,
    );
    expect(
      (await store.claim(userId, '2026-11-23', minutesAfterWake(600))).claimed,
    ).toBe(true);
    expect(await records(userId)).toHaveLength(2);
  });

  it('Telegram took the brief and then answered 502: recorded UNKNOWN, not retried, and after a restart it has still arrived exactly once', async () => {
    const userId = await userWithResume('Asha');
    const telegram = fakeTelegram({
      Asha: [
        { acceptedThen: new TelegramSendError('server', 'Bad Gateway', 502) },
      ],
    });

    const before = apiProcess(telegram);
    const firstRun = await before.service
      .sendAll(atWake)
      .catch((e: unknown) => e);
    await before.stop();

    const after = apiProcess(telegram);
    await after.service.sendAll(minutesAfterWake(1)).catch(() => undefined);
    await after.service.sendAll(minutesAfterWake(7)).catch(() => undefined);

    expect(telegram.delivered).toEqual(['Asha']);
    expect(firstRun).toEqual({ sent: 0, skipped: 0 });
    expect(await records(userId)).toMatchObject([{ status: 'UNKNOWN' }]);
  });

  it.each([
    ['no token', { kind: 'daily-brief', day, status: 'SENT' }],
    [
      'a recent row whose day is unreadable',
      { kind: 'daily-brief', status: 'SENT' },
    ],
    [
      'an impossible date, 2026-02-30',
      {
        kind: 'daily-brief',
        day: '2026-02-30',
        status: 'SENT',
        token: 't',
        claimedAt: atWake.toISOString(),
        updatedAt: atWake.toISOString(),
        attempts: 1,
      },
    ],
    [
      'a damaged kind',
      {
        kind: 'daily-bref',
        day,
        status: 'SENT',
        token: 't',
        claimedAt: atWake.toISOString(),
        updatedAt: atWake.toISOString(),
        attempts: 1,
      },
    ],
  ])(
    'a malformed record (%s) holds the brief: nothing sent, no second record, the row unchanged',
    async (_, payload) => {
      const userId = await userWithResume('Asha');
      const row = await db.notification.create({
        data: { userId, type: NotificationType.DAILY_DIGEST, payload },
      });
      const telegram = fakeTelegram();

      await expect(
        apiProcess(telegram).service.sendAll(atWake),
      ).resolves.toEqual({ sent: 0, skipped: 1 });

      expect(telegram.delivered).toHaveLength(0);
      const rows = await db.notification.findMany({ where: { userId } });
      expect(rows).toHaveLength(1);
      expect(rows[0].payload).toEqual(payload);
      expect(rows[0].id).toBe(row.id);
    },
  );

  it('ordinary DAILY_DIGEST messages (no kind, another kind, an array, a string) do not hold the brief', async () => {
    const userId = await userWithResume('Asha');
    for (const payload of [
      { text: 'a digest message', day },
      { kind: 'another-kind', day },
      ['an', 'array'],
      'a string',
    ] as Prisma.InputJsonValue[]) {
      await db.notification.create({
        data: { userId, type: NotificationType.DAILY_DIGEST, payload },
      });
    }
    const telegram = fakeTelegram();

    await expect(apiProcess(telegram).service.sendAll(atWake)).resolves.toEqual(
      { sent: 1, skipped: 0 },
    );
    expect(telegram.delivered).toEqual(['Asha']);
  });

  /** One user's notifications: the brief record, and rows that must stay visible. */
  async function mixedNotifications(userId: string) {
    const api = apiProcess(fakeTelegram());
    await api.service.sendAll(atWake); // writes the brief record (SENT)
    const visible: [NotificationType, Prisma.InputJsonValue][] = [
      [NotificationType.SYSTEM, { text: 'fictional' }],
      [NotificationType.DAILY_DIGEST, { text: 'a digest with no kind' }],
      [NotificationType.DAILY_DIGEST, { kind: 'another-kind' }],
      [NotificationType.DAILY_DIGEST, ['an', 'array']],
      [NotificationType.DAILY_DIGEST, 'a string'],
      [NotificationType.NEW_MATCHES, { kind: 'daily-brief' }],
    ];
    for (const [type, payload] of visible) {
      await db.notification.create({ data: { userId, type, payload } });
    }
    return visible.length;
  }

  it('GET /notifications leaves out only the brief records: other DAILY_DIGEST rows, with or without a kind, stay listed', async () => {
    const userId = await userWithResume('Asha');
    const visible = await mixedNotifications(userId);

    const listed = await new NotificationsController(db as never).list(
      { id: userId } as never,
      false,
    );

    expect(listed).toHaveLength(visible);
    expect(
      listed.some(
        (n) =>
          (n.payload as { kind?: unknown } | null)?.kind === 'daily-brief' &&
          n.type === NotificationType.DAILY_DIGEST,
      ),
    ).toBe(false);
    expect(await records(userId)).toHaveLength(1);
  });

  it('the admin count of notifications leaves out the brief records, and counts the rest', async () => {
    const userId = await userWithResume('Asha');
    const visible = await mixedNotifications(userId);
    const since = new Date(Date.now() - 3_600_000);

    expect(await countNotificationsSince(db, since)).toBe(visible);
    expect(
      await db.notification.count({ where: { createdAt: { gte: since } } }),
    ).toBe(visible + 1);
  });
});
