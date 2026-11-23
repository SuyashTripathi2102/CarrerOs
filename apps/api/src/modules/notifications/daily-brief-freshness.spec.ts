import { Prisma } from '@prisma/client';
import { DailyBriefService } from './daily-brief.service';
import {
  recentlySeenFirstSql,
  recentlySeenSql,
} from '../../common/job-freshness';

/**
 * Stale-job suppression, phase A, in the brief and the digest. Every query is
 * recorded through a fake $queryRaw, so these tests check which queries carry
 * the shared 48-hour predicate. They do not execute SQL against a database.
 */
type Query = { text: string; values: unknown[] };

function fakePrisma(rows: unknown[] = []) {
  const queries: Query[] = [];
  const marked: unknown[] = [];
  // Any other model: no rows, zero counts, and an active resume version.
  const model = new Proxy(
    {},
    {
      get: (_target, method: string) => () =>
        Promise.resolve(
          method === 'findFirst'
            ? { id: 'version-1' }
            : method === 'count'
              ? 0
              : method === 'findMany'
                ? []
                : null,
        ),
    },
  );
  const base = {
    user: { findMany: () => Promise.resolve([{ id: 'user-1', name: null }]) },
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push({ text: strings.join('?'), values });
      return Promise.resolve(rows);
    },
    jobMatch: new Proxy(
      {},
      {
        get: (_t, method: string) => (arg: unknown) => {
          if (method === 'updateMany') marked.push(arg);
          return Promise.resolve(method === 'count' ? 0 : { count: 1 });
        },
      },
    ),
  };
  const prisma = new Proxy(base, {
    get: (target, key: string) =>
      key in target ? target[key as keyof typeof target] : model,
  });
  return { prisma, queries, marked };
}

function service(prisma: unknown, sends: string[] = []) {
  return new DailyBriefService(
    prisma as never,
    {
      isConfigured: () => true,
      send: (text: string) => {
        sends.push(text);
        return Promise.resolve();
      },
    } as never,
    { get: () => undefined } as never,
  );
}

// Prisma.Sql is a type here, not a runtime class, so match the fragment's text.
const carries = (q: Query, fragment: Prisma.Sql) =>
  q.values.some(
    (v) =>
      typeof v === 'object' &&
      v !== null &&
      (v as { sql?: unknown }).sql === fragment.sql,
  );

describe('the brief: apply-today lists require a recent sighting', () => {
  it('"must apply" (APPLY) and "top opportunities" carry the 48-hour predicate', async () => {
    const { prisma, queries } = fakePrisma();
    await service(prisma).data('user-1');

    const mustApply = queries.filter((q) =>
      q.text.includes("m.verdict = 'APPLY'"),
    );
    expect(mustApply).toHaveLength(1);
    expect(carries(mustApply[0], recentlySeenSql('j'))).toBe(true);

    const topOpps = queries.filter((q) =>
      q.text.includes('FROM job_embeddings je'),
    );
    expect(topOpps).toHaveLength(1);
    expect(carries(topOpps[0], recentlySeenSql('j'))).toBe(true);
  });

  it('"worth a look" (CONSIDER) keeps unverified jobs but orders recently seen first', async () => {
    const { prisma, queries } = fakePrisma();
    await service(prisma).data('user-1');

    const worth = queries.filter((q) =>
      q.text.includes("m.verdict = 'CONSIDER'"),
    );
    expect(worth).toHaveLength(1);
    expect(carries(worth[0], recentlySeenFirstSql('j'))).toBe(true);
    expect(carries(worth[0], recentlySeenSql('j'))).toBe(false);
  });
});

describe('the 14:00 digest: unverified jobs appear below, labelled', () => {
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
  const row = (title: string, lastSeenAt: Date) => ({
    matchId: `m-${title}`,
    score: 70,
    title,
    company: 'Fictional Co',
    jobId: `j-${title}`,
    lastSeenAt,
  });

  it('orders recently seen first in SQL, and labels only the unverified line', async () => {
    const { prisma, queries } = fakePrisma([
      row('Recent Role', hoursAgo(2)),
      row('Old Role', hoursAgo(24 * 5)),
    ]);
    const sends: string[] = [];
    await service(prisma, sends).sendConsiderDigest();

    expect(queries).toHaveLength(1);
    expect(carries(queries[0], recentlySeenFirstSql('j'))).toBe(true);
    expect(carries(queries[0], recentlySeenSql('j'))).toBe(false);

    expect(sends).toHaveLength(1);
    // v2 renders each job as a title line, then a facts line
    // ("company · place · fit · note"): the label belongs on the facts line.
    const lines = sends[0].split('\n');
    const factsOf = (title: string) =>
      lines[lines.findIndex((l) => l.includes(title)) + 1];
    expect(factsOf('Recent Role')).not.toContain('unverified');
    expect(factsOf('Old Role')).toContain('unverified, last seen 5 days ago');
  });
});
