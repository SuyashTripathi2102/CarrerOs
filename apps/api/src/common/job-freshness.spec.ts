import {
  FRESH_WINDOW_HOURS,
  jobFreshness,
  lastSeenAge,
  lastSeenLabel,
  recentlySeenFirstSql,
  recentlySeenSql,
} from './job-freshness';

const NOW = new Date('2026-11-23T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

describe('jobFreshness', () => {
  it('uses a 48-hour window', () => {
    expect(FRESH_WINDOW_HOURS).toBe(48);
  });

  it('is RECENTLY_SEEN up to and including exactly 48 hours', () => {
    expect(
      jobFreshness({ status: 'ACTIVE', lastSeenAt: hoursAgo(0) }, NOW),
    ).toBe('RECENTLY_SEEN');
    expect(
      jobFreshness({ status: 'ACTIVE', lastSeenAt: hoursAgo(48) }, NOW),
    ).toBe('RECENTLY_SEEN');
  });

  it('is UNVERIFIED one millisecond past the window, never CLOSED', () => {
    const justPast = new Date(hoursAgo(48).getTime() - 1);
    expect(jobFreshness({ status: 'ACTIVE', lastSeenAt: justPast }, NOW)).toBe(
      'UNVERIFIED',
    );
    expect(
      jobFreshness({ status: 'ACTIVE', lastSeenAt: hoursAgo(24 * 90) }, NOW),
    ).toBe('UNVERIFIED');
  });

  it('is CLOSED for REMOVED, however recent the sighting', () => {
    expect(
      jobFreshness({ status: 'REMOVED', lastSeenAt: hoursAgo(0) }, NOW),
    ).toBe('CLOSED');
  });

  it('keeps EXPIRED as its own state (the source marked it closed), not CLOSED', () => {
    expect(
      jobFreshness({ status: 'EXPIRED', lastSeenAt: hoursAgo(1) }, NOW),
    ).toBe('EXPIRED');
  });

  it('refuses a status it does not know instead of guessing its meaning', () => {
    expect(() =>
      jobFreshness({ status: 'DRAFT' as never, lastSeenAt: hoursAgo(1) }, NOW),
    ).toThrow('unknown job status DRAFT');
  });

  it('treats a future lastSeenAt as seen now', () => {
    const future = new Date(NOW.getTime() + 5 * 3_600_000);
    expect(jobFreshness({ status: 'ACTIVE', lastSeenAt: future }, NOW)).toBe(
      'RECENTLY_SEEN',
    );
  });
});

describe('lastSeenAge and lastSeenLabel', () => {
  it('never reports a negative age; a future timestamp is age 0 and flagged as clock skew', () => {
    const future = new Date(NOW.getTime() + 2 * 3_600_000);
    expect(lastSeenAge(future, NOW)).toEqual({ hours: 0, clockSkew: true });
    expect(lastSeenLabel(future, NOW)).toBe('last seen within the hour');
  });

  it('reports whole hours, then whole days', () => {
    expect(lastSeenAge(hoursAgo(5.9), NOW)).toEqual({
      hours: 5,
      clockSkew: false,
    });
    expect(lastSeenLabel(hoursAgo(5), NOW)).toBe('last seen 5 h ago');
    expect(lastSeenLabel(hoursAgo(47), NOW)).toBe('last seen 47 h ago');
    expect(lastSeenLabel(hoursAgo(72), NOW)).toBe('last seen 3 days ago');
  });
});

describe('recentlySeenSql', () => {
  it('expresses the same 48-hour window in SQL', () => {
    expect(recentlySeenSql('j').sql).toBe(
      `"j"."lastSeenAt" >= now() - interval '48 hours'`,
    );
    expect(recentlySeenFirstSql('j').sql).toBe(
      `("j"."lastSeenAt" >= now() - interval '48 hours') DESC`,
    );
  });

  it('takes no parameters, so nothing user-supplied reaches the SQL', () => {
    expect(recentlySeenSql('j').values).toEqual([]);
  });

  it('refuses anything but a plain alias', () => {
    expect(() => recentlySeenSql('j"; DROP TABLE jobs; --')).toThrow(
      'not a plain table alias',
    );
    expect(() => recentlySeenSql('J')).toThrow('not a plain table alias');
  });
});
