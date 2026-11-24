import { Logger } from '@nestjs/common';
import {
  type BriefDeliveryStore,
  MemoryBriefDeliveryStore,
} from './brief-delivery';
import { TelegramSendError, type TelegramFailure } from './channels';
import { DailyBriefService, istDay } from './daily-brief.service';

const LOCAL = 'http://localhost:3000';
const PUBLIC = 'https://careeros.example.com';

function build(
  opts: { dashboard?: string; sendThrows?: boolean; sendError?: Error } = {},
) {
  const calls = { sends: [] as { buttons?: unknown[][] }[], marked: 0 };
  const prisma = {
    user: { findMany: () => Promise.resolve([{ id: 'user-1' }]) },
    $queryRaw: () =>
      Promise.resolve([
        {
          matchId: 'match-1',
          score: 66,
          title: 'Backend Engineer',
          company: 'Acme',
          jobId: 'job-1',
          // Every real row carries it; the digest labels unverified jobs.
          lastSeenAt: new Date(),
        },
      ]),
    jobMatch: {
      updateMany: () => {
        calls.marked++;
        return Promise.resolve({ count: 1 });
      },
    },
  };
  const telegram = {
    isConfigured: () => true,
    send: (_text: string, sendOpts: { buttons?: unknown[][] }) => {
      if (opts.sendError) return Promise.reject(opts.sendError);
      if (opts.sendThrows)
        return Promise.reject(
          new Error('Telegram sendMessage -> 400: rejected'),
        );
      calls.sends.push(sendOpts);
      return Promise.resolve();
    },
  };
  const config = {
    get: (key: string) =>
      ({ CORS_ORIGIN: LOCAL, DASHBOARD_URL: opts.dashboard })[key],
  };
  const service = new DailyBriefService(
    prisma as never,
    telegram as never,
    config as never,
  );
  return { service, calls };
}

describe('CONSIDER digest', () => {
  it('sends with no dashboard button for a localhost dashboard', async () => {
    const { service, calls } = build({ dashboard: LOCAL });

    await expect(service.sendConsiderDigest()).resolves.toEqual({ sent: 1 });

    expect(calls.sends[0].buttons).toBeUndefined();
  });

  it('sends with no dashboard button when none is configured, regardless of CORS_ORIGIN', async () => {
    const { service, calls } = build();

    await service.sendConsiderDigest();

    expect(calls.sends[0].buttons).toBeUndefined();
  });

  it('links to a public dashboard', async () => {
    const { service, calls } = build({ dashboard: PUBLIC });

    await service.sendConsiderDigest();

    expect(calls.sends[0].buttons).toEqual([
      [{ text: '📊 Open Mission Control', url: PUBLIC }],
    ]);
  });

  it('marks jobs notified after a successful send', async () => {
    const { service, calls } = build();

    await service.sendConsiderDigest();

    expect(calls.marked).toBe(1);
  });

  it('marks nothing when the send fails, so tomorrow retries them', async () => {
    const { service, calls } = build({ sendThrows: true });

    // An unclassified failure may have delivered: no immediate retry (no duplicate), nothing marked.
    await expect(service.sendConsiderDigest()).resolves.toEqual({ sent: 0 });

    expect(calls.marked).toBe(0);
  });

  it('fails the job, so BullMQ retries it, only when the digest certainly did not arrive', async () => {
    const { service, calls } = build({
      sendError: new TelegramSendError(
        'not-sent',
        'Telegram not reached: EAI_AGAIN',
      ),
    });
    await expect(service.sendConsiderDigest()).rejects.toThrow(
      /consider digest not delivered.*retry/,
    );
    expect(calls.marked).toBe(0);
  });

  it('does not retry a digest that may have arrived (a timeout)', async () => {
    const { service, calls } = build({
      sendError: new TelegramSendError(
        'ambiguous',
        'Telegram request timed out',
      ),
    });
    await expect(service.sendConsiderDigest()).resolves.toEqual({ sent: 0 });
    expect(calls.marked).toBe(0);
  });
});

describe('daily brief: a brief that certainly did not arrive is retried, and never repeated', () => {
  // 22 Nov 2026, 22:09 IST: the moment the laptop woke and the brief was lost on DNS.
  const atWake = new Date('2026-11-22T16:39:13Z');
  const twoMinLater = new Date('2026-11-22T16:41:13Z');
  const nextMorning = new Date('2026-11-23T02:30:00Z'); // 08:00 IST, 23 Nov
  const minutesAfterWake = (m: number) =>
    new Date(atWake.getTime() + m * 60_000);

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  /**
   * The phone: what each user actually received. `plan` scripts each user's next sends: 'ok', an
   * error (not delivered), or { acceptedThen } (delivered, and then CareerOS gets that error).
   */
  type Step = 'ok' | Error | { acceptedThen: Error };
  function fakeTelegram(plan: Record<string, Step[]> = {}) {
    const delivered: string[] = [];
    return {
      delivered,
      isConfigured: () => true,
      send: (text: string) => {
        const user = text.replace('brief for ', '');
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

  /**
   * One API process. Its service object, and anything it holds in memory, dies with it; the store
   * stands for Postgres and survives. "Restarting the API" is building a second process on the
   * same store.
   */
  function apiProcess(
    store: BriefDeliveryStore,
    telegram: ReturnType<typeof fakeTelegram>,
    users = ['user-1'],
  ) {
    const prisma = {
      user: {
        findMany: () => Promise.resolve(users.map((id) => ({ id, name: 'U' }))),
      },
    };
    const service = new DailyBriefService(
      prisma as never,
      telegram as never,
      { get: () => undefined } as never,
      store,
    );
    const compose = jest
      .spyOn(
        service as unknown as {
          compose: (userId: string) => Promise<string>;
        },
        'compose',
      )
      .mockImplementation((userId: string) =>
        Promise.resolve(`brief for ${userId}`),
      );
    return { service, compose };
  }

  function briefService(sendResults: Step[]) {
    const telegram = fakeTelegram({ 'user-1': sendResults });
    const store = new MemoryBriefDeliveryStore();
    return { ...apiProcess(store, telegram), sends: telegram.delivered, store };
  }

  it('fails the job on a DNS failure at wake, so it is retried, and the retry delivers it once', async () => {
    const { service, sends } = briefService([
      new TelegramSendError('not-sent', 'Telegram not reached: EAI_AGAIN'),
    ]);
    await expect(service.sendAll(atWake)).rejects.toThrow(
      /not delivered to 1 user\(s\).*retry/,
    );
    expect(sends).toHaveLength(0);
    await expect(service.sendAll(twoMinLater)).resolves.toEqual({
      sent: 1,
      skipped: 0,
    });
    expect(sends).toEqual(['user-1']);
  });

  const statusOf = (store: MemoryBriefDeliveryStore) =>
    store.record('user-1', istDay(atWake))?.status;

  it('retries a rate-limited failure (Telegram refused the request: 429)', async () => {
    const { service, store } = briefService([
      new TelegramSendError('rate-limited', 'Too Many Requests', 429, 30),
    ]);
    await expect(service.sendAll(atWake)).rejects.toThrow(/retry/);
    expect(statusOf(store)).toBe('RETRY');
  });

  it.each([
    ['server', 'UNKNOWN'],
    ['ambiguous', 'UNKNOWN'],
    ['config', 'FAILED'],
    ['rejected', 'FAILED'],
  ] as const)(
    'does not retry a %s failure (it may have arrived, or would only fail again); recorded %s',
    async (failure: TelegramFailure, status) => {
      const { service, sends, store } = briefService([
        new TelegramSendError(failure, failure),
      ]);
      await expect(service.sendAll(atWake)).resolves.toEqual({
        sent: 0,
        skipped: 0,
      });
      expect(sends).toHaveLength(0);
      expect(statusOf(store)).toBe(status);
    },
  );

  it.each([
    ['answered 502', new TelegramSendError('server', 'Bad Gateway', 502)],
    ['its reply was lost', new TelegramSendError('ambiguous', 'timed out')],
  ])(
    'Telegram took the brief, then %s: it arrived exactly once, whatever runs after (retry, later run, restart)',
    async (_, error) => {
      const store = new MemoryBriefDeliveryStore();
      const telegram = fakeTelegram({ 'user-1': [{ acceptedThen: error }] });
      const first = apiProcess(store, telegram);

      const firstRun = await first.service
        .sendAll(atWake)
        .catch((e: unknown) => e);
      // Whatever the job's outcome, more runs may come: a BullMQ retry, a later run, a restart.
      await first.service.sendAll(twoMinLater).catch(() => undefined);
      await apiProcess(store, telegram)
        .service.sendAll(minutesAfterWake(7))
        .catch(() => undefined);

      expect(telegram.delivered).toEqual(['user-1']);
      expect(firstRun).toEqual({ sent: 0, skipped: 0 });
      expect(statusOf(store)).toBe('UNKNOWN');
    },
  );

  it('does not retry an unclassified channel error (treated as possibly delivered), and never resends it that day', async () => {
    const { service, sends } = briefService([
      new Error('Telegram sendMessage -> 400: rejected'),
    ]);
    await expect(service.sendAll(atWake)).resolves.toEqual({
      sent: 0,
      skipped: 0,
    });
    await expect(service.sendAll(twoMinLater)).resolves.toEqual({
      sent: 0,
      skipped: 1,
    });
    expect(sends).toHaveLength(0);
  });

  it.each([
    ['a timeout (ambiguous)', new TelegramSendError('ambiguous', 'timed out')],
    [
      'a 5xx (Telegram may have taken it before failing)',
      new TelegramSendError('server', 'Bad Gateway', 502),
    ],
  ])('%s is never resent that day, even by a later run', async (_, error) => {
    const { service, sends } = briefService([error]);
    await service.sendAll(atWake);
    await expect(service.sendAll(twoMinLater)).resolves.toEqual({
      sent: 0,
      skipped: 1,
    });
    expect(sends).toHaveLength(0);
  });

  it('a refused brief (it did not arrive) is not retried by the job, but a later run that day may send it', async () => {
    const { service, sends } = briefService([
      new TelegramSendError('config', 'chat not found'),
    ]);
    await expect(service.sendAll(atWake)).resolves.toEqual({
      sent: 0,
      skipped: 0,
    });
    await expect(service.sendAll(twoMinLater)).resolves.toEqual({
      sent: 1,
      skipped: 0,
    });
    expect(sends).toEqual(['user-1']);
  });

  it('retries a brief that could not be composed (nothing was sent)', async () => {
    const { service, sends, compose } = briefService([]);
    compose.mockRejectedValueOnce(new Error('database hiccup'));
    await expect(service.sendAll(atWake)).rejects.toThrow(/retry/);
    await expect(service.sendAll(twoMinLater)).resolves.toEqual({
      sent: 1,
      skipped: 0,
    });
    expect(sends).toHaveLength(1);
  });

  it('retries when the delivery record cannot be read (nothing was sent)', async () => {
    const { service, sends, store } = briefService([]);
    jest
      .spyOn(store, 'claim')
      .mockRejectedValueOnce(new Error('database unreachable'));
    await expect(service.sendAll(atWake)).rejects.toThrow(/retry/);
    expect(sends).toHaveLength(0);
    await expect(service.sendAll(twoMinLater)).resolves.toEqual({
      sent: 1,
      skipped: 0,
    });
  });

  it('never sends the same IST day twice: a later run that day skips the user', async () => {
    const { service, sends } = briefService([]);
    await expect(service.sendAll(atWake)).resolves.toEqual({
      sent: 1,
      skipped: 0,
    });
    await expect(service.sendAll(twoMinLater)).resolves.toEqual({
      sent: 0,
      skipped: 1,
    });
    expect(sends).toHaveLength(1);
  });

  it('sends again on the next IST day', async () => {
    const { service, sends } = briefService([]);
    await service.sendAll(atWake);
    await expect(service.sendAll(nextMorning)).resolves.toEqual({
      sent: 1,
      skipped: 0,
    });
    expect(sends).toHaveLength(2);
  });

  it('writes no record and logs the brief, every run, when no Telegram channel is configured', async () => {
    const store = new MemoryBriefDeliveryStore();
    const telegram = { ...fakeTelegram(), isConfigured: () => false };
    const { service } = apiProcess(store, telegram);
    await expect(service.sendAll(atWake)).resolves.toEqual({
      sent: 0,
      skipped: 0,
    });
    await expect(service.sendAll(twoMinLater)).resolves.toEqual({
      sent: 0,
      skipped: 0,
    });
    expect(store.rows).toHaveLength(0);
    expect(telegram.delivered).toHaveLength(0);
  });

  describe('API restart (the guard is durable, not in process memory)', () => {
    it('Telegram delivered it and the API restarted before the worker got the answer: the retried job, in the new process, does not send it again', async () => {
      const store = new MemoryBriefDeliveryStore();
      const telegram = fakeTelegram();
      const before = apiProcess(store, telegram);
      await before.service.sendAll(atWake);
      expect(telegram.delivered).toEqual(['user-1']);

      // The process dies with its answer unsent; the worker sees a failed job, BullMQ retries it.
      const after = apiProcess(store, telegram);
      await expect(after.service.sendAll(minutesAfterWake(1))).resolves.toEqual(
        { sent: 0, skipped: 1 },
      );
      expect(telegram.delivered).toEqual(['user-1']);
      expect(after.compose).not.toHaveBeenCalled();
    });

    it('the API died after Telegram accepted it but before SENT was recorded: the record stays SENDING and the retry does not resend (possibly lost, never duplicated)', async () => {
      const store = new MemoryBriefDeliveryStore();
      const telegram = fakeTelegram();
      const before = apiProcess(store, telegram);
      // The process stops right at the write of SENT: that write never lands.
      jest
        .spyOn(store, 'settle')
        .mockRejectedValueOnce(new Error('process killed'));
      await before.service.sendAll(atWake);
      expect(statusOf(store)).toBe('SENDING');

      const after = apiProcess(store, telegram);
      await expect(after.service.sendAll(minutesAfterWake(1))).resolves.toEqual(
        { sent: 0, skipped: 1 },
      );
      expect(telegram.delivered).toEqual(['user-1']);
    });

    it('the API died after claiming but before sending: a retry inside the stale window waits (job fails again), a later one sends it once', async () => {
      const store = new MemoryBriefDeliveryStore();
      const telegram = fakeTelegram();
      // The dead process got as far as the claim.
      await store.claim('user-1', istDay(atWake), atWake);

      const after = apiProcess(store, telegram);
      await expect(after.service.sendAll(minutesAfterWake(1))).rejects.toThrow(
        /retry/,
      );
      expect(telegram.delivered).toHaveLength(0);
      await expect(after.service.sendAll(minutesAfterWake(7))).resolves.toEqual(
        { sent: 1, skipped: 0 },
      );
      expect(telegram.delivered).toEqual(['user-1']);
    });

    it('an attempt that was only slow, not dead, does not send after another attempt took over its stale claim', async () => {
      const store = new MemoryBriefDeliveryStore();
      const telegram = fakeTelegram();
      const slow = apiProcess(store, telegram);
      let finishComposing: (text: string) => void = () => undefined;
      slow.compose.mockImplementationOnce(
        () => new Promise<string>((done) => (finishComposing = done)),
      );
      const slowRun = slow.service.sendAll(atWake);
      await new Promise((r) => setImmediate(r));

      const other = apiProcess(store, telegram);
      await expect(other.service.sendAll(minutesAfterWake(6))).resolves.toEqual(
        { sent: 1, skipped: 0 },
      );

      finishComposing('brief for user-1');
      await expect(slowRun).resolves.toEqual({ sent: 0, skipped: 1 });
      expect(telegram.delivered).toEqual(['user-1']);
    });
  });

  describe('a delivery record that cannot be read holds the brief (fail closed)', () => {
    const day = istDay(atWake);
    const stored = (store: MemoryBriefDeliveryStore, payload: unknown) => {
      store.rows.push({
        id: 'row-old',
        userId: 'user-1',
        payload,
        createdAt: new Date(),
      });
    };

    it.each([
      ['no token', { kind: 'daily-brief', day, status: 'SENT' }],
      [
        'an unknown status',
        {
          kind: 'daily-brief',
          day,
          status: 'DELIVERED?',
          token: 't',
          claimedAt: atWake.toISOString(),
          updatedAt: atWake.toISOString(),
          attempts: 1,
        },
      ],
      [
        'a recent record whose day is unreadable',
        { kind: 'daily-brief', status: 'SENT' },
      ],
      [
        'an impossible date (2026-02-30)',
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
      '%s: nothing is sent, no second record is made, and the row is left as it was',
      async (_, payload) => {
        const store = new MemoryBriefDeliveryStore();
        stored(store, payload);
        const before = JSON.stringify(store.rows);
        const telegram = fakeTelegram();
        const { service, compose } = apiProcess(store, telegram);

        await expect(service.sendAll(atWake)).resolves.toEqual({
          sent: 0,
          skipped: 1,
        });
        expect(telegram.delivered).toHaveLength(0);
        expect(compose).not.toHaveBeenCalled();
        expect(JSON.stringify(store.rows)).toBe(before);
      },
    );

    it("an ordinary DAILY_DIGEST message for today is not a record and does not hold today's brief", async () => {
      const store = new MemoryBriefDeliveryStore();
      stored(store, { text: 'a digest message', day });
      const telegram = fakeTelegram();
      await expect(
        apiProcess(store, telegram).service.sendAll(atWake),
      ).resolves.toEqual({ sent: 1, skipped: 0 });
      expect(telegram.delivered).toEqual(['user-1']);
    });

    it("a malformed record of another day does not hold today's brief", async () => {
      const store = new MemoryBriefDeliveryStore();
      stored(store, { kind: 'daily-brief', day: '2026-11-21', status: '??' });
      const telegram = fakeTelegram();
      await expect(
        apiProcess(store, telegram).service.sendAll(atWake),
      ).resolves.toEqual({ sent: 1, skipped: 0 });
      expect(telegram.delivered).toEqual(['user-1']);
    });
  });

  describe('several users', () => {
    it('one user succeeds and another fails: the job fails, and its retry sends only to the one that failed', async () => {
      const store = new MemoryBriefDeliveryStore();
      const telegram = fakeTelegram({
        'user-2': [
          new TelegramSendError('not-sent', 'Telegram not reached: EAI_AGAIN'),
        ],
      });
      const first = apiProcess(store, telegram, ['user-1', 'user-2']);
      await expect(first.service.sendAll(atWake)).rejects.toThrow(
        /not delivered to 1 user\(s\); sent 1, skipped 0: retry/,
      );
      expect(telegram.delivered).toEqual(['user-1']);

      await expect(first.service.sendAll(twoMinLater)).resolves.toEqual({
        sent: 1,
        skipped: 1,
      });
      expect(telegram.delivered).toEqual(['user-1', 'user-2']);
    });

    it('the same, with the API restarted between the attempt and its retry', async () => {
      const store = new MemoryBriefDeliveryStore();
      const telegram = fakeTelegram({
        'user-2': [new TelegramSendError('rate-limited', 'Too Many Requests')],
      });
      await expect(
        apiProcess(store, telegram, ['user-1', 'user-2']).service.sendAll(
          atWake,
        ),
      ).rejects.toThrow(/retry/);

      const restarted = apiProcess(store, telegram, ['user-1', 'user-2']);
      await expect(
        restarted.service.sendAll(minutesAfterWake(1)),
      ).resolves.toEqual({ sent: 1, skipped: 1 });
      expect(telegram.delivered).toEqual(['user-1', 'user-2']);
    });

    it('a user whose send timed out (it may have arrived) is not resent when the job retries for another user, in the same process', async () => {
      const store = new MemoryBriefDeliveryStore();
      const telegram = fakeTelegram({
        'user-2': [new TelegramSendError('not-sent', 'EAI_AGAIN')],
        'user-3': [new TelegramSendError('ambiguous', 'timed out')],
      });
      const api = apiProcess(store, telegram, ['user-1', 'user-2', 'user-3']);
      await expect(api.service.sendAll(atWake)).rejects.toThrow(
        /not delivered to 1 user\(s\)/,
      );

      await expect(api.service.sendAll(twoMinLater)).resolves.toEqual({
        sent: 1,
        skipped: 2,
      });
      expect(telegram.delivered).toEqual(['user-1', 'user-2']);
    });
  });
});

describe('istDay', () => {
  it('switches day at 00:00 IST, which is 18:30 UTC', () => {
    expect(istDay(new Date('2026-11-22T18:29:59Z'))).toBe('2026-11-22');
    expect(istDay(new Date('2026-11-22T18:30:00Z'))).toBe('2026-11-23');
  });
});
