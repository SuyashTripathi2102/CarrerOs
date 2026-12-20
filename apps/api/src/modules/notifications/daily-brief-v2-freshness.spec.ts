import { MemoryBriefDeliveryStore } from './brief-delivery';
import { DailyBriefService } from './daily-brief.service';
import {
  recentlySeenFirstSql,
  recentlySeenSql,
} from '../../common/job-freshness';

/**
 * Telegram v2 + stale-job suppression phase A, together: the v2 brief and the v2
 * digest keep phase A's rules. Every query is recorded by a fake $queryRaw that
 * answers by what the query asks for; nothing runs against a database. All
 * data is fictional.
 */
type Query = { strings: readonly string[]; values: unknown[] };
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
const isFragment = (v: unknown, sql: string) =>
  typeof v === 'object' && v !== null && (v as { sql?: unknown }).sql === sql;

function build(answer: (text: string) => unknown[]) {
  const queries: Query[] = [];
  const sends: string[] = [];
  const model = new Proxy(
    {},
    {
      get: (_t, method: string) => () =>
        Promise.resolve(
          method === 'findFirst'
            ? { id: 'version-1' }
            : method === 'count'
              ? 0
              : method === 'findMany'
                ? []
                : { count: 1 },
        ),
    },
  );
  const base = {
    user: {
      findMany: () =>
        Promise.resolve([{ id: 'user-1', name: 'Fictional Person' }]),
    },
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push({ strings: [...strings], values });
      return Promise.resolve(answer(strings.join('?')));
    },
  };
  const prisma = new Proxy(base, {
    get: (target, key: string) =>
      key in target ? target[key as keyof typeof target] : model,
  });
  const service = new DailyBriefService(
    prisma as never,
    {
      isConfigured: () => true,
      send: (text: string) => {
        sends.push(text);
        return Promise.resolve();
      },
    } as never,
    { get: () => undefined } as never,
    new MemoryBriefDeliveryStore(),
  );
  return { service, queries, sends };
}

const considerRow = (
  title: string,
  lastSeenAt: Date,
  extra: Record<string, unknown> = {},
) => ({
  matchId: `m-${title}`,
  jobId: `j-${title}`,
  score: 70,
  title,
  company: 'Fictional Co',
  url: `https://jobs.example.invalid/${encodeURIComponent(title)}`,
  location: 'Exampleville',
  workMode: 'REMOTE',
  fit: 80,
  action: 'WORTH_APPLYING',
  lastSeenAt,
  ...extra,
});

describe('v2 digest with freshness', () => {
  it('orders recently seen first, before v2 priority, and labels only the unverified facts line', async () => {
    const { service, queries, sends } = build((text) =>
      text.includes("m.verdict = 'CONSIDER'")
        ? [
            considerRow('Recent Role', hoursAgo(3)),
            considerRow('Old Role', hoursAgo(24 * 6), {
              action: 'LOW_PRIORITY',
            }),
          ]
        : [],
    );
    await service.sendConsiderDigest();

    // The freshness fragment is the FIRST ORDER BY key, ahead of v2's CASE ranking.
    const q = queries[0];
    const i = q.strings.findIndex((s) => /ORDER BY\s*$/.test(s));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(isFragment(q.values[i], recentlySeenFirstSql('j').sql)).toBe(true);
    expect(q.strings[i + 1]).toMatch(/^,\s*CASE m\."actionRecommendation"/);

    const lines = sends[0].split('\n');
    const factsOf = (title: string) =>
      lines[lines.findIndex((l) => l.includes(title)) + 1];
    expect(factsOf('Recent Role')).not.toContain('unverified');
    expect(factsOf('Old Role')).toContain(
      'unverified, last seen 6 days ago · low priority',
    );
  });
});

describe('v2 brief with freshness', () => {
  it('"Do today" (must apply) and its "closest" fallback carry the 48-hour predicate', async () => {
    const { service, queries } = build(() => []);
    await service.sendAll();

    const mustApply = queries.filter((q) =>
      q.strings.join('?').includes("m.verdict = 'APPLY'"),
    );
    const closest = queries.filter((q) =>
      q.strings.join('?').includes('FROM job_embeddings je'),
    );
    expect(mustApply).toHaveLength(1);
    expect(closest).toHaveLength(1);
    for (const q of [...mustApply, ...closest]) {
      expect(
        q.values.some((v) => isFragment(v, recentlySeenSql('j').sql)),
      ).toBe(true);
    }
  });

  it('"Worth a look" keeps an unverified job, below, and labels it', async () => {
    const { service, sends } = build((text) =>
      text.includes("m.verdict = 'CONSIDER'")
        ? [
            considerRow('Recent Consider', hoursAgo(2)),
            considerRow('Stale Consider', hoursAgo(24 * 4)),
          ]
        : [],
    );
    await service.sendAll();

    const lines = sends[0].split('\n');
    const factsOf = (title: string) =>
      lines[lines.findIndex((l) => l.includes(title)) + 1];
    expect(factsOf('Recent Consider')).not.toContain('unverified');
    expect(factsOf('Stale Consider')).toContain(
      'unverified, last seen 4 days ago',
    );
  });
});

describe('v2 brief: "Do today" age', () => {
  it('shows the real age of a posting seen three days ago, not "today"', async () => {
    const { service, sends } = build((text) =>
      text.includes("m.verdict = 'APPLY'")
        ? [
            {
              jobId: 'j-apply',
              score: 90,
              title: 'Three Day Role',
              company: 'Fictional Co',
              url: 'https://jobs.example.invalid/three-day-role',
              location: 'Exampleville',
              workMode: 'REMOTE',
              fit: 88,
              gaps: [],
              seenAt: hoursAgo(24 * 3 + 2),
            },
          ]
        : [],
    );
    await service.sendAll();

    const lines = sends[0].split('\n');
    const facts =
      lines[lines.findIndex((l) => l.includes('Three Day Role')) + 1];
    expect(facts).toContain('3d ago');
    expect(facts).not.toContain('today');
  });
});
