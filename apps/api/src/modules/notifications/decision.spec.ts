import type { Eligibility } from '../matching/role-classification';
import { decide, type DecisionInput } from './decision';

/** Fictional throughout: a strong resume match with nothing for or against it. */
const input = (over: Partial<DecisionInput> = {}): DecisionInput => ({
  opportunityScore: 80,
  resumeMatch: 95,
  missingSkills: [],
  modules: modules(50),
  ageDays: 3,
  ...over,
});
const modules = (experienceFit: number) => [
  { module: 'experienceFit', score: experienceFit, weight: 1, reason: 'n/a' },
  { module: 'freshness', score: 50, weight: 1, reason: 'n/a' },
  { module: 'companyQuality', score: 50, weight: 1, reason: 'n/a' },
];
const eligibility = (over: Partial<Eligibility> = {}): Eligibility => ({
  eligible: true,
  needsReview: false,
  code: 'TARGET_ROLE_ELIGIBLE',
  fit: 'TARGET',
  roleRelevance: 90,
  developmentConfidence: 90,
  targetRoleFit: 90,
  specializationFit: 90,
  capsAtConsider: false,
  reason: 'eligible',
  ...over,
});

const STRONG = 'strong resume match (95%)';
const NO_GAPS = 'no skill gaps detected';
const belowConsider = (score: number) =>
  `⚠ Opportunity Score ${score} is below the 60 needed for CONSIDER`;
const belowApply = (score: number) =>
  `⚠ Opportunity Score ${score} is below the 75 needed for APPLY`;

describe('decide: the reasons say when the score held the verdict back', () => {
  it('SKIP on a low score says so first', () => {
    expect(decide(input({ opportunityScore: 55 }))).toMatchObject({
      verdict: 'SKIP',
      code: 'SCORE_BELOW_BAR',
      reasons: [belowConsider(55), STRONG, NO_GAPS],
    });
  });

  it('CONSIDER on a middle score says what kept it from APPLY', () => {
    expect(decide(input({ opportunityScore: 70 }))).toMatchObject({
      verdict: 'CONSIDER',
      code: 'TARGET_ROLE_ELIGIBLE',
      reasons: [belowApply(70), STRONG, NO_GAPS],
    });
  });

  it('a blocker does not hide that the score caused the SKIP', () => {
    expect(
      decide(input({ opportunityScore: 55, modules: modules(20) })),
    ).toMatchObject({
      verdict: 'SKIP',
      code: 'SCORE_BELOW_BAR',
      reasons: [belowConsider(55), STRONG, NO_GAPS, '⚠ seniority mismatch'],
    });
  });

  it.each([
    [59, 'SKIP', belowConsider(59)],
    [59.4, 'SKIP', belowConsider(59)],
    [59.5, 'CONSIDER', belowApply(60)],
    [60, 'CONSIDER', belowApply(60)],
    [74, 'CONSIDER', belowApply(74)],
    [74.4, 'CONSIDER', belowApply(74)],
  ])('at %s it is %s, with the rounded score', (score, verdict, first) => {
    const d = decide(input({ opportunityScore: score }));
    expect(d.verdict).toBe(verdict);
    expect(d.reasons[0]).toBe(first);
  });

  it('an experience stretch under 75 shows both the score and the stretch', () => {
    const stretch = eligibility({
      capsAtConsider: true,
      reason: 'one year short',
    });
    expect(
      decide(input({ opportunityScore: 70, eligibility: stretch })),
    ).toMatchObject({
      verdict: 'CONSIDER',
      code: 'TARGET_ROLE_EXPERIENCE_STRETCH',
      reasons: [belowApply(70), STRONG, NO_GAPS, '⚠ one year short'],
    });
  });
});

describe('decide: no score line when the score was not the cause', () => {
  it.each([74.5, 75, 80])('APPLY at %s keeps its text', (score) => {
    expect(decide(input({ opportunityScore: score }))).toMatchObject({
      verdict: 'APPLY',
      code: 'TARGET_ROLE_ELIGIBLE',
      reasons: [STRONG, NO_GAPS],
    });
  });

  it('CONSIDER at 75 or more names only the blocker', () => {
    expect(
      decide(input({ opportunityScore: 80, modules: modules(20) })),
    ).toMatchObject({
      verdict: 'CONSIDER',
      reasons: [STRONG, NO_GAPS, '⚠ seniority mismatch'],
    });
  });

  it.each([55, 70, 90])('STALE at %s keeps its own explanation', (score) => {
    expect(
      decide(input({ opportunityScore: score, ageDays: 90 })),
    ).toMatchObject({
      verdict: 'SKIP',
      code: 'STALE',
      reasons: [
        STRONG,
        NO_GAPS,
        '⚠ posted 90d ago — likely stale; hiring probability is low',
      ],
    });
  });

  it.each([55, 70, 90])(
    'a core-stack mismatch at %s keeps its own',
    (score) => {
      expect(
        decide(
          input({
            opportunityScore: score,
            resumeMatch: 40,
            missingSkills: ['A', 'B', 'C', 'D', 'E'],
          }),
        ),
      ).toMatchObject({
        verdict: 'SKIP',
        code: 'CORE_STACK_MISMATCH',
        reasons: [
          '⚠ 5 skill gaps (A, B, C, D…)',
          '⚠ core stack mismatch — 40% match, different specialization',
        ],
      });
    },
  );

  it.each([
    [false, 'SKIP'],
    [true, 'NEEDS_REVIEW'],
  ])(
    'an ineligible role (needsReview %s) keeps only its own reason',
    (needsReview, verdict) => {
      const refused = eligibility({
        eligible: false,
        needsReview,
        code: needsReview ? 'AMBIGUOUS_NEEDS_REVIEW' : 'NOT_DEVELOPMENT',
        reason: 'the gate said so',
      });
      expect(
        decide(input({ opportunityScore: 55, eligibility: refused })),
      ).toMatchObject({ verdict, reasons: ['the gate said so'] });
    },
  );
});
