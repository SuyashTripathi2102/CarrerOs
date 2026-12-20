const mockUpsert = jest.fn((..._args: unknown[]) => Promise.resolve());
const mockAdd = jest.fn((..._args: unknown[]) => Promise.resolve());

jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({
    upsertJobScheduler: mockUpsert,
    add: mockAdd,
    close: () => Promise.resolve(),
  })),
  Worker: jest.fn(),
}));
jest.mock('../queues/connection', () => ({
  createRedisConnection: () => ({}),
}));

// The same parser and version BullMQ uses to compute the next run.
import { parseExpression } from 'cron-parser';
import {
  ensureDailyBriefSchedule,
  istClock,
  queueMissedBrief,
} from './daily-brief.processor';

/**
 * The brief was labelled "02:30 UTC = 08:00 IST" but BullMQ read the pattern in
 * server-local time, so on the IST laptop it fired at 02:30 IST (measured from
 * source_trust.computedAt, which the brief refreshes just before sending).
 */
describe('daily brief schedule', () => {
  beforeAll(async () => {
    mockUpsert.mockClear();
    // 05:30 IST: before the brief's time, so no catch-up is queued.
    await ensureDailyBriefSchedule(new Date('2026-11-10T00:00:00Z'));
  });

  const repeatFor = (id: string) =>
    mockUpsert.mock.calls.find((c) => c[0] === id)?.[1] as {
      pattern: string;
      tz?: string;
    };

  const nextUtcHourMinute = (repeat: { pattern: string; tz?: string }) => {
    const next = parseExpression(repeat.pattern, {
      tz: repeat.tz,
      currentDate: new Date('2026-11-10T00:00:00Z'),
    })
      .next()
      .toDate();
    return `${next.getUTCHours()}:${String(next.getUTCMinutes()).padStart(2, '0')}`;
  };

  it('names its timezone instead of depending on the server clock', () => {
    expect(repeatFor('daily-brief-8am-ist').tz).toBe('Asia/Kolkata');
    expect(repeatFor('consider-digest-2pm-ist').tz).toBe('Asia/Kolkata');
  });

  it('sends the morning brief at 08:00 IST (02:30 UTC)', () => {
    expect(nextUtcHourMinute(repeatFor('daily-brief-8am-ist'))).toBe('2:30');
  });

  it('sends the CONSIDER digest at 14:00 IST (08:30 UTC)', () => {
    expect(nextUtcHourMinute(repeatFor('consider-digest-2pm-ist'))).toBe(
      '8:30',
    );
  });
});

describe('a brief missed while the workers were down is caught up (B4a)', () => {
  const OPTS = { attempts: 6 };
  const at = (utc: string) => new Date(utc);
  beforeEach(() => {
    mockAdd.mockClear();
    mockUpsert.mockClear();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads the IST day and hour, switching day at 18:30 UTC', () => {
    expect(istClock(at('2026-11-24T02:30:00Z'))).toEqual({
      day: '2026-11-24',
      hour: 8,
    });
    expect(istClock(at('2026-11-24T18:29:59Z'))).toEqual({
      day: '2026-11-24',
      hour: 23,
    });
    expect(istClock(at('2026-11-24T18:30:00Z'))).toEqual({
      day: '2026-11-25',
      hour: 0,
    });
  });

  it.each([
    ['07:59 IST, before the brief time', '2026-11-24T02:29:00Z', false],
    ['08:00 IST', '2026-11-24T02:30:00Z', true],
    [
      '11:31 IST (24 Nov: the services came back after the brief time)',
      '2026-11-24T06:01:00Z',
      true,
    ],
    ['20:59 IST', '2026-11-24T15:29:00Z', true],
    [
      '21:00 IST, too late to send a morning brief',
      '2026-11-24T15:30:00Z',
      false,
    ],
  ])('a start at %s queues a catch-up: %s', async (_, utc, queued) => {
    await expect(
      queueMissedBrief({ add: mockAdd }, at(utc), OPTS),
    ).resolves.toBe(queued);
    expect(mockAdd).toHaveBeenCalledTimes(queued ? 1 : 0);
  });

  it('the catch-up is the ordinary brief job, with one job id per IST day', async () => {
    await queueMissedBrief({ add: mockAdd }, at('2026-11-24T06:01:00Z'), OPTS);
    expect(mockAdd).toHaveBeenCalledWith(
      'scheduled',
      {},
      { attempts: 6, jobId: 'brief-catch-up-2026-11-24' },
    );
  });

  it('ensureDailyBriefSchedule registers both schedules, then queues the catch-up', async () => {
    await ensureDailyBriefSchedule(at('2026-11-24T06:01:00Z'));
    expect(mockUpsert).toHaveBeenCalledTimes(2);
    expect(mockAdd).toHaveBeenCalledTimes(1);
    const [, , opts] = mockAdd.mock.calls[0] as [
      string,
      object,
      { jobId: string; attempts: number },
    ];
    expect(opts.jobId).toBe('brief-catch-up-2026-11-24');
    expect(opts.attempts).toBe(6);
  });

  it('no catch-up for the 14:00 digest: only the brief job is ever added', async () => {
    await ensureDailyBriefSchedule(at('2026-11-24T10:00:00Z'));
    expect(mockAdd.mock.calls.map((c) => c[0])).toEqual(['scheduled']);
  });
});
