import { isApplyToday } from './today.pure';

/** Stale-job suppression, phase A: Today says "Apply to X" only about a recently seen APPLY. */
describe('isApplyToday', () => {
  it('is true only for an evaluated APPLY that a crawl listed recently', () => {
    expect(isApplyToday({ state: 'APPLY', freshness: 'RECENTLY_SEEN' })).toBe(
      true,
    );
  });

  it('is false for an unverified or closed APPLY', () => {
    expect(isApplyToday({ state: 'APPLY', freshness: 'UNVERIFIED' })).toBe(
      false,
    );
    expect(isApplyToday({ state: 'APPLY', freshness: 'CLOSED' })).toBe(false);
  });

  it('is false when freshness is unknown: the claim needs the evidence', () => {
    expect(isApplyToday({ state: 'APPLY' })).toBe(false);
  });

  it('is false for anything that is not an APPLY, however fresh', () => {
    for (const state of ['CONSIDER', 'POTENTIAL', 'REFUSED']) {
      expect(isApplyToday({ state, freshness: 'RECENTLY_SEEN' })).toBe(false);
    }
  });
});
