import {
  SUMMARY_ABOVE,
  SUMMARY_MAX_ITEMS,
  parseSummary,
  planSummary,
} from './alert-corrections';
import {
  CORRECTION_TEXT_MAX,
  summaryText,
  type SummaryLine,
} from './notifications.service';

/**
 * Option 2, slice S3 (design revision 7.2, approved 2 Dec 2026, 5.5), with no database: the
 * forming decision (B1), the summary record check (B7) and the summary text (K44). Every name
 * is fictional.
 */

describe('planSummary (B1)', () => {
  it.each([
    [0, 'none'],
    [3, 'none'],
    [4, 'form'],
    [SUMMARY_MAX_ITEMS, 'form'],
  ] as const)(
    '%i corrections that can be sent, none waiting: %s',
    (sendable, decision) => {
      expect(planSummary({ waits: false, sendable })).toBe(decision);
    },
  );

  it('one correction waiting on an alert in flight: the whole group waits, whatever the count', () => {
    expect(planSummary({ waits: true, sendable: 10 })).toBe('wait');
    expect(planSummary({ waits: true, sendable: 0 })).toBe('wait');
  });

  it('the threshold is "more than 3"', () => {
    expect(SUMMARY_ABOVE).toBe(3);
  });
});

describe('parseSummary (B7)', () => {
  // S4 (plan r4, 4.3; acceptance criterion 2): fictional ids in the formats the writers
  // produce, a cuid for notification rows and jobs here, a UUID v4 for the match (the guard
  // inserts matches with randomUUID()). Production behaviour is unchanged by this fixture.
  const item = {
    correctionId: 'cfixturecorrection0000001',
    correctsMatchId: '3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f',
    jobId: 'cfixturejob00000000000001',
    alertRowIds: ['cfixturealertrow000000001', 'cfixturealertrow000000002'],
    createdAt: '2026-12-01T10:00:00.000Z',
  };

  it('a well-formed item list', () => {
    expect(parseSummary({ items: [item] })).toEqual({
      ok: true,
      items: [item],
    });
  });

  it.each<[string, unknown]>([
    ['no payload', null],
    ['no item list', {}],
    ['an empty list', { items: [] }],
    ['a list that is not a list', { items: 'x' }],
    ['more than 20 items', { items: Array.from({ length: 21 }, () => item) }],
    ['an item that is not an object', { items: ['x'] }],
    ['an item with no match', { items: [{ ...item, correctsMatchId: '' }] }],
    ['an item with no alert rows', { items: [{ ...item, alertRowIds: [] }] }],
    [
      'an item with a bad alert row',
      { items: [{ ...item, alertRowIds: [1] }] },
    ],
    [
      'an item with a bad time',
      { items: [{ ...item, createdAt: '2026-12-01' }] },
    ],
  ])('malformed: %s', (_, payload) => {
    expect(parseSummary(payload).ok).toBe(false);
  });
});

describe('summaryText (K44)', () => {
  const line = (over: Partial<SummaryLine> = {}): SummaryLine => ({
    wording: 'plain',
    verdict: 'CONSIDER',
    reason: 'missing only Kafka — learnable\nseniority mismatch',
    title: 'Backend Engineer',
    company: 'Fictional Co',
    detailsUrl: 'https://dash.example.invalid/jobs/job1',
    ...over,
  });

  it('both sections, exactly as approved', () => {
    expect(
      summaryText([
        line(),
        line({
          wording: 'if-you-saw',
          verdict: 'SKIP',
          reason: 'not a development role',
          title: 'Data Engineer',
          detailsUrl: 'https://dash.example.invalid/jobs/job2',
        }),
      ]),
    ).toBe(
      [
        '⚠️ <b>Update: 2 jobs are no longer an APPLY</b>',
        '',
        'We sent you these jobs as ✅ APPLY. Each has been checked again:',
        '',
        '• <b>Backend Engineer</b>, Fictional Co: now <b>🤔 CONSIDER</b>',
        '  missing only Kafka — learnable',
        '  Details: https://dash.example.invalid/jobs/job1',
        '',
        'If you saw our earlier alert for any of these jobs, it no longer holds:',
        '',
        '• <b>Data Engineer</b>, Fictional Co: now <b>❌ SKIP</b>',
        '  not a development role',
        '  Details: https://dash.example.invalid/jobs/job2',
      ].join('\n'),
    );
  });

  it('one section only; "1 job is"; no reason line without a reason; no Details line without a dashboard', () => {
    expect(
      summaryText([
        line({
          wording: 'if-you-saw',
          verdict: 'NEEDS_REVIEW',
          reason: null,
          detailsUrl: null,
        }),
      ]),
    ).toBe(
      [
        '⚠️ <b>Update: 1 job is no longer an APPLY</b>',
        '',
        'If you saw our earlier alert for any of these jobs, it no longer holds:',
        '',
        '• <b>Backend Engineer</b>, Fictional Co: now <b>🔎 NEEDS REVIEW</b>',
      ].join('\n'),
    );
  });

  it('the lines of a section keep the order they were given in', () => {
    const text = summaryText([
      line({ title: 'First' }),
      line({ title: 'Second' }),
      line({ title: 'Third' }),
    ]);
    expect(text.indexOf('First')).toBeLessThan(text.indexOf('Second'));
    expect(text.indexOf('Second')).toBeLessThan(text.indexOf('Third'));
  });

  it('escapes the title, the company, the reason and the URL; the only tags are the template own', () => {
    const text = summaryText([
      line({
        title: 'C++ & <Rust> Engineer',
        company: 'A&B <Labs>',
        reason: 'needs <b>Go</b> & SQL',
        detailsUrl: 'https://dash.example.invalid/jobs/x?a=1&b=<2>',
      }),
    ]);
    expect(text).toContain(
      '• <b>C++ &amp; &lt;Rust&gt; Engineer</b>, A&amp;B &lt;Labs&gt;: now',
    );
    expect(text).toContain('  needs &lt;b&gt;Go&lt;/b&gt; &amp; SQL');
    expect(text).toContain(
      '  Details: https://dash.example.invalid/jobs/x?a=1&amp;b=&lt;2&gt;',
    );
    expect(text.match(/<[^>]*>/g)?.every((t) => /^<\/?b>$/.test(t))).toBe(true);
  });

  it('the reason is the first line, cut at a sentence boundary to 200 characters', () => {
    const long = `${'A complete sentence that keeps going. '.repeat(10)}Tail`;
    const text = summaryText([line({ reason: `${long}\nsecond line` })]);
    const reasonLine = text.split('\n').find((l) => l.startsWith('  A'))!;
    expect(reasonLine.length - 2).toBeLessThanOrEqual(200);
    expect(reasonLine.endsWith('.') || reasonLine.endsWith('…')).toBe(true);
    expect(text).not.toContain('second line');
  });

  describe('the cap (4000, on the escaped text): the first tier that fits', () => {
    const many = (over: (i: number) => Partial<SummaryLine>) =>
      Array.from({ length: SUMMARY_MAX_ITEMS }, (_, i) =>
        line({ title: `Job ${i}`, ...over(i) }),
      );

    it('tier 1: everything, when it fits', () => {
      const text = summaryText(many(() => ({})));
      expect(text.length).toBeLessThanOrEqual(CORRECTION_TEXT_MAX);
      expect(text).toContain('Details:');
      expect(text).toContain('missing only Kafka');
    });

    it('tier 2: the Details lines are dropped first', () => {
      const text = summaryText(
        many((i) => ({
          detailsUrl: `https://dash.example.invalid/jobs/${'x'.repeat(150)}${i}`,
        })),
      );
      expect(text.length).toBeLessThanOrEqual(CORRECTION_TEXT_MAX);
      expect(text).not.toContain('Details:');
      expect(text).toContain('missing only Kafka');
    });

    it('tier 3: then the reasons', () => {
      const text = summaryText(
        many(() => ({ reason: `${'Reason words here. '.repeat(10)}` })),
      );
      expect(text.length).toBeLessThanOrEqual(CORRECTION_TEXT_MAX);
      expect(text).not.toContain('Details:');
      expect(text).not.toContain('Reason words');
      expect(text).toContain('<b>Job 19</b>');
    });

    it('tier 4: then every title and company is cut to the same length', () => {
      const text = summaryText(
        many((i) => ({
          title: `T${i}${'t'.repeat(300)}`,
          company: 'c'.repeat(300),
        })),
      );
      expect(text.length).toBeLessThanOrEqual(CORRECTION_TEXT_MAX);
      expect(text).toContain('…');
      expect((text.match(/^• /gm) ?? []).length).toBe(SUMMARY_MAX_ITEMS);
    });

    it('the worst case fits: 20 lines in both sections, titles and companies of 300 escaped "&"s', () => {
      const text = summaryText(
        many((i) => ({
          wording: i % 2 ? 'plain' : 'if-you-saw',
          verdict: 'NEEDS_REVIEW',
          title: '&'.repeat(5000),
          company: '&'.repeat(5000),
          reason: '&'.repeat(5000),
          detailsUrl: `https://dash.example.invalid/${'&'.repeat(5000)}`,
        })),
      );
      expect(text.length).toBeLessThanOrEqual(CORRECTION_TEXT_MAX);
      expect((text.match(/^• /gm) ?? []).length).toBe(SUMMARY_MAX_ITEMS);
      expect(text).toContain('We sent you these jobs as ✅ APPLY.');
      expect(text).toContain('If you saw our earlier alert');
      // No broken entity: every "&" starts one of the entities escapeHtml writes.
      expect(text).not.toMatch(/&(?!(amp|lt|gt);)/);
    });
  });
});
