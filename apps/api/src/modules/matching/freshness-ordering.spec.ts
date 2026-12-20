import { byRecommendation } from './matching.service';

/**
 * Stale-job suppression, phase A: freshness orders WITHIN a recommendation
 * state, never across one. An unverified APPLY sinks below recently seen APPLYs
 * but never below a CONSIDER or an unevaluated candidate.
 */
const item = (
  state: 'APPLY' | 'CONSIDER' | 'POTENTIAL',
  opportunity: number | null,
  freshness?: 'RECENTLY_SEEN' | 'UNVERIFIED',
) => ({ state, opportunity, matchSignal: 50, freshness });

describe('byRecommendation with freshness', () => {
  it('puts a recently seen APPLY above an unverified one, even with a lower score', () => {
    const stale = item('APPLY', 95, 'UNVERIFIED');
    const fresh = item('APPLY', 70, 'RECENTLY_SEEN');
    expect([stale, fresh].sort(byRecommendation)).toEqual([fresh, stale]);
  });

  it('never lets freshness cross states: an unverified APPLY still outranks a fresh CONSIDER', () => {
    const staleApply = item('APPLY', 60, 'UNVERIFIED');
    const freshConsider = item('CONSIDER', 99, 'RECENTLY_SEEN');
    const freshPotential = item('POTENTIAL', null, 'RECENTLY_SEEN');
    expect(
      [freshPotential, freshConsider, staleApply].sort(byRecommendation),
    ).toEqual([staleApply, freshConsider, freshPotential]);
  });

  it('keeps the score order among items of the same freshness', () => {
    const a = item('CONSIDER', 80, 'UNVERIFIED');
    const b = item('CONSIDER', 90, 'UNVERIFIED');
    expect([a, b].sort(byRecommendation)).toEqual([b, a]);
  });

  it('treats an item without freshness as recently seen, so other callers are unchanged', () => {
    const plain = item('APPLY', 70);
    const stale = item('APPLY', 90, 'UNVERIFIED');
    expect([stale, plain].sort(byRecommendation)).toEqual([plain, stale]);
  });
});
