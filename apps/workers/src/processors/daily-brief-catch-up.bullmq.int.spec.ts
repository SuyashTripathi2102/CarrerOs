import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { queueMissedBrief } from './daily-brief.processor';

/**
 * B4a under real BullMQ: two starts close together on one IST day queue ONE catch-up brief (the job
 * id is per day), and a start the next day queues another.
 *
 * Needs a THROWAWAY Redis, never a live one: B4_INT_REDIS_URL, not the application's REDIS_URL, not
 * port 6379, and marked careeros:throwaway = b4. It uses its own queue and removes it at the end.
 * Without the variable the suite is skipped.
 */
const REDIS = process.env.B4_INT_REDIS_URL;
const describeRedis = REDIS ? describe : describe.skip;

describeRedis('brief catch-up under real BullMQ (B4a)', () => {
  let probe: IORedis;
  let queueConnection: IORedis;
  let queue: Queue;

  beforeAll(async () => {
    if (
      REDIS === process.env.REDIS_URL ||
      new URL(REDIS as string).port === '6379' ||
      new URL(REDIS as string).port === ''
    ) {
      throw new Error(
        'refusing to run: B4_INT_REDIS_URL is the application Redis, or on its port',
      );
    }
    probe = new IORedis(REDIS as string, { maxRetriesPerRequest: null });
    if ((await probe.get('careeros:throwaway')) !== 'b4') {
      throw new Error(
        'refusing to run: this Redis is not marked careeros:throwaway = b4',
      );
    }
    queueConnection = new IORedis(REDIS as string, {
      maxRetriesPerRequest: null,
    });
    queue = new Queue('b4-int-daily-brief', { connection: queueConnection });
  });
  afterAll(async () => {
    await queue?.obliterate({ force: true });
    await queue?.close();
    // BullMQ does not close a connection it was given: quit it, or jest waits forever.
    await queueConnection?.quit();
    await probe?.quit();
  });
  beforeEach(() =>
    jest.spyOn(console, 'log').mockImplementation(() => undefined),
  );
  afterEach(() => jest.restoreAllMocks());

  it('two starts on one IST day queue one catch-up; the next day queues another', async () => {
    const opts = { attempts: 6, removeOnComplete: true, removeOnFail: true };
    await queueMissedBrief(queue, new Date('2026-11-24T06:01:00Z'), opts);
    await queueMissedBrief(queue, new Date('2026-11-24T06:20:00Z'), opts);
    expect((await queue.getWaiting()).map((j) => j.id)).toEqual([
      'brief-catch-up-2026-11-24',
    ]);

    await queueMissedBrief(queue, new Date('2026-11-25T03:00:00Z'), opts);
    expect((await queue.getWaiting()).map((j) => j.id).sort()).toEqual([
      'brief-catch-up-2026-11-24',
      'brief-catch-up-2026-11-25',
    ]);
    expect(
      (await queue.getWaiting()).every((j) => j.name === 'scheduled'),
    ).toBe(true);
  });
});
