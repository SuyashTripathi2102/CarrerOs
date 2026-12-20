import {
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import {
  parseRetirementDropGuard,
  RETIREMENT_DROP_GUARD,
} from '../internal/retirement-guard';
import { activeVersionSql, notActedOnSql } from '../matching/active-resume.sql';
import { locationTags } from '../matching/location-filter';
import { recommendationState } from '../matching/matching.service';
import { opportunityScore, type HiringTrend } from '../matching/opportunity-score';
import { TelegramChannel, TelegramSendError } from './channels';
import {
  type BriefClaim,
  type BriefDeliveryStore,
  type BriefOutcome,
  PrismaBriefDeliveryStore,
} from './brief-delivery';
import { publicDashboardUrl } from './dashboard-url';
import {
  ageLabel,
  formatBrief,
  formatDigest,
  type JobLine,
  PLACEHOLDER_TITLE_PG,
} from './telegram-format';
import {
  jobFreshness,
  lastSeenLabel,
  recentlySeenFirstSql,
  recentlySeenSql,
} from '../../common/job-freshness';

/**
 * A retirement gets a line in the brief when it retired at least this many
 * jobs AND more jobs than the crawl kept (R1-D5). Large boards retire this many
 * on routine churn while keeping far more; only the mass-retirement shape is
 * worth a person's attention.
 */
export const LARGE_RETIREMENT_MIN = 50;

/** The calendar day in IST (UTC+05:30, no daylight saving), as YYYY-MM-DD. */
export function istDay(now: Date): string {
  return new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * Whether a failed brief may be sent again without risking a duplicate. Only failures where
 * the message certainly did not arrive qualify: nothing was sent yet (the brief could not be
 * composed), the connection never opened (DNS, unreachable: the wake-from-sleep case), or
 * Telegram answered 429 (it refused the request, asking us to slow down). A 5xx ('server') does
 * not qualify: Telegram may have taken the message before failing to answer. Nor does a timeout
 * or a lost reply ('ambiguous'). A refused bot or chat ('config', 'rejected') would only fail
 * again.
 */
export function briefFailureIsRetryable(
  err: unknown,
  sendAttempted: boolean,
): boolean {
  if (!sendAttempted) return true;
  return (
    err instanceof TelegramSendError &&
    (err.failure === 'not-sent' || err.failure === 'rate-limited')
  );
}

/**
 * The CONSIDER digest's retry rule, unchanged by the brief's: it still retries a 5xx. The digest
 * is not at most once (a retry, or the next day's digest, can resend what a 5xx or a crash
 * delivered); making it so is a separate change.
 */
function digestFailureIsRetryable(err: unknown): boolean {
  return (
    err instanceof TelegramSendError &&
    (err.failure === 'not-sent' ||
      err.failure === 'rate-limited' ||
      err.failure === 'server')
  );
}

/** What the brief's delivery record says after a failed attempt (see brief-delivery.ts). */
export function briefOutcomeOf(
  err: unknown,
  sendAttempted: boolean,
): BriefOutcome {
  if (briefFailureIsRetryable(err, sendAttempted)) return 'RETRY';
  if (
    err instanceof TelegramSendError &&
    (err.failure === 'config' || err.failure === 'rejected')
  )
    return 'FAILED';
  // 'ambiguous', or an unclassified error after the send began: it may have arrived.
  return 'UNKNOWN';
}

/** DI token for the brief's delivery-record store; Postgres unless a test supplies another. */
export const BRIEF_DELIVERY_STORE = Symbol('BRIEF_DELIVERY_STORE');
const LARGE_RETIREMENT_LINES = 5;

export interface LargeRetirement {
  company: string;
  source: string;
  /** What this crawl saw: its recorded, distinct jobsFound. */
  found: number;
  removed: number;
  /** What the previous valid crawl saw; null when there was none. */
  referenceFound: number | null;
}

/**
 * ⭐ Daily Brief (ROADMAP v0.3): the morning answer to "what should I do
 * next?". Ships on Telegram first — the same queries become the dashboard
 * API. Medium-priority matches live here instead of interrupting the phone.
 */
@Injectable()
export class DailyBriefService {
  private readonly logger = new Logger(DailyBriefService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramChannel,
    config: ConfigService,
    @Optional()
    @Inject(BRIEF_DELIVERY_STORE)
    deliveries?: BriefDeliveryStore,
  ) {
    this.deliveries = deliveries ?? new PrismaBriefDeliveryStore(prisma);
    this.dashboardUrl = publicDashboardUrl(config.get<string>('DASHBOARD_URL'));
    this.largeRetirementsOn = parseRetirementDropGuard(
      config.get<string>(RETIREMENT_DROP_GUARD),
    ).on;
  }

  private readonly dashboardUrl: string | null;
  private readonly largeRetirementsOn: boolean;
  /** The durable per-user, per-IST-day delivery record of the scheduled brief. */
  private readonly deliveries: BriefDeliveryStore;

  /**
   * Midday CONSIDER digest (notification policy, 2026-07-09): APPLY jobs push
   * immediately all day via the notification gate; good-but-not-perfect
   * CONSIDER jobs (60–74, India, fresh, unnotified) would otherwise rot —
   * batch them once at ~2 PM so nothing good is silently lost. Marks them
   * notified so they don't repeat.
   */
  async sendConsiderDigest(): Promise<{ sent: number }> {
    const users = await this.prisma.user.findMany({
      where: {
        resumes: { some: { isPrimary: true, versions: { some: { embedding: { isNot: null } } } } },
      },
      select: { id: true },
    });

    let sent = 0;
    let retryable = 0;
    for (const user of users) {
      // Recently seen jobs first; UNVERIFIED ones (not listed by a crawl within
      // the freshness window) still appear, below them, labelled with their age.
      const jobs = await this.prisma.$queryRaw<
        {
          matchId: string;
          score: number;
          title: string;
          company: string;
          jobId: string;
          url?: string;
          location?: string | null;
          workMode?: string | null;
          fit?: number | null;
          action?: string | null;
          lastSeenAt: Date;
        }[]
      >`
        SELECT m.id AS "matchId", round(m."opportunityScore") AS score, j.title,
               c.name AS company, j.id AS "jobId", j.url, j.location, j."workMode"::text AS "workMode",
               m."overallScore" AS fit, m."actionRecommendation" AS action, j."lastSeenAt"
        FROM job_matches m
        JOIN jobs j ON j.id = m."jobId" AND j.status = 'ACTIVE'
        JOIN companies c ON c.id = j."companyId"
        WHERE m."userId" = ${user.id}
          AND m."resumeVersionId" = ${activeVersionSql(user.id)}
          AND m.verdict = 'CONSIDER'
          AND m."notifiedAt" IS NULL
          AND j.title !~* ${PLACEHOLDER_TITLE_PG}
          AND COALESCE(j."postedAt", j."firstSeenAt") >= now() - interval '30 days'
          AND (j.country = 'IN' OR j.location ~* 'india|bengaluru|bangalore|mumbai|pune|delhi|hyderabad|chennai|noida|gurgaon|indore|ahmedabad')
          AND ${notActedOnSql(user.id)}
        ORDER BY ${recentlySeenFirstSql('j')},
                 CASE m."actionRecommendation" WHEN 'WORTH_APPLYING' THEN 0 WHEN 'REVIEW_FIRST' THEN 1
                   WHEN 'LOW_PRIORITY' THEN 2 ELSE 3 END,
                 m."opportunityScore" DESC
        LIMIT 8
      `;
      if (jobs.length === 0) continue;

      const now = new Date();
      const lines = [
        formatDigest(
          jobs.map((j) => ({
            title: j.title,
            url: j.url ?? '',
            company: j.company,
            place: locationTags(j.location ?? null, j.workMode ?? null) || null,
            fitPct: j.fit != null ? Number(j.fit) : null,
            // Phase A: an UNVERIFIED job stays in the digest, below, labelled.
            note:
              [
                jobFreshness({ status: 'ACTIVE', lastSeenAt: j.lastSeenAt }, now) === 'UNVERIFIED'
                  ? `unverified, ${lastSeenLabel(j.lastSeenAt, now)}`
                  : null,
                j.action === 'LOW_PRIORITY' ? 'low priority' : null,
              ]
                .filter(Boolean)
                .join(' · ') || null,
          })),
        ),
      ];
      const buttons = this.dashboardUrl
        ? [[{ text: '📊 Open Mission Control', url: this.dashboardUrl }]]
        : undefined;

      if (this.telegram.isConfigured()) {
        try {
          await this.telegram.send(lines.join('\n'), { buttons });
        } catch (err) {
          // Retry now only what the digest's rule allows (digestFailureIsRetryable). Anything else
          // (a timeout may have delivered it) is left unmarked, so tomorrow's digest has it again.
          const again = digestFailureIsRetryable(err);
          if (again) retryable++;
          this.logger.error(
            `consider digest failed for ${user.id}${again ? ' (will retry)' : ' (tomorrow)'}: ${err instanceof Error ? err.message : err}`,
          );
          continue;
        }
      } else {
        this.logger.log(`[consider-digest]\n${lines.join('\n').replace(/<[^>]+>/g, '')}`);
      }
      // Mark notified so the digest doesn't repeat them tomorrow.
      await this.prisma.jobMatch.updateMany({
        where: { id: { in: jobs.map((j) => j.matchId) } },
        data: { notifiedAt: new Date() },
      });
      sent++;
    }
    if (retryable > 0) {
      throw new ServiceUnavailableException(
        `consider digest not delivered to ${retryable} user(s); sent ${sent}: retry`,
      );
    }
    return { sent };
  }

  /**
   * Compose + send the brief for every user with a parsed primary resume: at most one brief per
   * user per IST day, across API restarts and instances (the durable record in brief-delivery.ts).
   *
   * If any user's brief certainly did not arrive (see briefFailureIsRetryable), or another attempt
   * still holds a user's claim, this throws after trying everyone, so the worker's job fails and
   * BullMQ retries it. A retry skips every user whose record says sent or possibly sent.
   * On 22 Nov 2026 the brief that fired as the laptop woke failed on DNS (EAI_AGAIN) and was lost,
   * because the failure was logged and the job still succeeded.
   *
   * Without a Telegram channel the brief is only logged, every run, and no record is written.
   */
  async sendAll(
    now: Date = new Date(),
  ): Promise<{ sent: number; skipped: number }> {
    const users = await this.prisma.user.findMany({
      where: {
        resumes: { some: { isPrimary: true, versions: { some: { embedding: { isNot: null } } } } },
      },
      select: { id: true, name: true },
    });

    const today = istDay(now);
    const configured = this.telegram.isConfigured();
    let sent = 0;
    let skipped = 0;
    let retryable = 0;
    for (const user of users) {
      let claim: Extract<BriefClaim, { claimed: true }> | null = null;
      let sendAttempted = false;
      try {
        if (configured) {
          const got = await this.deliveries.claim(user.id, today, now);
          if (!got.claimed) {
            skipped++;
            if (got.reason === 'in-progress') {
              // Another attempt holds it. Retry later: by then it has sent, or its claim is stale.
              retryable++;
              this.logger.warn(
                `daily brief for ${user.id}: another attempt holds today's claim (will retry)`,
              );
            } else if (got.reason === 'malformed') {
              // Fail closed: an unreadable record may describe a brief that arrived.
              this.logger.error(
                `daily brief for ${user.id}: today's delivery record is malformed (${got.problem}); ` +
                  'held, not sent and not overwritten',
              );
            } else if (got.reason !== 'already-sent') {
              this.logger.warn(
                `daily brief for ${user.id}: ${got.reason} earlier today; not sent again`,
              );
            }
            continue;
          }
          claim = got;
        }
        const text = await this.compose(user.id, user.name);
        if (!claim) {
          this.logger.log(`[daily-brief]\n${text.replace(/<[^>]+>/g, '')}`);
          continue;
        }
        if (
          !(await this.deliveries.markSending(
            user.id,
            today,
            claim.token,
            new Date(),
          ))
        ) {
          // A later attempt took over a claim it judged stale; that attempt sends, not this one.
          skipped++;
          this.logger.warn(
            `daily brief for ${user.id}: claim taken over; not sent by this attempt`,
          );
          continue;
        }
        sendAttempted = true;
        await this.telegram.send(text, {
          buttons: this.dashboardUrl
            ? [[{ text: '📊 Open Mission Control', url: this.dashboardUrl }]]
            : undefined,
        });
        sent++;
        await this.settleBrief(user.id, today, claim.token, 'SENT');
      } catch (err) {
        const outcome = briefOutcomeOf(err, sendAttempted);
        if (outcome === 'RETRY') retryable++;
        if (claim) await this.settleBrief(user.id, today, claim.token, outcome);
        this.logger.error(
          `daily brief failed for ${user.id}${outcome === 'RETRY' ? ' (will retry)' : ` (${outcome})`}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    if (retryable > 0) {
      throw new ServiceUnavailableException(
        `daily brief not delivered to ${retryable} user(s); sent ${sent}, skipped ${skipped}: retry`,
      );
    }
    return { sent, skipped };
  }

  /**
   * Records an attempt's outcome. A failure to record is logged, never thrown: the record then
   * stays SENDING (never resent) after a send, or PENDING (claimable once stale) before one.
   */
  private async settleBrief(
    userId: string,
    day: string,
    token: string,
    outcome: BriefOutcome,
  ): Promise<void> {
    try {
      await this.deliveries.settle(userId, day, token, outcome, new Date());
    } catch (err) {
      this.logger.error(
        `daily brief for ${userId}: outcome ${outcome} not recorded (${err instanceof Error ? err.message : err})`,
      );
    }
  }

  /** Structured brief — consumed by the Telegram formatter AND the dashboard. */
  async data(userId: string) {
    const dayAgo = new Date(Date.now() - 24 * 3_600_000);
    const weekAgo = new Date(Date.now() - 7 * 86_400_000);
    // Matches from superseded resume versions stay in the table for outcome
    // analytics; nothing user-facing may read them.
    const activeVersionId = await this.activeVersionId(userId);
    const topOpps = activeVersionId ? await this.topOpportunities(userId, activeVersionId, 5) : [];

    const [newJobs24h, indiaNew24h, recommended24h, mustApply, worthALook, trending, skills] =
      await Promise.all([
        this.prisma.job.count({ where: { firstSeenAt: { gte: dayAgo } } }),
        this.prisma.$queryRaw<[{ n: bigint }]>`
          SELECT count(*) AS n FROM jobs j
          WHERE j."firstSeenAt" >= ${dayAgo}
            AND (j.country = 'IN' OR j.location ~* 'india|bengaluru|bangalore|mumbai|pune|delhi|hyderabad|chennai|noida|gurgaon|gurugram|indore|kolkata')
        `,
      this.prisma.jobMatch.count({
        where: {
          userId,
          resumeVersionId: activeVersionId ?? '',
          createdAt: { gte: dayAgo },
          verdict: { in: ['APPLY', 'CONSIDER'] },
        },
      }),
      this.prisma.$queryRaw<
        {
          jobId: string;
          score: number;
          title: string;
          company: string;
          location: string | null;
          workMode: string | null;
          url: string;
          fit?: number | null;
          gaps?: string[] | null;
          seenAt?: Date | null;
        }[]
      >`
          SELECT j.id AS "jobId", round(m."opportunityScore") AS score, j.title, c.name AS company,
                 j.location, j."workMode"::text AS "workMode", j.url,
                 m."overallScore" AS fit, m."missingSkills" AS gaps,
                 COALESCE(j."postedAt", j."firstSeenAt") AS "seenAt"
          FROM job_matches m
          JOIN jobs j ON j.id = m."jobId" AND j.status = 'ACTIVE'
          JOIN companies c ON c.id = j."companyId"
          WHERE m."userId" = ${userId}
            AND m."resumeVersionId" = ${activeVersionSql(userId)}
            AND m.verdict = 'APPLY'
            AND j.title !~* ${PLACEHOLDER_TITLE_PG}
            AND COALESCE(j."postedAt", j."firstSeenAt") >= ${weekAgo}
            AND ${notActedOnSql(userId)}
            -- "Do today" only for a job a crawl listed recently (job-freshness.ts).
            AND ${recentlySeenSql('j')}
          ORDER BY m."opportunityScore" DESC LIMIT 3
        `,
        this.prisma.$queryRaw<
          { jobId: string; score: number; title: string; company: string; location: string | null; workMode: string | null; url: string; lastSeenAt: Date }[]
        >`
          SELECT j.id AS "jobId", round(m."opportunityScore") AS score, j.title, c.name AS company,
                 j.location, j."workMode"::text AS "workMode", j.url, j."lastSeenAt"
          FROM job_matches m
          JOIN jobs j ON j.id = m."jobId" AND j.status = 'ACTIVE'
          JOIN companies c ON c.id = j."companyId"
          WHERE m."userId" = ${userId}
            AND m."resumeVersionId" = ${activeVersionSql(userId)}
            AND m.verdict = 'CONSIDER'
            AND j.title !~* ${PLACEHOLDER_TITLE_PG}
            AND COALESCE(j."postedAt", j."firstSeenAt") >= ${new Date(Date.now() - 30 * 86_400_000)}
            AND ${notActedOnSql(userId)}
          -- Recently seen first; unverified jobs may follow (job-freshness.ts).
          ORDER BY ${recentlySeenFirstSql('j')}, m."opportunityScore" DESC LIMIT 3
        `,
        // "Fresh roles this week": companies with the most FRESH (≤7d posted),
        // India, engineering-titled openings. The old query grouped every job
        // firstSeenAt this week — a company's first crawl made its whole board
        // (sales, HR, ops, any country) look freshly hiring.
        this.prisma.$queryRaw<{ company: string; n: bigint }[]>`
          SELECT c.name AS company, count(*) AS n
          FROM jobs j JOIN companies c ON c.id = j."companyId"
          WHERE j.status = 'ACTIVE'
            AND now()::date - COALESCE(j."postedAt", j."firstSeenAt")::date <= 7
            AND (j.country = 'IN' OR j.location ~* 'india|bengaluru|bangalore|mumbai|pune|delhi|hyderabad|chennai|noida|gurgaon|gurugram|indore|ahmedabad|kolkata')
            AND j.title ~* 'engineer|developer|sde|full.?stack|backend|frontend|node|react|software'
          GROUP BY c.name ORDER BY n DESC LIMIT 3
        `,
        // "Learn next": skills blocking the jobs you could ACTUALLY get. Scoped
        // to APPLY/CONSIDER on the active resume — without the verdict filter it
        // counted skills from marketing/SRE/data roles too, and told a Node dev
        // to learn Python because 300 irrelevant AI roles mention it.
        this.prisma.$queryRaw<{ skill: string; n: bigint }[]>`
          SELECT skill, count(*) AS n
          FROM job_matches m
          JOIN jobs j ON j.id = m."jobId" AND j.status = 'ACTIVE'
          CROSS JOIN LATERAL unnest(m."missingSkills") AS skill
          WHERE m."userId" = ${userId}
            AND m."resumeVersionId" = ${activeVersionSql(userId)}
            AND m.verdict IN ('APPLY', 'CONSIDER')
            AND (j.country = 'IN' OR j.location ~* 'india|bengaluru|bangalore|mumbai|pune|delhi|hyderabad|chennai|noida|gurgaon|gurugram|indore|ahmedabad|kolkata')
          GROUP BY skill ORDER BY n DESC LIMIT 3
        `,
      ]);

    // Follow-up intelligence v1: applications sitting in APPLIED for 7+ days.
    const followUps = await this.prisma.application.findMany({
      where: {
        userId,
        status: 'APPLIED',
        appliedAt: { lte: new Date(Date.now() - 7 * 86_400_000) },
      },
      orderBy: { appliedAt: 'asc' },
      take: 3,
      select: {
        appliedAt: true,
        job: { select: { title: true, company: { select: { name: true } } } },
      },
    });

    return {
      newJobs24h,
      indiaNew24h: Number(indiaNew24h[0]?.n ?? 0),
      recommended24h,
      topOpps,
      mustApply: mustApply.map((j) => ({ ...j, score: Number(j.score) })),
      worthALook: worthALook.map((j) => ({ ...j, score: Number(j.score) })),
      trending: trending.map((t) => ({ company: t.company, newJobs7d: Number(t.n) })),
      missingSkills: skills.map((s) => ({ skill: s.skill, count: Number(s.n) })),
      followUps: followUps.map((f) => ({
        title: f.job.title,
        company: f.job.company.name,
        daysWaiting: Math.floor((Date.now() - (f.appliedAt?.getTime() ?? Date.now())) / 86_400_000),
      })),
    };
  }

  private async compose(userId: string, name: string | null): Promise<string> {
    const {
      newJobs24h,
      indiaNew24h,
      topOpps,
      mustApply,
      worthALook,
      missingSkills,
      followUps,
    } = await this.data(userId);
    const place = (j: { location: string | null; workMode: string | null }) =>
      locationTags(j.location, j.workMode) || null;
    // One reference time for every age and freshness label in this brief.
    const now = new Date();
    const doToday: JobLine[] = mustApply.map((j) => ({
      title: j.title,
      url: j.url,
      company: j.company,
      place: place(j),
      // seenAt is the posting date (or the first sighting); it is measured from `now`.
      age: j.seenAt
        ? ageLabel(new Date(j.seenAt), new Date(j.seenAt), now)
        : null,
      fitPct: j.fit != null ? Number(j.fit) : null,
      gaps: Array.isArray(j.gaps) ? j.gaps : [],
    }));
    const closest: JobLine[] = topOpps.map((j) => ({
      title: j.title,
      url: j.url,
      company: j.company,
      place: place(j),
      age: j.ageDays <= 0 ? 'today' : `${j.ageDays}d ago`,
    }));
    return formatBrief({
      dateLabel: new Date().toLocaleDateString('en-IN', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
      }),
      firstName: name ? name.split(' ')[0] : null,
      doToday,
      // Phase A: an UNVERIFIED job may appear here, below recently seen ones
      // (the query orders them), and says so.
      worthALook: worthALook.map((j) => ({
        title: j.title,
        url: j.url,
        company: j.company,
        place: place(j),
        note:
          jobFreshness({ status: 'ACTIVE', lastSeenAt: j.lastSeenAt }, now) ===
          'UNVERIFIED'
            ? `unverified, ${lastSeenLabel(j.lastSeenAt, now)}`
            : null,
      })),
      closest,
      followUps,
      newJobs24h,
      indiaNew24h,
      learnNext: missingSkills.map((m) => ({ skill: m.skill, count: m.count })),
      extra: await this.largeRetirementLines(),
    });
  }

  /**
   * Company crawls that finished in the last 24 hours, whose retirement ran
   * (`reconciled`) and retired at least LARGE_RETIREMENT_MIN jobs and more
   * jobs than they kept, largest first, so a person can check them. With the
   * guard on, that shape is normally a confirmed drop: retiring more than it
   * kept means seeing under half of what was there.
   *
   * Each carries what the previous valid crawl saw, read with the same
   * predicate the drop guard decides with: finished before this crawl started
   * (R1-D6), so an overlapping crawl that finished later is never shown as the
   * reference the decision did not use. For a retirement the guard deferred
   * once, that previous crawl is the deferred one, so the two counts are close
   * and the drop shows as "retired".
   */
  async largeRetirements(): Promise<{ rows: LargeRetirement[]; more: number }> {
    const rows = await this.prisma.$queryRaw<
      (LargeRetirement & { total: number })[]
    >`
      SELECT c.name AS company, r.source, r."jobsFound" AS found, r."jobsRemoved" AS removed,
             ref.found AS "referenceFound", (count(*) OVER ())::int AS total
      FROM crawl_runs r
      JOIN companies c ON c.id = r."companyId"
      LEFT JOIN LATERAL (
        SELECT p."jobsFound" AS found
        FROM crawl_runs p
        WHERE p."companyId" = r."companyId" AND p.source = r.source
          AND p.status = 'SUCCEEDED' AND p.complete IS TRUE AND p."jobsFound" > 0
          AND p."startedAt" < r."startedAt"
          AND p."finishedAt" < r."startedAt"
        ORDER BY p."startedAt" DESC
        LIMIT 1
      ) ref ON true
      WHERE r."companyId" IS NOT NULL
        AND r.reconciled IS TRUE
        AND r."jobsRemoved" >= ${LARGE_RETIREMENT_MIN}
        AND r."jobsRemoved" > r."jobsFound"
        AND r."finishedAt" > now() - interval '24 hours'
      ORDER BY r."jobsRemoved" DESC, c.name, r.id
      LIMIT ${LARGE_RETIREMENT_LINES}
    `;
    const total = rows[0]?.total ?? 0;
    return {
      rows: rows.map((r) => ({
        company: r.company,
        source: r.source,
        found: r.found,
        removed: r.removed,
        referenceFound: r.referenceFound,
      })),
      more: Math.max(0, total - rows.length),
    };
  }

  /** Off with the drop guard's switch; a failure costs this section, never the brief. */
  private async largeRetirementLines(): Promise<string[]> {
    if (!this.largeRetirementsOn) return [];
    try {
      const { rows, more } = await this.largeRetirements();
      return formatLargeRetirements(rows, more);
    } catch (err) {
      this.logger.warn(
        `large-retirements section left out: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * The morning "top opportunities" — ranked by the SAME Opportunity Score as
   * Browse (fit + freshness + referral + watchlist + hiring), not the sparse LLM
   * verdicts. This is why the brief now leads with real, ranked, explained picks
   * instead of "0 recommended". Pulls a similarity pool, then re-ranks in JS.
   */
  private async topOpportunities(userId: string, versionId: string, limit = 5) {
    const rows = await this.prisma.$queryRaw<
      Array<{
        jobId: string;
        title: string;
        company: string;
        location: string | null;
        workMode: string | null;
        url: string;
        firstSeenAt: Date;
        similarity: number;
        applied: boolean;
        ref_contacted: boolean;
        ref_found: boolean;
        watched: boolean;
        hiring_trend: string | null;
        verdict: string | null;
        verdict_code: string | null;
        decided_at: Date | null;
      }>
    >`
      SELECT j.id AS "jobId", j.title, c.name AS company, j.location,
             j."workMode"::text AS "workMode", j.url, j."firstSeenAt",
             (1 - (je.vector <=> re.vector))::float8 AS similarity,
             (a.id IS NOT NULL) AS applied,
             COALESCE(ref.contacted, false) AS ref_contacted,
             COALESCE(ref.found, false) AS ref_found,
             (cw.id IS NOT NULL) AS watched,
             ci."hiringTrend" AS hiring_trend,
             m.verdict, m."verdictCode" AS verdict_code, m."decidedAt" AS decided_at
      FROM job_embeddings je
      JOIN jobs j ON j.id = je."jobId" AND j.status = 'ACTIVE'
      JOIN companies c ON c.id = j."companyId"
      CROSS JOIN (SELECT vector FROM resume_embeddings WHERE "resumeVersionId" = ${versionId}) re
      LEFT JOIN applications a ON a."jobId" = j.id AND a."userId" = ${userId}
      -- This user's decision for the active version, as Browse joins it.
      LEFT JOIN job_matches m
        ON m."jobId" = j.id AND m."userId" = ${userId} AND m."resumeVersionId" = ${versionId}
      LEFT JOIN LATERAL (
        SELECT bool_or(rc.status IN ('CONTACTED', 'REPLIED')) AS contacted, count(*) > 0 AS found
        FROM referral_contacts rc WHERE rc."userId" = ${userId} AND rc."companyName" = c.name
      ) ref ON true
      LEFT JOIN company_watches cw ON cw."companyId" = c.id AND cw."userId" = ${userId}
      LEFT JOIN company_intelligence ci ON ci."companyId" = c.id
      WHERE (j.country = 'IN' OR j.location ~* 'india|bengaluru|bangalore|mumbai|pune|delhi|hyderabad|chennai|noida|gurgaon|gurugram|indore|ahmedabad|kolkata')
        AND COALESCE(j."postedAt", j."firstSeenAt") >= now() - interval '30 days'
        -- "Today's top opportunities" only for jobs a crawl listed recently.
        AND ${recentlySeenSql('j')}
      ORDER BY je.vector <=> re.vector
      LIMIT 60
    `;

    // Browse's own rule: a job this user's decision refused (a gate refusal or a SKIP) is never a
    // pick. Undecided and NEEDS_REVIEW jobs stay, as they do in Browse.
    const refused = (r: (typeof rows)[number]) =>
      recommendationState(r.verdict, r.verdict_code, r.decided_at) ===
      'REFUSED';
    return rows
      .filter((r) => !r.applied && !refused(r))
      .map((r) => {
        const ageDays = Math.floor((Date.now() - new Date(r.firstSeenAt).getTime()) / 86_400_000);
        const opp = opportunityScore({
          resumeFit: r.similarity * 100,
          ageDays,
          referral: r.ref_contacted ? 'CONTACTED' : r.ref_found ? 'FOUND' : 'NONE',
          watched: r.watched,
          hiringTrend: (r.hiring_trend as HiringTrend) ?? null,
          applied: false,
        });
        const why = opp.factors
          .filter((f) => f.delta > 0 && !/resume fit/i.test(f.label))
          .slice(0, 2)
          .map((f) => f.label.toLowerCase());
        return {
          jobId: r.jobId,
          title: r.title,
          company: r.company,
          location: r.location,
          workMode: r.workMode,
          url: r.url,
          score: opp.score,
          ageDays,
          why,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /** Newest activated version of the primary resume; '' when none is active. */
  private async activeVersionId(userId: string): Promise<string> {
    const v = await this.prisma.resumeVersion.findFirst({
      where: { resume: { userId, isPrimary: true }, activatedAt: { not: null } },
      orderBy: { versionNumber: 'desc' },
      select: { id: true },
    });
    return v?.id ?? '';
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function count(n: number): string {
  return n.toLocaleString('en-IN');
}

/** The brief's section for largeRetirements(); no lines, and so no section, when there are none. */
export function formatLargeRetirements(
  rows: LargeRetirement[],
  more: number,
): string[] {
  if (rows.length === 0) return [];
  return [
    `🧹 <b>Large retirements (last 24 h)</b>`,
    ...rows.map(
      (r) =>
        `• ${escapeHtml(r.company)} (${escapeHtml(r.source)}): ${count(r.removed)} retired · ` +
        `this crawl saw ${count(r.found)} · ` +
        (r.referenceFound == null
          ? 'no earlier valid crawl'
          : `the previous valid crawl saw ${count(r.referenceFound)}`),
    ),
    ...(more > 0 ? [`and ${more} more`] : []),
  ];
}
