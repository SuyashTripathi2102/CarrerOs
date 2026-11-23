import { Prisma, type JobStatus } from '@prisma/client';

/**
 * Job freshness, phase A of stale-job suppression (23 Nov 2026).
 *
 * RECENTLY_SEEN  ACTIVE, and a crawl listed it within the last FRESH_WINDOW_HOURS.
 *                This proves a recent SIGHTING, not that the employer's original
 *                posting is still open: ingest also refreshes lastSeenAt when a
 *                different source lists the same opening (the cross-source
 *                fingerprint collapse), for example an aggregator's stale copy.
 * UNVERIFIED     ACTIVE, but no crawl has listed it within the window. Its source
 *                was crawled only partly (a page cap, a rate limit) or not
 *                recently. Absence is NOT evidence of closure, so nothing changes
 *                its status and it stays visible everywhere; it is only never
 *                presented as "apply today".
 * CLOSED         REMOVED: reconciliation retired it after a complete crawl of its
 *                own source no longer listed it.
 * EXPIRED        EXPIRED: the source itself marked it closed (schema.prisma).
 *                Nothing writes this status today; it keeps its own name rather
 *                than being folded into CLOSED, because the evidence differs.
 *
 * The status mapping is exhaustive over Prisma's JobStatus: a new status fails
 * to compile here instead of silently reading as one of the above.
 *
 * One window for TypeScript and SQL alike, so no surface can drift from another.
 */
export const FRESH_WINDOW_HOURS = 48;
const HOUR_MS = 3_600_000;
const FRESH_WINDOW_MS = FRESH_WINDOW_HOURS * HOUR_MS;

export type JobFreshness =
  'RECENTLY_SEEN' | 'UNVERIFIED' | 'CLOSED' | 'EXPIRED';

export interface LastSeenAge {
  /** Whole hours since the last sighting; 0 when lastSeenAt is in the future. */
  hours: number;
  /** lastSeenAt lies in the future: a clock or data problem, worth flagging. */
  clockSkew: boolean;
}

export function lastSeenAge(
  lastSeenAt: Date,
  now: Date = new Date(),
): LastSeenAge {
  const ms = now.getTime() - lastSeenAt.getTime();
  if (ms < 0) return { hours: 0, clockSkew: true };
  return { hours: Math.floor(ms / HOUR_MS), clockSkew: false };
}

export function jobFreshness(
  job: { status: JobStatus; lastSeenAt: Date },
  now: Date = new Date(),
): JobFreshness {
  switch (job.status) {
    case 'ACTIVE':
      // A future lastSeenAt counts as seen now (age 0); lastSeenAge flags the skew.
      return now.getTime() - job.lastSeenAt.getTime() <= FRESH_WINDOW_MS
        ? 'RECENTLY_SEEN'
        : 'UNVERIFIED';
    case 'REMOVED':
      return 'CLOSED';
    case 'EXPIRED':
      return 'EXPIRED';
    default: {
      // Unreachable while the switch covers JobStatus; a new status is a
      // compile error above. At run time, refuse rather than guess a meaning.
      const unknown: never = job.status;
      throw new Error(`jobFreshness: unknown job status ${String(unknown)}`);
    }
  }
}

/** "last seen 5 h ago", "last seen 3 days ago". Never negative. */
export function lastSeenLabel(
  lastSeenAt: Date,
  now: Date = new Date(),
): string {
  const { hours } = lastSeenAge(lastSeenAt, now);
  if (hours < 1) return 'last seen within the hour';
  if (hours < 48) return `last seen ${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `last seen ${days} days ago`;
}

const SQL_ALIAS = /^[a-z_][a-z0-9_]*$/;

/**
 * The same window as jobFreshness, for raw SQL: `AND ${recentlySeenSql('j')}`.
 * True exactly when the job's lastSeenAt is within FRESH_WINDOW_HOURS of now().
 * It says nothing about status; every caller already joins on ACTIVE.
 */
export function recentlySeenSql(alias: string): Prisma.Sql {
  if (!SQL_ALIAS.test(alias)) {
    throw new Error(`recentlySeenSql: "${alias}" is not a plain table alias`);
  }
  return Prisma.raw(
    `"${alias}"."lastSeenAt" >= now() - interval '${FRESH_WINDOW_HOURS} hours'`,
  );
}

/** For "recently seen first" ordering: `ORDER BY ${recentlySeenFirstSql('j')}, …`. */
export function recentlySeenFirstSql(alias: string): Prisma.Sql {
  return Prisma.sql`(${recentlySeenSql(alias)}) DESC`;
}
