import {
  CORRECTION_WINDOW_MS,
  classifyCoveredRow,
  planCorrection,
  type CorrectionFacts,
  type CoveredRowKind,
} from './alert-corrections';
import { parseDelivery, type DeliveryStatus } from './alert-delivery';
import { CORRECTION_TEXT_MAX, correctionText } from './notifications.service';

/**
 * Option 2, slice S2 (design revision 7.1, 5.2), with no database: the send pass's checks
 * in their order, the wording rule, and the text (K33). Every name is fictional.
 */

const NOW = new Date('2026-11-27T10:00:00.000Z');

function facts(over: Partial<CorrectionFacts> = {}): CorrectionFacts {
  return {
    verdict: 'CONSIDER',
    rows: [{ alertRowId: 'a', kind: 'arrived' }],
    createdAt: new Date(NOW.getTime() - 31 * 60_000),
    now: NOW,
    actedOn: false,
    configured: true,
    held: null,
    ...over,
  };
}

const rows = (...kinds: CoveredRowKind[]) =>
  kinds.map((kind, i) => ({ alertRowId: `r${i}`, kind }));

describe('classifyCoveredRow', () => {
  const record = (status: DeliveryStatus, minutesAgo = 1) =>
    parseDelivery({
      delivery: {
        status,
        attempts: 1,
        version: 2,
        updatedAt: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(),
      },
    });

  it.each([
    ['SENT', 'arrived'],
    ['UNKNOWN', 'maybe'],
    ['QUEUED', 'never-arrived'],
    ['RETRY', 'never-arrived'],
    ['FAILED', 'never-arrived'],
  ] as const)('%s reads as %s', (status, kind) => {
    expect(classifyCoveredRow(record(status), NOW)).toBe(kind);
  });

  it('SENDING for less than 5 minutes is in flight; for more, a dead send', () => {
    expect(classifyCoveredRow(record('SENDING', 4), NOW)).toBe('in-flight');
    expect(classifyCoveredRow(record('SENDING', 6), NOW)).toBe('dead');
  });

  it('a row from before delivery records existed reads as SENT (arrived)', () => {
    expect(classifyCoveredRow(parseDelivery({ matchId: 'm' }), NOW)).toBe(
      'arrived',
    );
  });

  it('a record that cannot be read counts as UNKNOWN (maybe)', () => {
    expect(
      classifyCoveredRow(parseDelivery({ delivery: { status: 'BOGUS' } }), NOW),
    ).toBe('maybe');
  });
});

describe('planCorrection: 5.2 in the design order', () => {
  it('the match row no longer exists: FAILED, nothing settled or released first', () => {
    expect(planCorrection(facts({ verdict: undefined }))).toEqual({
      settle: [],
      release: [],
      outcome: { kind: 'fail', reason: 'match no longer exists' },
    });
  });

  it('APPLY again: FAILED superseded', () => {
    expect(planCorrection(facts({ verdict: 'APPLY' })).outcome).toEqual({
      kind: 'fail',
      reason: 'superseded: APPLY again',
    });
  });

  it.each([null, 'SOMETHING_ELSE'])(
    'a verdict of %p: FAILED, match has no verdict (A8)',
    (verdict) => {
      expect(planCorrection(facts({ verdict })).outcome).toEqual({
        kind: 'fail',
        reason: 'match has no verdict',
      });
    },
  );

  it.each(['CONSIDER', 'SKIP', 'NEEDS_REVIEW'])(
    '%s is still eligible: sent',
    (verdict) => {
      expect(planCorrection(facts({ verdict })).outcome).toEqual({
        kind: 'send',
        wording: 'plain',
      });
    },
  );

  it('APPLY again beats a covered alert still in flight', () => {
    expect(
      planCorrection(facts({ verdict: 'APPLY', rows: rows('in-flight') }))
        .outcome.kind,
    ).toBe('fail');
  });

  it('a covered alert in flight: wait, and nothing is settled or released', () => {
    expect(
      planCorrection(
        facts({ rows: rows('in-flight', 'dead', 'never-arrived') }),
      ),
    ).toEqual({
      settle: [],
      release: [],
      outcome: { kind: 'wait', reason: 'a covered alert is still being sent' },
    });
  });

  it('a wait on an alert in flight beats expiry', () => {
    const old = new Date(NOW.getTime() - CORRECTION_WINDOW_MS - 1);
    expect(
      planCorrection(facts({ rows: rows('in-flight'), createdAt: old })).outcome
        .kind,
    ).toBe('wait');
  });

  it('a dead send is settled and counts as UNKNOWN; rows that never arrived are released', () => {
    expect(
      planCorrection(facts({ rows: rows('dead', 'never-arrived') })),
    ).toEqual({
      settle: ['r0'],
      release: ['r1'],
      outcome: { kind: 'send', wording: 'if-you-saw' },
    });
  });

  it('no covered row left: FAILED, alert never arrived', () => {
    expect(
      planCorrection(facts({ rows: rows('never-arrived', 'never-arrived') })),
    ).toEqual({
      settle: [],
      release: ['r0', 'r1'],
      outcome: { kind: 'fail', reason: 'alert never arrived' },
    });
  });

  it('older than 48 h: FAILED expired; at exactly 48 h it is still sent', () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms);
    expect(
      planCorrection(facts({ createdAt: at(CORRECTION_WINDOW_MS + 1) }))
        .outcome,
    ).toEqual({ kind: 'fail', reason: 'expired' });
    expect(
      planCorrection(facts({ createdAt: at(CORRECTION_WINDOW_MS) })).outcome
        .kind,
    ).toBe('send');
  });

  it('acted on: FAILED already acted on; expiry is checked first', () => {
    expect(planCorrection(facts({ actedOn: true })).outcome).toEqual({
      kind: 'fail',
      reason: 'already acted on',
    });
    const old = new Date(NOW.getTime() - CORRECTION_WINDOW_MS - 1);
    expect(
      planCorrection(facts({ actedOn: true, createdAt: old })).outcome,
    ).toEqual({ kind: 'fail', reason: 'expired' });
  });

  it('held: wait, after the rows that never arrived are released', () => {
    expect(
      planCorrection(
        facts({ held: 'refused', rows: rows('arrived', 'never-arrived') }),
      ),
    ).toEqual({
      settle: [],
      release: ['r1'],
      outcome: { kind: 'wait', reason: 'sending is held: refused' },
    });
  });

  it('a FAILED check beats held', () => {
    expect(
      planCorrection(facts({ held: 'refused', actedOn: true })).outcome.kind,
    ).toBe('fail');
  });

  it('no Telegram configured: recorded in-app (A4); a held reason is ignored then', () => {
    expect(
      planCorrection(facts({ configured: false, held: 'refused' })).outcome,
    ).toEqual({ kind: 'in-app', wording: 'plain' });
  });

  it('wording: plain if any row arrived; if-you-saw only when every row is UNKNOWN or unreadable', () => {
    expect(
      planCorrection(facts({ rows: rows('maybe', 'arrived') })).outcome,
    ).toEqual({ kind: 'send', wording: 'plain' });
    expect(
      planCorrection(facts({ rows: rows('maybe', 'maybe') })).outcome,
    ).toEqual({ kind: 'send', wording: 'if-you-saw' });
  });
});

describe('correctionText (K33)', () => {
  const base = {
    wording: 'plain' as const,
    verdict: 'CONSIDER',
    reason: 'missing only Kafka — learnable\nseniority mismatch',
    title: 'Backend Engineer',
    company: 'Fictional Co',
    detailsUrl: 'https://dash.example.invalid/jobs/job1',
  };

  it('the plain text, exactly as approved', () => {
    expect(correctionText(base)).toBe(
      [
        '⚠️ <b>Update: no longer an APPLY</b>',
        '',
        '<b>Backend Engineer</b>',
        'Fictional Co',
        '',
        'We sent you this job as ✅ APPLY. It has been checked again and is now <b>🤔 CONSIDER</b>.',
        '',
        '<b>Why:</b>',
        '• missing only Kafka — learnable',
        '• seniority mismatch',
        '',
        'Details: https://dash.example.invalid/jobs/job1',
      ].join('\n'),
    );
  });

  it('the "if you saw" text, exactly as approved, without a Details line when no dashboard is set', () => {
    expect(
      correctionText({
        ...base,
        wording: 'if-you-saw',
        verdict: 'SKIP',
        reason: 'not a development role',
        detailsUrl: null,
      }),
    ).toBe(
      [
        '⚠️ <b>Update on an earlier alert</b>',
        '',
        '<b>Backend Engineer</b>',
        'Fictional Co',
        '',
        'If you saw our earlier alert telling you to apply for this job: it no longer holds.',
        'It has been checked again and is now <b>❌ SKIP</b>.',
        '',
        '<b>Why:</b>',
        '• not a development role',
      ].join('\n'),
    );
  });

  it('labels: NEEDS_REVIEW', () => {
    expect(correctionText({ ...base, verdict: 'NEEDS_REVIEW' })).toContain(
      'is now <b>🔎 NEEDS REVIEW</b>.',
    );
  });

  it('escapes the title, the company, the reasons and the URL', () => {
    const text = correctionText({
      ...base,
      title: 'C++ & <Rust> Engineer',
      company: 'A&B <Labs>',
      reason: 'needs <b>Go</b> & SQL',
      detailsUrl: 'https://dash.example.invalid/jobs/x?a=1&b=<2>',
    });
    expect(text).toContain('<b>C++ &amp; &lt;Rust&gt; Engineer</b>');
    expect(text).toContain('\nA&amp;B &lt;Labs&gt;\n');
    expect(text).toContain('• needs &lt;b&gt;Go&lt;/b&gt; &amp; SQL');
    expect(text).toContain(
      'Details: https://dash.example.invalid/jobs/x?a=1&amp;b=&lt;2&gt;',
    );
    // The only tags are the template's own.
    expect(text.match(/<[^>]*>/g)?.every((t) => /^<\/?b>$/.test(t))).toBe(true);
  });

  it('the cap is measured on the escaped text, and no escape sequence or tag is cut', () => {
    // Each "&" becomes five characters once escaped, so a cap on the raw text would overflow.
    const sentence = 'R&D & QA & ops & more & less. ';
    for (let n = 1; n <= 200; n += 7) {
      const text = correctionText({
        ...base,
        reason: [sentence.repeat(n), 'a second line'].join('\n'),
      });
      expect(text.length).toBeLessThanOrEqual(CORRECTION_TEXT_MAX);
      // No broken entity: every "&" starts one of the three entities escapeHtml writes.
      expect(text).not.toMatch(/&(?!(amp|lt|gt);)/);
      expect(
        text.endsWith('Details: https://dash.example.invalid/jobs/job1'),
      ).toBe(true);
      expect((text.match(/<b>/g) ?? []).length).toBe(
        (text.match(/<\/b>/g) ?? []).length,
      );
    }
    const long = correctionText({ ...base, reason: sentence.repeat(400) });
    expect(long.length).toBeLessThanOrEqual(CORRECTION_TEXT_MAX);
    expect(long).toContain('<b>Why:</b>');
  });

  it('a very long title or company is shortened before escaping, and the text still fits', () => {
    const text = correctionText({
      ...base,
      title: '&'.repeat(5000),
      company: '<'.repeat(5000),
      reason: 'x '.repeat(3000),
    });
    expect(text.length).toBeLessThanOrEqual(CORRECTION_TEXT_MAX);
    expect(text).not.toMatch(/&(?!(amp|lt|gt);)/);
  });

  it('no reason: no Why section', () => {
    expect(correctionText({ ...base, reason: null })).not.toContain('Why:');
  });

  it('a Details line that cannot fit beside the head is left out; the reasons still fit (review of 1 Dec)', () => {
    const text = correctionText({
      ...base,
      detailsUrl: `https://dash.example.invalid/jobs/${'x'.repeat(5000)}`,
    });
    expect(text.length).toBeLessThanOrEqual(CORRECTION_TEXT_MAX);
    expect(text).not.toContain('Details:');
    expect(text).toContain('• missing only Kafka — learnable');
  });

  it('the worst-case head fits within the cap, for both wordings and every label (review of 1 Dec)', () => {
    for (const wording of ['plain', 'if-you-saw'] as const)
      for (const verdict of ['CONSIDER', 'SKIP', 'NEEDS_REVIEW']) {
        const text = correctionText({
          wording,
          verdict,
          reason: null,
          title: '&'.repeat(5000),
          company: '&'.repeat(5000),
          detailsUrl: null,
        });
        expect(text.length).toBeLessThanOrEqual(CORRECTION_TEXT_MAX);
        expect(text).toContain(wording === 'plain' ? 'APPLY' : 'If you saw');
      }
  });
});
