import {
  parseSummary,
  planCorrection,
  type CorrectionFacts,
  type SummaryItem,
} from './alert-corrections';
import { PICK_ORDER_KEYS, formingPickSql } from './notifications.service';

/**
 * Option 2, slice S4 (plan revision 4, approved 3 Dec 2026), with no database: the four
 * duplicate checks and the id formats of a summary (4.3), A7 in planCorrection() (4.2), and the
 * pick's ordering keys (4.4, M78). Every id is fictional, in the formats the writers produce.
 */

/** A fictional cuid: 'c' and 24 lowercase letters or digits. */
const cuid = (tag: string) => `c${tag.padEnd(24, '0')}`;
const uuid = (n: number) =>
  `3f2b8c1e-4d5a-4b6c-9e7f-${String(n).padStart(12, '0')}`;

const item = (n: number, over: Partial<SummaryItem> = {}): SummaryItem => ({
  correctionId: cuid(`correction${n}`),
  correctsMatchId: uuid(n),
  jobId: cuid(`job${n}`),
  alertRowIds: [cuid(`alert${n}a`), cuid(`alert${n}b`)],
  createdAt: '2026-12-01T10:00:00.000Z',
  ...over,
});

const parse = (...items: unknown[]) => parseSummary({ items });

describe('parseSummary: the four duplicate checks (S4, 4.3)', () => {
  it('distinct corrections, matches and alert rows parse', () => {
    expect(parse(item(1), item(2), item(3))).toEqual({
      ok: true,
      items: [item(1), item(2), item(3)],
    });
  });

  it.each<[string, unknown[], string]>([
    [
      'the same correction twice',
      [item(1), item(2, { correctionId: item(1).correctionId })],
      'duplicate correctionId in items 0 and 1',
    ],
    [
      'the same match twice',
      [item(1), item(2), item(3, { correctsMatchId: item(1).correctsMatchId })],
      'duplicate correctsMatchId in items 0 and 2',
    ],
    [
      'the same alert row twice within one item',
      [item(1), item(2, { alertRowIds: [cuid('alert2a'), cuid('alert2a')] })],
      'item 1 lists an alert row twice',
    ],
    [
      'the same alert row under two items',
      [item(1), item(2, { alertRowIds: [cuid('alert2a'), cuid('alert1b')] })],
      'the same alert row in items 0 and 1',
    ],
  ])('refuses %s, naming item positions only', (_, items, problem) => {
    expect(parse(...items)).toEqual({ ok: false, problem });
  });

  it('near misses parse: the same job under two matches is not a duplicate', () => {
    const r = parse(item(1), item(2, { jobId: item(1).jobId }));
    expect(r.ok).toBe(true);
  });

  it('the problem never carries an id', () => {
    const r = parse(item(1), item(2, { correctionId: item(1).correctionId }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).not.toContain(item(1).correctionId);
  });
});

describe('parseSummary: id formats (S4, 4.3)', () => {
  it('accepts a cuid in every field', () => {
    expect(
      parse(item(1, { correctsMatchId: cuid('match1'), jobId: cuid('job1') }))
        .ok,
    ).toBe(true);
  });

  it('accepts a UUID v4 as the match id and as the job id', () => {
    expect(parse(item(1, { jobId: uuid(7) })).ok).toBe(true);
  });

  const bad: [string, Partial<SummaryItem> | Record<string, unknown>][] = [
    ['a UUID as the correction id', { correctionId: uuid(1) }],
    ['a UUID as an alert row id', { alertRowIds: [uuid(1)] }],
    ['a numeric id', { correctionId: 123 }],
    ['an empty id', { jobId: '' }],
    ['a padded copy', { correctionId: ` ${item(1).correctionId}` }],
    ['a trailing newline', { correctsMatchId: `${uuid(1)}\n` }],
    [
      'an upper-case copy',
      { correctionId: item(1).correctionId.toUpperCase() },
    ],
    ['an upper-case UUID', { correctsMatchId: uuid(1).toUpperCase() }],
    ['a cuid one character short', { jobId: item(1).jobId.slice(0, 24) }],
    ['a cuid one character long', { jobId: `${item(1).jobId}0` }],
    ['a UUID with braces', { correctsMatchId: `{${uuid(1)}}` }],
    ['a UUID without hyphens', { correctsMatchId: uuid(1).replace(/-/g, '') }],
    [
      'a UUID of another version',
      { correctsMatchId: uuid(1).replace('-4b6c-', '-1b6c-') },
    ],
    ['a short literal', { correctionId: 'c1' }],
    ['a short literal match id', { correctsMatchId: 'm1' }],
  ];
  it.each(bad)('refuses %s', (_, over) => {
    expect(parse({ ...item(1), ...over }).ok).toBe(false);
  });
});

describe('planCorrection: A7 (S4, 4.2, D-S4-1 (ii))', () => {
  const now = new Date('2026-12-03T12:00:00.000Z');
  const facts = (over: Partial<CorrectionFacts> = {}): CorrectionFacts => ({
    verdict: 'CONSIDER',
    rows: [{ alertRowId: cuid('alert1a'), kind: 'arrived' }],
    createdAt: new Date(now.getTime() - 3_600_000),
    now,
    actedOn: false,
    configured: true,
    held: null,
    ...over,
  });

  it('superseded by the active version: FAILED, nothing sent', () => {
    expect(planCorrection(facts({ supersededByActiveVersion: true }))).toEqual({
      settle: [],
      release: [],
      outcome: { kind: 'fail', reason: 'superseded by the active version' },
    });
  });

  it('not superseded: sent as before', () => {
    for (const s of [false, undefined])
      expect(
        planCorrection(facts({ supersededByActiveVersion: s })).outcome,
      ).toEqual({ kind: 'send', wording: 'plain' });
  });

  it('placed after "superseded: APPLY again", before the in-flight wait', () => {
    expect(
      planCorrection(
        facts({ verdict: 'APPLY', supersededByActiveVersion: true }),
      ).outcome,
    ).toEqual({ kind: 'fail', reason: 'superseded: APPLY again' });
    expect(
      planCorrection(
        facts({
          supersededByActiveVersion: true,
          rows: [{ alertRowId: cuid('alert1a'), kind: 'in-flight' }],
        }),
      ).outcome,
    ).toEqual({ kind: 'fail', reason: 'superseded by the active version' });
  });
});

describe("the pick's ordering keys (S4, 4.4; M78)", () => {
  const rendered = formingPickSql(
    '2026-12-03T12:00:00.000Z',
    cuid('user1'),
  ).sql.replace(/\s+/g, ' ');

  it('one list: the earliest due, then the smallest id', () => {
    expect(PICK_ORDER_KEYS).toEqual(['due_iso COLLATE "C"', 'id COLLATE "C"']);
  });

  it('the inner and the outer ORDER BY are both built from it', () => {
    const keys = PICK_ORDER_KEYS.join(', ');
    expect(rendered).toContain(`ORDER BY m_text, ${keys} )`);
    expect(rendered).toContain(`) one_per_match ORDER BY ${keys} LIMIT`);
  });

  it("each clause's last key is the unique id", () => {
    const clauses = [...rendered.matchAll(/ORDER BY ([^)]*?)(?: \)| LIMIT)/g)]
      .map((m) => m[1].trim())
      .filter((c) => c.includes('due_iso COLLATE "C"'));
    expect(clauses).toHaveLength(2);
    for (const c of clauses) expect(c.endsWith('id COLLATE "C"')).toBe(true);
  });
});
