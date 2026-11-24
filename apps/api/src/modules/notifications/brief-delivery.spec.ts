import {
  claimDecision,
  MemoryBriefDeliveryStore,
  PENDING_STALE_MS,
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
    expect(store.records.get('u|2026-11-23')?.status).toBe('PENDING');

    expect(await store.markSending('u', '2026-11-23', second.token, t0)).toBe(
      true,
    );
    expect(store.records.get('u|2026-11-23')?.attempts).toBe(2);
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
