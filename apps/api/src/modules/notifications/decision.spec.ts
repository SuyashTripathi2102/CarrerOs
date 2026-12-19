import type { Eligibility } from '../matching/role-classification';
import { decide, type DecisionInput, type RequirementCheck } from './decision';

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

/** The C3 skill check. 80 and a 95% match would be APPLY but for the skills. */
describe('decide: with the skill check', () => {
  const SKILLS = ['JavaScript', 'Node.js', 'React.js', 'MySQL'];
  const read = (
    missingMandatory: string[],
    missingOptional: string[] = [],
  ): RequirementCheck => ({
    status: 'READ',
    missingMandatory,
    missingOptional,
  });
  const check = (
    requirements: RequirementCheck,
    over: Partial<DecisionInput> = {},
  ) => decide(input({ requirements, candidateSkills: SKILLS, ...over }));

  describe('mandatory and optional skills', () => {
    it.each([
      [['Java'], '⚠ required skill missing: Java'],
      [
        ['Java', 'Kafka', 'Python'],
        '⚠ required skills missing: Java, Kafka, Python',
      ],
    ])('a missing mandatory skill stops APPLY: %j', (missing, line) => {
      // missingSkills is empty on purpose: the old rule would say APPLY.
      expect(check(read(missing))).toMatchObject({
        verdict: 'CONSIDER',
        reasons: [STRONG, line],
      });
    });

    it('up to three mandatory gaps are no longer "learnable"', () => {
      const missing = ['Java', 'Kafka', 'Python'];
      const d = check(read(missing), { missingSkills: missing });
      expect(d.verdict).toBe('CONSIDER');
      expect(d.reasons.join('\n')).not.toContain('learnable');
    });

    it('optional skills never stop APPLY, however many', () => {
      const optional = ['Docker', 'Kubernetes', 'Terraform', 'Jenkins', 'Helm'];
      expect(
        check(read([], optional), { missingSkills: optional }),
      ).toMatchObject({
        verdict: 'APPLY',
        reasons: [
          STRONG,
          'optional skills missing: Docker, Kubernetes, Terraform, Jenkins…',
        ],
      });
    });

    it('names both kinds when both are missing', () => {
      expect(check(read(['Java'], ['Docker']))).toMatchObject({
        verdict: 'CONSIDER',
        reasons: [
          STRONG,
          'optional skill missing: Docker',
          '⚠ required skill missing: Java',
        ],
      });
    });

    it('nothing missing is APPLY with the usual text', () => {
      expect(check(read([]))).toMatchObject({
        verdict: 'APPLY',
        reasons: [STRONG, NO_GAPS],
      });
    });
  });

  describe('close technologies', () => {
    it('one close gap does not stop APPLY, and stays in the text', () => {
      expect(check(read(['Next.js']))).toMatchObject({
        verdict: 'APPLY',
        reasons: [
          STRONG,
          'required skill missing: Next.js (close to your React.js)',
        ],
      });
    });

    it('a name the table ties to a skill you have is still shown', () => {
      const d = check(read(['Django']), { candidateSkills: ['Python'] });
      expect(d.verdict).toBe('APPLY');
      expect(d.reasons).toContain(
        'required skill missing: Django (close to your Python)',
      );
    });

    it('two close gaps stop APPLY', () => {
      expect(check(read(['Next.js', 'TypeScript']))).toMatchObject({
        verdict: 'CONSIDER',
        reasons: [
          STRONG,
          '⚠ required skills missing: Next.js (close to your React.js), TypeScript (close to your JavaScript)',
        ],
      });
    });

    it('two names for one technology are one gap', () => {
      expect(check(read(['Postgres', 'PostgreSQL'])).verdict).toBe('APPLY');
    });

    it('a close gap does not excuse another one', () => {
      const d = check(read(['Next.js', 'Java']));
      expect(d.verdict).toBe('CONSIDER');
      expect(d.reasons).toContain(
        '⚠ required skills missing: Next.js (close to your React.js), Java',
      );
    });

    it.each([
      ['a whole discipline', 'React Native'],
      ['a name the table does not know', 'Angular'],
    ])('%s is never close: %s', (_why, skill) => {
      expect(check(read([skill]))).toMatchObject({
        verdict: 'CONSIDER',
        reasons: [STRONG, `⚠ required skill missing: ${skill}`],
      });
    });

    it('nothing is close when the candidate skills are unknown', () => {
      const d = check(read(['Next.js']), { candidateSkills: undefined });
      expect(d.verdict).toBe('CONSIDER');
    });

    it('MySQL is not close enough to excuse a required MongoDB', () => {
      expect(check(read(['MongoDB']))).toMatchObject({
        verdict: 'CONSIDER',
        reasons: [STRONG, '⚠ required skill missing: MongoDB'],
      });
    });

    it('MySQL still counts as close to PostgreSQL', () => {
      expect(check(read(['PostgreSQL']))).toMatchObject({
        verdict: 'APPLY',
        reasons: [
          STRONG,
          'required skill missing: PostgreSQL (close to your MySQL)',
        ],
      });
    });
  });

  describe('skillHold says whether the skill check held the job back', () => {
    it.each([
      ['a missing required skill', read(['Java'])],
      ['two close gaps', read(['Next.js', 'TypeScript'])],
      ['unreadable requirements', { status: 'UNREADABLE' } as const],
      ['fields left out', { status: 'FIELDS_MISSING' } as const],
    ])('held: %s', (_why, requirements: RequirementCheck) => {
      expect(check(requirements).skillHold).toBe(true);
    });

    it.each([
      ['nothing missing', read([])],
      ['one close gap', read(['Next.js'])],
      ['only optional skills', read([], ['Docker', 'Helm'])],
      [
        'no required technology',
        { status: 'NONE_STATED', missingOptional: [] } as const,
      ],
    ])('not held: %s', (_why, requirements: RequirementCheck) => {
      expect(check(requirements).skillHold).toBe(false);
    });

    it('a low score with nothing missing is not a skill hold', () => {
      expect(check(read([]), { opportunityScore: 70 })).toMatchObject({
        verdict: 'CONSIDER',
        skillHold: false,
      });
    });

    it('without a skill check there is no such field', () => {
      expect(
        'skillHold' in decide(input({ missingSkills: ['a', 'b', 'c', 'd'] })),
      ).toBe(false);
    });
  });

  describe('incomplete data is not complete data', () => {
    it('a posting that names no required technology may be APPLY', () => {
      expect(
        check({ status: 'NONE_STATED', missingOptional: ['Docker'] }),
      ).toMatchObject({
        verdict: 'APPLY',
        reasons: [
          STRONG,
          'the posting names no required technology',
          'optional skill missing: Docker',
        ],
      });
    });

    it('requirements that could not be read stop APPLY', () => {
      expect(check({ status: 'UNREADABLE' })).toMatchObject({
        verdict: 'CONSIDER',
        reasons: [STRONG, '⚠ the skill requirements could not be read in full'],
      });
    });

    it('fields the AI left out stop APPLY, with their own text', () => {
      expect(check({ status: 'FIELDS_MISSING' })).toMatchObject({
        verdict: 'CONSIDER',
        reasons: [
          STRONG,
          '⚠ required skills are unknown: the skill check came back incomplete',
        ],
      });
    });

    it('an unknown status is treated as not checked', () => {
      const odd = { status: 'SOMETHING_ELSE' } as unknown as RequirementCheck;
      expect(check(odd).verdict).toBe('CONSIDER');
    });
  });

  describe('the other rules still hold', () => {
    it('it never lifts a low score', () => {
      expect(check(read([]), { opportunityScore: 70 })).toMatchObject({
        verdict: 'CONSIDER',
        reasons: [belowApply(70), STRONG, NO_GAPS],
      });
      expect(check(read(['Java']), { opportunityScore: 55 })).toMatchObject({
        verdict: 'SKIP',
        code: 'SCORE_BELOW_BAR',
      });
    });

    it('another blocker still stops APPLY', () => {
      expect(check(read([]), { modules: modules(20) }).verdict).toBe(
        'CONSIDER',
      );
    });

    it('STALE and an ineligible role come first', () => {
      expect(check(read([]), { ageDays: 90 }).code).toBe('STALE');
      const refused = eligibility({
        eligible: false,
        code: 'NOT_DEVELOPMENT',
        reason: 'the gate said so',
      });
      expect(check(read([]), { eligibility: refused })).toMatchObject({
        verdict: 'SKIP',
        reasons: ['the gate said so'],
      });
    });

    it('only mandatory gaps count towards a core-stack mismatch', () => {
      const five = ['Java', 'Kafka', 'Python', 'PHP', 'Scala'];
      const weak = { resumeMatch: 45, missingSkills: five };
      expect(check(read(five), weak).code).toBe('CORE_STACK_MISMATCH');
      expect(check(read([], five), weak).code).not.toBe('CORE_STACK_MISMATCH');
      const none = { status: 'NONE_STATED', missingOptional: five } as const;
      expect(check(none, weak).code).not.toBe('CORE_STACK_MISMATCH');
    });

    it.each([
      ['UNREADABLE', 5],
      ['UNREADABLE', 8],
      ['FIELDS_MISSING', 5],
      ['FIELDS_MISSING', 8],
    ] as const)(
      'unverified gaps are no proof of a core-stack mismatch: %s, %i old gaps',
      (status, count) => {
        const missingSkills = Array.from({ length: count }, (_, i) => `S${i}`);
        const weak = { resumeMatch: 45, missingSkills };
        const d = check({ status }, weak);
        expect(d).toMatchObject({
          verdict: 'CONSIDER',
          code: 'TARGET_ROLE_ELIGIBLE',
        });
        expect(d.reasons.join('\n')).not.toContain('core stack mismatch');
        // The same match without a skill check keeps the old rule.
        expect(decide(input(weak)).code).toBe('CORE_STACK_MISMATCH');
      },
    );
  });
});

describe('decide: without the skill check, the old rule', () => {
  it.each([
    [[], 'APPLY', NO_GAPS],
    [['a', 'b', 'c'], 'APPLY', 'missing only a, b, c — learnable'],
    [['a', 'b', 'c', 'd'], 'CONSIDER', '⚠ 4 skill gaps (a, b, c, d…)'],
  ])('gaps %j: %s', (missingSkills, verdict, line) => {
    const old = decide(input({ missingSkills }));
    expect(old).toMatchObject({ verdict, reasons: [STRONG, line] });
    // The candidate's skills alone change nothing.
    expect(
      decide(input({ missingSkills, candidateSkills: ['React.js'] })),
    ).toEqual(old);
  });
});
