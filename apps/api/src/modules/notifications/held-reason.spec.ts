import { Logger } from '@nestjs/common';
import { decide, type DecisionInput } from './decision';
import { NotificationsService, summaryText } from './notifications.service';

/**
 * Where a held or corrected job's reason is shown as ONE line (a correction summary's line, and the
 * hold log), that line must be the reason it is held, not a positive. decide() lists the positives
 * first ("strong resume match (95%)") and its blockers last, each marked "⚠", so the first line
 * alone can contradict the verdict. Every reason here is built by the real decide(). Fictional.
 */
const input = (over: Partial<DecisionInput> = {}): DecisionInput => ({
  opportunityScore: 80,
  resumeMatch: 95,
  missingSkills: [],
  modules: [{ module: 'experienceFit', score: 50, weight: 1, reason: 'n/a' }],
  ageDays: 3,
  ...over,
});
const reasonOf = (over: Partial<DecisionInput>) =>
  decide(input(over)).reasons.join('\n');

const JAVA_HOLD = reasonOf({
  requirements: {
    status: 'READ',
    missingMandatory: ['Java'],
    missingOptional: [],
  },
  candidateSkills: ['Node.js'],
});
const STALE = reasonOf({ ageDays: 90 });
const SENIORITY = reasonOf({
  modules: [{ module: 'experienceFit', score: 20, weight: 1, reason: 'n/a' }],
});

const summaryLineFor = (reason: string | null, verdict = 'CONSIDER') =>
  summaryText([
    {
      wording: 'plain',
      verdict,
      reason,
      title: 'Backend Engineer',
      company: 'Fictional Co',
      detailsUrl: null,
    },
  ])
    .split('\n')
    .find((l) => l.startsWith('  ') && !l.startsWith('  Details'))
    ?.trim();

describe('a correction summary shows the reason a job is held, not a positive', () => {
  it('the setup: decide() puts the positive first and the blocker last', () => {
    expect(JAVA_HOLD.split('\n')).toEqual([
      'strong resume match (95%)',
      '⚠ required skill missing: Java',
    ]);
  });

  it.each([
    [
      'a missing required skill (C3)',
      JAVA_HOLD,
      'CONSIDER',
      '⚠ required skill missing: Java',
    ],
    [
      'a stale posting',
      STALE,
      'SKIP',
      '⚠ posted 90d ago — likely stale; hiring probability is low',
    ],
    ['a seniority mismatch', SENIORITY, 'CONSIDER', '⚠ seniority mismatch'],
  ])(
    '%s: the summary line is the blocker',
    (_why, reason, verdict, blocker) => {
      expect(summaryLineFor(reason, verdict)).toBe(blocker);
    },
  );

  it("B16's score line, already first, stays the line", () => {
    const reason = reasonOf({ opportunityScore: 70 });
    expect(summaryLineFor(reason)).toBe(
      '⚠ Opportunity Score 70 is below the 75 needed for APPLY',
    );
  });

  it('a gate refusal (one line, no warning mark) is shown as it is', () => {
    expect(summaryLineFor('not a development role', 'SKIP')).toBe(
      'not a development role',
    );
  });

  it('a reason with no warning line keeps its first line, as before', () => {
    expect(
      summaryLineFor('missing only Kafka — learnable\nseniority mismatch'),
    ).toBe('missing only Kafka — learnable');
  });
});

describe('the hold log names the reason a job is held', () => {
  it('a CONSIDER held by a missing required skill logs the blocker', async () => {
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    const match = {
      id: 'match-1',
      verdict: 'CONSIDER',
      verdictCode: 'TARGET_ROLE_ELIGIBLE',
      verdictReason: JAVA_HOLD,
      opportunityScore: 80,
      notifiedAt: null,
      scoreBreakdown: null,
      job: {
        title: 'Backend Engineer',
        externalId: 'fictional-1',
        companyId: 'company-1',
        country: 'IN',
        location: 'Exampleville',
        postedAt: new Date(),
        firstSeenAt: new Date(),
        company: { name: 'Fictional Co', atsIdentifier: null },
      },
      user: { id: 'user-1', preference: null },
    };
    const prisma = {
      jobMatch: { findUnique: () => Promise.resolve(match) },
      job: { count: () => Promise.resolve(0) },
    };
    const service = new NotificationsService(
      prisma as never,
      { isConfigured: () => true } as never,
      { get: (_key: string, fallback?: unknown) => fallback } as never,
    );

    await expect(service.maybeNotifyMatch('match-1')).resolves.toBe(false);
    const held = log.mock.calls
      .map((c) => String(c[0]))
      .find((m) => m.startsWith('holding notification'));
    expect(held).toContain('⚠ required skill missing: Java');
    expect(held).not.toContain('strong resume match');
    log.mockRestore();
  });
});
