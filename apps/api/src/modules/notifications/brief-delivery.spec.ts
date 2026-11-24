import {
  claimDecision,
  MemoryBriefDeliveryStore,
  parseBriefRecord,
  PENDING_STALE_MS,
  resolveDayRecord,
  UNREADABLE_DAY_WINDOW_MS,
  type BriefDeliveryStatus,
} from './brief-delivery';

const t0 = new Date('2026-11-23T02:30:00Z');
const later = (ms: number) => new Date(t0.getTime() + ms);
const record = (status: BriefDeliveryStatus) => ({
  status,
  claimedAt: t0.toISOString(),
});

describe('claimDecision: at most one brief per user per IST day', () => {
  it('claims when there is no record yet', () => {
    expect(claimDecision(null, t0)).toBe('claim');
  });

  it.each([
    ['RETRY', 'claim'],
    ['FAILED', 'claim'],
    ['SENT', 'already-sent'],
    ['SENDING', 'possibly-sent'],
    ['UNKNOWN', 'possibly-sent'],
  ] as const)('%s -> %s, whatever its age', (status, decision) => {
    expect(claimDecision(record(status), t0)).toBe(decision);
    expect(claimDecision(record(status), later(24 * 3_600_000))).toBe(decision);
  });

  it('a fresh PENDING belongs to a live attempt; a stale one may be claimed', () => {
    expect(claimDecision(record('PENDING'), later(PENDING_STALE_MS))).toBe(
      'in-progress',
    );
    expect(claimDecision(record('PENDING'), later(PENDING_STALE_MS + 1))).toBe(
      'claim',
    );
  });

  it('an unreadable status is treated as possibly delivered (never resent)', () => {
    expect(
      claimDecision(
        { status: 'BOGUS' as BriefDeliveryStatus, claimedAt: t0.toISOString() },
        t0,
      ),
    ).toBe('possibly-sent');
  });
});

describe('MemoryBriefDeliveryStore: the same rules as the Postgres store', () => {
  it('only the current claim token can move PENDING to SENDING or settle it', async () => {
    const store = new MemoryBriefDeliveryStore();
    const first = await store.claim('u', '2026-11-23', t0);
    expect(first.claimed).toBe(true);
    const second = await store.claim(
      'u',
      '2026-11-23',
      later(PENDING_STALE_MS + 1),
    );
    expect(second.claimed).toBe(true);
    if (!first.claimed || !second.claimed) throw new Error('unreachable');

    expect(await store.markSending('u', '2026-11-23', first.token, t0)).toBe(
      false,
    );
    await store.settle('u', '2026-11-23', first.token, 'RETRY', t0);
    expect(store.record('u', '2026-11-23')?.status).toBe('PENDING');

    expect(await store.markSending('u', '2026-11-23', second.token, t0)).toBe(
      true,
    );
    expect(store.record('u', '2026-11-23')?.attempts).toBe(2);
    expect(store.rows).toHaveLength(1);
  });

  it('keeps each IST day separate', async () => {
    const store = new MemoryBriefDeliveryStore();
    const a = await store.claim('u', '2026-11-23', t0);
    if (!a.claimed) throw new Error('unreachable');
    await store.settle('u', '2026-11-23', a.token, 'SENT', t0);
    expect((await store.claim('u', '2026-11-23', t0)).claimed).toBe(false);
    expect((await store.claim('u', '2026-11-24', t0)).claimed).toBe(true);
  });
});

describe('parseBriefRecord: every field is checked', () => {
  const good = {
    kind: 'daily-brief',
    day: '2026-11-23',
    status: 'SENT',
    token: 'token-1',
    claimedAt: t0.toISOString(),
    updatedAt: t0.toISOString(),
    attempts: 1,
  };

  it('reads a full record', () => {
    expect(parseBriefRecord(good)).toEqual({ ok: true, record: good });
  });

  it.each([
    ['not an object', [good]],
    ['not an object', 'SENT'],
    ['not an object', null],
    ['kind', { ...good, kind: 'other' }],
    ['day', { ...good, day: '23 Nov' }],
    ['status', { ...good, status: 'DELIVERED' }],
    ['token', { ...good, token: '' }],
    ['claimedAt', { ...good, claimedAt: 'yesterday-ish' }],
    ['updatedAt', { ...good, updatedAt: undefined }],
    ['attempts', { ...good, attempts: 0 }],
    ['attempts', { ...good, attempts: 1.5 }],
  ])('refuses a bad %s', (problem, payload) => {
    expect(parseBriefRecord(payload)).toEqual({ ok: false, problem });
  });
});

describe('resolveDayRecord: fails closed', () => {
  const day = '2026-11-23';
  const wallNow = new Date('2026-11-24T00:00:00Z');
  const full = (d: string) => ({
    kind: 'daily-brief',
    day: d,
    status: 'SENT',
    token: 't',
    claimedAt: t0.toISOString(),
    updatedAt: t0.toISOString(),
    attempts: 1,
  });
  const row = (id: string, payload: unknown, createdAt = wallNow) => ({
    id,
    payload,
    createdAt,
  });

  it('no row for the day is no record', () => {
    expect(
      resolveDayRecord([row('a', full('2026-11-22'))], day, wallNow),
    ).toEqual({
      kind: 'none',
    });
  });

  it('one full row is the record', () => {
    expect(resolveDayRecord([row('a', full(day))], day, wallNow)).toMatchObject(
      {
        kind: 'one',
        id: 'a',
      },
    );
  });

  it("a row for the day that does not read as a record holds the day: it is never 'none'", () => {
    expect(
      resolveDayRecord([row('a', { kind: 'daily-brief', day })], day, wallNow),
    ).toEqual({ kind: 'malformed', problem: 'record a: status' });
  });

  it('two rows for one day hold it', () => {
    expect(
      resolveDayRecord(
        [row('a', full(day)), row('b', full(day))],
        day,
        wallNow,
      ),
    ).toEqual({ kind: 'malformed', problem: '2 records for 2026-11-23' });
  });

  it('a row with an unreadable day holds the day only while it is recent', () => {
    const noDay = { kind: 'daily-brief', status: 'SENT' };
    expect(resolveDayRecord([row('a', noDay)], day, wallNow)).toEqual({
      kind: 'malformed',
      problem: 'record a: day unreadable',
    });
    const old = new Date(wallNow.getTime() - UNREADABLE_DAY_WINDOW_MS - 1);
    expect(resolveDayRecord([row('a', noDay, old)], day, wallNow)).toEqual({
      kind: 'none',
    });
  });

  it('a malformed row of another readable day is ignored', () => {
    expect(
      resolveDayRecord(
        [
          row('a', { kind: 'daily-brief', day: '2026-11-22' }),
          row('b', full(day)),
        ],
        day,
        wallNow,
      ),
    ).toMatchObject({ kind: 'one', id: 'b' });
  });
});
