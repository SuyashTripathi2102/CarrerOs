import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { jobMatchesCountries, locationTags } from '../matching/location-filter';
import { companyTier, isEvergreen } from '../opportunity/company-tier';
import {
  readScoreModules,
  type ScoreModule,
} from '../opportunity/opportunity.service';
import {
  abandoned,
  afterSend,
  inAppOnly,
  isDue,
  isStale,
  parseDelivery,
  queued,
  RECHECK_DELAY_MS,
  STALE_SENDING_MS,
  startSending,
  withDelivery,
  type DeliveryRead,
  type DeliveryState,
  type SendOutcome,
} from './alert-delivery';
import {
  CORRECTION_KIND,
  CORRECTION_SUMMARY_KIND,
  SUMMARY_ABOVE,
  SUMMARY_MAX_ITEMS,
  SUMMARY_USERS_PER_PASS,
  classifyCoveredRow,
  correctionTestHooks,
  parseSummary,
  planCorrection,
  planSummary,
  type CorrectionPlan,
  type CorrectionWording,
  type SummaryItem,
} from './alert-corrections';
import { activeVersionSql } from '../matching/active-resume.sql';
import { lockAlert, lockUserCorrections } from './alert-lock';
import { InlineButton, TelegramChannel, TelegramSendError } from './channels';
import { publicDashboardUrl } from './dashboard-url';
import { encodeAppliedToken } from './telegram-callback';
import {
  jobFreshness,
  lastSeenAge,
  lastSeenLabel,
} from '../../common/job-freshness';

import { decide, Decision, salaryLine } from './decision';
import {
  ageLabel,
  formatAlert,
  PLACEHOLDER_TITLE,
  safeJobUrl,
} from './telegram-format';

const RENOTIFY_SCORE_DELTA = 5; // re-notify only if the opportunity improved this much

const RETRY_WINDOW_MS = 7 * 86_400_000; // older undelivered alerts are not worth interrupting for
const RETRY_BATCH = 20; // sends per retry pass, oldest due first
const SETTLE_BATCH = 50; // records that need no send (arrived, or a dead send), settled per pass
const RECORD_TRIES = 3; // writing a send's outcome is retried this often before giving up
const MALFORMED_SHOWN = 5; // malformed records named in one retry-pass warning
const CORRECTION_BATCH = 20; // corrections judged per pass, and stale ones settled per pass (Option 2)
/** Exactly the form toISOString() writes, so these times compare as text in SQL. */
const ISO_TIME_SQL =
  '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$';

/** What one delivery call did. */
type Delivery = 'sent' | 'already-sent' | 'held';

type Claim =
  | { kind: 'send'; rowId: string; state: DeliveryState }
  | { kind: 'in-app' }
  | { kind: 'already-sent' }
  | { kind: 'held'; reason: string };

/** The newest row of an alert whose match is still unsent, as the retry pass reads it. */
type OpenAlert = {
  matchId: string;
  rowId: string;
  userId: string;
  payload: unknown;
  createdAt: Date;
  /** Which bounded part of the query returned it. */
  bucket?: 'send' | 'settle' | 'malformed';
  /** On malformed rows: how many malformed records the window holds. */
  malformedTotal?: bigint | number | null;
};

/** A correction or summary row, as the correction pass reads it (Option 2, S2 and S3). */
type OptionTwoRow = {
  bucket: 'due' | 'due-summary' | 'stale' | 'malformed';
  rowId: string;
  userId: string;
  payload: unknown;
  malformedTotal: bigint | number | null;
};

/** What the correction pass's transaction decided for one correction. */
type CorrectionClaim =
  | { kind: 'skip'; reason: string }
  | { kind: 'wait'; reason: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'in-app' }
  | { kind: 'send'; text: string; state: DeliveryState };

/** What a summary's claim decided (S3). A wait is thrown (SummaryWait), so nothing is written. */
type SummaryClaim =
  | { kind: 'skip'; reason: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'in-app' }
  | { kind: 'send'; text: string; state: DeliveryState; matchIds: string[] };

/** Thrown inside a summary's claim to roll it back: the summary waits, and nothing is written. */
class SummaryWait extends Error {}

/** What 5.2 judges a correction, or one item of a summary, by (read under its per-alert lock). */
type Judgement = {
  match: {
    verdict: string | null;
    verdictCode: string | null;
    verdictReason: string | null;
    jobId: string;
    job: { title: string; company: { name: string } };
  } | null;
  covered: { alertRowId: string; payload: unknown; read: DeliveryRead }[];
  actedOn: boolean;
  /** S4, A7: the match's version is not the active one, and the active version's match is APPLY. */
  supersededByActiveVersion: boolean;
};

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly minScore: number;
  private readonly maxAgeDays: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramChannel,
    private readonly config: ConfigService,
  ) {
    this.minScore = Number(config.get('NOTIFY_MIN_SCORE', 70));
    this.maxAgeDays = Number(config.get('NOTIFY_MAX_AGE_DAYS')) || 30;
    this.dashboardUrl = publicDashboardUrl(config.get<string>('DASHBOARD_URL'));
  }

  private readonly dashboardUrl: string | null;

  /**
   * Notification gate + memory (the "don't spam me" contract):
   * - only matches at/above NOTIFY_MIN_SCORE;
   * - never twice for the same match, UNLESS the job's content changed
   *   (salary appeared, title changed) or the opportunity score improved
   *   meaningfully — then exactly once more.
   */
  async maybeNotifyMatch(matchId: string): Promise<boolean> {
    const match = await this.prisma.jobMatch.findUnique({
      where: { id: matchId },
      include: {
        job: {
          include: {
            company: {
              select: {
                name: true,
                atsProvider: true,
                atsIdentifier: true,
                careerPageUrl: true,
              },
            },
          },
        },
        user: { select: { id: true, preference: { select: { countries: true } } } },
      },
    });
    if (!match || match.opportunityScore == null) return false;
    if (match.opportunityScore < this.minScore) return false;

    // Preferred-countries gate (defense in depth — matching also filters, but
    // pre-existing matches and rescore sweeps must respect it too).
    const countries = match.user.preference?.countries ?? [];
    if (!jobMatchesCountries(countries, match.job)) {
      this.logger.log(
        `holding notification for ${match.job.company.name} — outside preferred countries [${countries.join(',')}]`,
      );
      return false;
    }

    // Staleness gate — context-aware: evergreen employers (big tech) and
    // companies observably still hiring get a longer window; everyone else's
    // stale postings stay searchable but never interrupt your phone.
    const tier = companyTier(match.job.company.name);
    const recentJobs14d = await this.prisma.job.count({
      where: {
        companyId: match.job.companyId,
        firstSeenAt: { gte: new Date(Date.now() - 14 * 86_400_000) },
      },
    });
    const evergreen = isEvergreen(tier);
    const activelyHiring = recentJobs14d >= 3;
    const effectiveMaxAge = evergreen || activelyHiring ? this.maxAgeDays * 2 : this.maxAgeDays;

    const ageDays =
      (Date.now() - (match.job.postedAt ?? match.job.firstSeenAt).getTime()) / 86_400_000;
    if (ageDays > effectiveMaxAge) {
      this.logger.log(
        `holding notification for "${match.job.title}" — posted ${Math.round(ageDays)}d ago (max ${effectiveMaxAge}d${evergreen ? ', evergreen' : ''})`,
      );
      return false;
    }

    // A recruiter's placeholder ("Referral - Dummy ID") or a test requisition is not an opening.
    if (PLACEHOLDER_TITLE.test(match.job.title)) {
      this.logger.log(`holding notification for "${match.job.title}" — a placeholder posting`);
      return false;
    }
    // Board copy of a directly-crawled company? Hold — the official posting
    // (with the real apply link + full description) arrives within the
    // company's crawl-tier interval and notifies then. Never send a user to
    // an aggregator when we monitor the source.
    const isBoardCopy = match.job.externalId.startsWith('remoteok-');
    if (isBoardCopy && match.job.company.atsIdentifier) {
      this.logger.log(
        `holding board-copy notification for ${match.job.company.name} — official posting incoming`,
      );
      return false;
    }

    if (match.notifiedAt) {
      const prev = (match.scoreBreakdown as { notifiedScore?: number } | null) ?? {};
      const notifiedScore =
        typeof prev.notifiedScore === 'number' ? prev.notifiedScore : match.opportunityScore;
      const improved = match.opportunityScore >= notifiedScore + RENOTIFY_SCORE_DELTA;
      if (!improved) return false; // memory holds — stay silent
    }

    // Twin-posting hint: same company re-lists the same role (onsite/remote
    // variants). Without this, two identical scores look like a bug
    // (2026-07-08, the Brigit "66 × 2" confusion).
    const titleRoot = match.job.title.split(',')[0].trim();
    const twinCount = await this.prisma.job.count({
      where: {
        companyId: match.job.companyId,
        status: 'ACTIVE',
        title: { startsWith: titleRoot },
      },
    });

    // The decision gate reads the STORED verdict — it does not recompute one.
    // Until 2026-07-10 this path called decide() while the dashboard filtered
    // on opportunityScore, so a marketing role blocked here still appeared
    // under "Apply today". One decision, one source, every consumer.
    //
    // Only APPLY interrupts. NEEDS_REVIEW is visible on the dashboard and
    // never pushed; SKIP stays in-app as audit history.
    if (match.verdict !== 'APPLY') {
      this.logger.log(
        `holding notification for "${match.job.title}" — verdict ${match.verdict ?? 'UNDECIDED'} ` +
          `(${match.verdictCode ?? 'no code'}: ${leadReason(match.verdictReason) ?? 'no reason recorded'})`,
      );
      return false;
    }

    // Already acted on it? Never tell someone to apply to a job they applied
    // to (2026-07-10). SAVED means "later" and may still be nudged; anything
    // past it means done.
    if (await this.alreadyActedOn(match.user.id, match.jobId)) {
      this.logger.log(`holding notification for "${match.job.title}" — already in your applications`);
      return false;
    }

    // Only a job a crawl listed recently is pushed as "apply" (job-freshness.ts).
    // An UNVERIFIED job (its source crawled only partly, or not lately), a
    // CLOSED one and an EXPIRED one are held; neither status nor verdict is
    // touched, and the job stays visible in the app. The hold is logged, naming
    // the actual state: it must never be silent.
    const now = new Date();
    const freshness = jobFreshness(match.job, now);
    if (freshness !== 'RECENTLY_SEEN') {
      this.logger.log(
        `holding notification for "${match.job.title}" — ${freshness.toLowerCase()}, ${lastSeenLabel(match.job.lastSeenAt, now)}`,
      );
      return false;
    }
    if (lastSeenAge(match.job.lastSeenAt, now).clockSkew) {
      this.logger.warn(
        `job ${match.jobId}: lastSeenAt is in the future (clock skew?); treated as seen now`,
      );
    }

    const decision: Decision = {
      verdict: 'APPLY',
      code: (match.verdictCode as Decision['code']) ?? 'TARGET_ROLE_ELIGIBLE',
      banner: `🟢 ${Math.round(match.opportunityScore ?? 0)}/100`,
      action: '✅ APPLY',
      reasons: match.verdictReason?.split('\n').filter(Boolean) ?? [],
    };

    const text = this.formatMatch(match, twinCount, decision);
    const delivery = await this.deliver(
      match.id,
      match.user.id,
      match.notifiedAt,
      text,
      {
        matchId: match.id,
        jobId: match.jobId,
        opportunityScore: match.opportunityScore,
      },
      this.buildButtons(match.job),
    );
    if (delivery === 'held') return false;

    // Also reached for 'already-sent': the alert's record says it arrived but
    // notifiedAt was never written, so this repairs the match without a second
    // message. If this write fails, the record still says SENT and the next
    // pass repairs it — it can never cause another send.
    await this.markNotified(match);
    return delivery === 'sent';
  }

  /**
   * Re-attempts alerts whose send did not go through, and settles alerts whose
   * outcome is already known.
   *
   * Driven by the alerts' delivery records, not by unsent matches: an APPLY
   * match held by a gate (countries, staleness, already applied) has no record
   * and never enters this queue. One query reads the newest row of each alert
   * (each user and match) from the last RETRY_WINDOW_MS whose match is that
   * user's and still unsent, in three bounded parts, so a pass never reads more
   * than RETRY_BATCH + SETTLE_BATCH + MALFORMED_SHOWN rows however many alerts
   * are open. A row naming another user's match (only a corrupted or
   * hand-edited row can) is never picked: nothing is sent from it, settled,
   * moved back or reported, and it cannot hide that user's own row.
   *   - send: QUEUED and due RETRY records, oldest due first, at most
   *     RETRY_BATCH, and none at all while sending is held. A record the pass
   *     picked but did not send (a gate held it, or sending became held
   *     part-way through the pass) is moved RECHECK_DELAY_MS back, behind every
   *     record now due, so the same records cannot fill every pass;
   *   - settle: SENT records (and rows from before the record existed) whose
   *     match was never marked, and SENDING records too old for a live attempt,
   *     oldest first, at most SETTLE_BATCH. Settled with no channel and no gate:
   *     the gates decide whether to send, and these only record what already
   *     happened. Each one settled leaves the query, so the next pass reaches
   *     the next ones;
   *   - malformed: at most MALFORMED_SHOWN, with the total, for one warning.
   *     Never sent, never written, and never in the other two parts.
   * The query casts nothing from a record: times are compared as text, and a
   * record counts as well-formed in SQL only in the exact form this code writes,
   * which parseDelivery() also accepts. The code then reads every row again
   * with parseDelivery(), which has the final word; a row the two judge
   * differently is reported and only ever handled the safe way.
   */
  async retryUndelivered(): Promise<number> {
    // createdAt is a UTC timestamp without a zone; AT TIME ZONE 'UTC' makes the
    // window independent of the session's timezone. Times in the delivery
    // record are ISO strings in UTC, compared as text: they have the same width
    // and layout, so with byte order (COLLATE "C") text order is time order.
    const now = new Date();
    const nowIso = now.toISOString();
    const staleIso = new Date(now.getTime() - STALE_SENDING_MS).toISOString();
    const windowSec = RETRY_WINDOW_MS / 1000;
    const sendable =
      !this.telegram.isConfigured() || this.telegram.heldReason() === null;
    // Built to stay cheap whatever the planner's statistics say. Each alert's
    // match and job are looked up by primary key in a scalar subquery, which
    // Postgres cannot turn into a join: as a join, a freshly loaded database
    // with no statistics yet planned "latest" as the inner side of a nested
    // loop and re-sorted every notification once per match. And only the
    // record is sorted and filtered; full payloads are read by id for the rows
    // returned.
    const rows = await this.prisma.$queryRaw<OpenAlert[]>`
      WITH latest AS (
        SELECT DISTINCT ON (n."userId", n.payload->>'matchId')
               n."userId" AS "userId",
               n.payload->>'matchId' AS "matchId", n.id AS "rowId",
               n.payload->'delivery' AS d,
               to_char(n."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_iso
        FROM notifications n
        WHERE n."createdAt" AT TIME ZONE 'UTC' >= now() - ${windowSec} * interval '1 second'
          AND n.payload->>'matchId' IS NOT NULL
        ORDER BY n."userId", n.payload->>'matchId', n."createdAt" DESC
      ),
      open AS MATERIALIZED (
        SELECT l.*,
               COALESCE(
                 jsonb_typeof(l.d) = 'object'
                 AND jsonb_typeof(l.d->'status') = 'string'
                 AND l.d->>'status' IN ('QUEUED', 'SENDING', 'SENT', 'RETRY', 'FAILED', 'UNKNOWN')
                 AND jsonb_typeof(l.d->'version') = 'number'
                 AND l.d->>'version' ~ '^[1-9][0-9]{0,14}$'
                 AND jsonb_typeof(l.d->'attempts') = 'number'
                 AND l.d->>'attempts' ~ '^(0|[1-9][0-9]{0,14})$'
                 AND jsonb_typeof(l.d->'updatedAt') = 'string'
                 AND l.d->>'updatedAt' ~ ${ISO_TIME_SQL}
                 AND pg_input_is_valid(l.d->>'updatedAt', 'timestamptz')
                 AND (l.d->'nextAttemptAt' IS NULL
                      OR (jsonb_typeof(l.d->'nextAttemptAt') = 'string'
                          AND l.d->>'nextAttemptAt' ~ ${ISO_TIME_SQL}
                          AND pg_input_is_valid(l.d->>'nextAttemptAt', 'timestamptz')))
                 AND (l.d->'lastError' IS NULL OR jsonb_typeof(l.d->'lastError') = 'string')
                 AND (l.d->'channel' IS NULL
                      OR (jsonb_typeof(l.d->'channel') = 'string'
                          AND l.d->>'channel' IN ('telegram', 'in-app'))),
                 false) AS well_formed
        FROM latest l
        WHERE (SELECT m."notifiedAt" IS NULL AND m.verdict = 'APPLY' AND j.status = 'ACTIVE'
               FROM job_matches m JOIN jobs j ON j.id = m."jobId"
               WHERE m.id = l."matchId" AND m."userId" = l."userId")
      ),
      picked AS (
        (SELECT 'send' AS bucket, "rowId", NULL::bigint AS "malformedTotal"
         FROM open
         WHERE ${sendable} AND well_formed AND d->>'status' IN ('QUEUED', 'RETRY')
           AND COALESCE(d->>'nextAttemptAt', created_iso) COLLATE "C" <= ${nowIso}
         ORDER BY COALESCE(d->>'nextAttemptAt', created_iso) COLLATE "C", "matchId"
         LIMIT ${RETRY_BATCH})
        UNION ALL
        (SELECT 'settle', "rowId", NULL
         FROM open
         WHERE d IS NULL
            OR (well_formed AND (d->>'status' = 'SENT'
                                 OR (d->>'status' = 'SENDING'
                                     AND d->>'updatedAt' COLLATE "C" < ${staleIso})))
         ORDER BY created_iso COLLATE "C", "matchId"
         LIMIT ${SETTLE_BATCH})
        UNION ALL
        (SELECT 'malformed', "rowId", count(*) OVER ()
         FROM open
         WHERE d IS NOT NULL AND NOT well_formed
         ORDER BY created_iso COLLATE "C", "matchId"
         LIMIT ${MALFORMED_SHOWN})
      )
      SELECT p.bucket, n.payload->>'matchId' AS "matchId", n.id AS "rowId",
             n."userId" AS "userId", n.payload, n."createdAt" AS "createdAt",
             p."malformedTotal"
      FROM picked p
      JOIN notifications n ON n.id = p."rowId"`;

    const bookkeeping: OpenAlert[] = [];
    const sends: { alert: OpenAlert; state: DeliveryState; dueAt: number }[] =
      [];
    const malformed: string[] = [];
    let malformedTotal = 0;
    for (const alert of rows) {
      const read = parseDelivery(alert.payload);
      const bucket: OpenAlert['bucket'] = !read.ok
        ? 'malformed'
        : read.state.status === 'SENT' || isStale(read.state, now)
          ? 'settle'
          : sendable && isDue(read.state, now)
            ? 'send'
            : undefined;
      if (alert.bucket && alert.bucket !== bucket)
        this.logger.error(
          `alert retry: notification ${alert.rowId} (match ${alert.matchId}) was read as ` +
            `${alert.bucket} by the query and as ${bucket ?? 'nothing to do'} by parseDelivery; handled as the latter`,
        );
      if (!read.ok) {
        malformed.push(
          `notification ${alert.rowId} (match ${alert.matchId}): ${read.problem}`,
        );
        malformedTotal = Math.max(
          malformedTotal,
          Number(alert.malformedTotal ?? 0),
        );
      } else if (bucket === 'settle') {
        bookkeeping.push(alert);
      } else if (bucket === 'send') {
        sends.push({
          alert,
          state: read.state,
          dueAt: read.state.nextAttemptAt
            ? Date.parse(read.state.nextAttemptAt)
            : alert.createdAt.getTime(),
        });
      }
    }
    if (malformed.length > 0)
      this.logger.warn(
        `alert retry: ${Math.max(malformedTotal, malformed.length)} malformed delivery record(s), held and never sent: ` +
          malformed.slice(0, MALFORMED_SHOWN).join('; ') +
          (malformedTotal > MALFORMED_SHOWN ? '; …' : ''),
      );

    for (const alert of bookkeeping.slice(0, SETTLE_BATCH)) {
      try {
        await this.settle(alert);
      } catch (err) {
        this.logger.error(
          `alert settle for ${alert.matchId}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    sends.sort(
      (a, b) =>
        a.dueAt - b.dueAt || a.alert.matchId.localeCompare(b.alert.matchId),
    );
    const batch = sends.slice(0, RETRY_BATCH);
    let resent = 0;
    let deferred = 0;
    for (const { alert, state } of batch) {
      let sent = false;
      try {
        sent = await this.maybeNotifyMatch(alert.matchId);
      } catch (err) {
        this.logger.error(
          `alert retry for ${alert.matchId}: ${err instanceof Error ? err.message : err}`,
        );
      }
      if (sent) resent++;
      else if (await this.deferIfUnchanged(alert, state)) deferred++;
    }
    if (batch.length > 0)
      this.logger.log(
        `alert retry: delivered ${resent} of ${batch.length} due` +
          (deferred > 0
            ? `; ${deferred} not sent now, looked at again in ${RECHECK_DELAY_MS / 60_000} min`
            : ''),
      );
    return resent;
  }

  /**
   * Settles a record whose outcome is already known, with no channel and no
   * gate: one that says the alert arrived marks the match notified, and a
   * SENDING record no live attempt could still own becomes UNKNOWN (never
   * re-sent). Under the same per-alert lock as claim(); the write is a
   * compare-and-set on the version read, because record() does not take that
   * lock: if the send's own outcome lands in between, it is kept, and the next
   * pass settles what it says. A record that changed into anything else since
   * the pass read it is left alone.
   *
   * Ownership first: before the record is read or written, the match must be
   * the row's user's. A row naming another user's match is left exactly as it
   * is, and that match is never marked. The query already leaves such rows out;
   * this holds however settle() is reached. A match deleted since the query
   * read it is settled as before: only the row's own record can be written, and
   * the match is no longer there to mark.
   */
  private async settle(alert: OpenAlert): Promise<void> {
    const arrived = await this.prisma.$transaction(async (tx) => {
      await this.lockAlert(tx, alert.matchId);
      const owner = await tx.jobMatch.findUnique({
        where: { id: alert.matchId },
        select: { userId: true },
      });
      if (owner && owner.userId !== alert.userId) {
        this.logger.error(
          `alert row ${alert.rowId} (match ${alert.matchId}): the match belongs to another user; not settled`,
        );
        return false;
      }
      const row = await tx.notification.findUnique({
        where: { id: alert.rowId },
        select: { payload: true },
      });
      const read = row ? parseDelivery(row.payload) : null;
      if (!row || !read || !read.ok) return false;
      if (read.state.status === 'SENT') return true;
      const now = new Date();
      if (isStale(read.state, now)) {
        const written = await this.writeIfVersion(
          tx,
          alert.rowId,
          read.state.version,
          withDelivery(row.payload, abandoned(read.state, now)),
        );
        if (written)
          this.logger.warn(
            `alert for match ${alert.matchId}: an interrupted send was found; marked UNKNOWN, not re-sent`,
          );
        else
          this.logger.log(
            `alert for match ${alert.matchId}: the interrupted send recorded its outcome meanwhile; that outcome is kept`,
          );
      }
      return false;
    });
    if (!arrived) return;
    const match = await this.prisma.jobMatch.findUnique({
      where: { id: alert.matchId },
      select: {
        id: true,
        notifiedAt: true,
        opportunityScore: true,
        scoreBreakdown: true,
      },
    });
    if (match && !match.notifiedAt) await this.markNotified(match);
  }

  /**
   * Moves a record this pass picked, and left exactly as it found it, behind
   * every record now due. Compare-and-set on the whole record: if anything
   * wrote it meanwhile (this pass's own send, another pass), nothing changes.
   * Never throws: a record that could not be moved is only picked again.
   */
  private async deferIfUnchanged(
    alert: OpenAlert,
    state: DeliveryState,
  ): Promise<boolean> {
    const selected = (alert.payload as { delivery: unknown }).delivery;
    const now = new Date();
    const patch = {
      version: state.version + 1,
      updatedAt: now.toISOString(),
      nextAttemptAt: new Date(now.getTime() + RECHECK_DELAY_MS).toISOString(),
    };
    try {
      const changed = await this.prisma.$executeRaw`
        UPDATE notifications
        SET payload = jsonb_set(payload, '{delivery}', (payload->'delivery') || ${JSON.stringify(patch)}::jsonb)
        WHERE id = ${alert.rowId} AND payload->'delivery' = ${JSON.stringify(selected)}::jsonb`;
      return changed === 1;
    } catch (err) {
      this.logger.error(
        `alert for match ${alert.matchId}: its next look could not be moved back (${err instanceof Error ? err.message : err})`,
      );
      return false;
    }
  }

  /**
   * Option 2 (design revision 7.2, 5.2 and 5.5): sends the corrections S1 records, and the
   * summaries that replace them when more than SUMMARY_ABOVE can be sent for one user. Runs
   * right after retryUndelivered(), ahead of the AI-budget check: it makes no AI call.
   *
   * In order:
   *   1. forming (S3): for each user with more than SUMMARY_ABOVE due corrections, one
   *      transaction absorbs them into a summary, or leaves them (formSummaries());
   *   2. one bounded query over correction and summary rows (optionTwoRowsSql()):
   *      - due corrections: QUEUED and due RETRY records, whatever their age (A3), oldest due
   *        first, at most CORRECTION_BATCH. With Telegram configured, it leaves out (B4) every
   *        correction whose user still has more than SUMMARY_ABOVE due, counted in the same
   *        query, and every correction of a user whose group waits in this pass (B1);
   *      - due summaries, oldest due first, at most CORRECTION_BATCH;
   *      - stale: SENDING records older than a live attempt could be (A2). Marked UNKNOWN,
   *        never re-sent, coverage kept;
   *      - malformed: at most MALFORMED_SHOWN, for one warning. Never sent, never written;
   *   3. stale records are settled;
   *   4. due corrections are judged and sent one by one (5.2);
   *   5. due summaries are claimed and sent (5.5).
   *
   * `clock` is read at each step, as `new Date()` is on the alert path; tests move it.
   * Returns how many messages, corrections and summaries, Telegram took.
   */
  async sendDueCorrections(
    clock: () => Date = () => new Date(),
  ): Promise<number> {
    const forming = await this.formSummaries(clock);
    const now = clock();
    const nowIso = now.toISOString();
    const staleIso = new Date(now.getTime() - STALE_SENDING_MS).toISOString();
    const rows = await this.prisma.$queryRaw<OptionTwoRow[]>`
      WITH ${optionTwoRowsSql(nowIso)},
      ${overUsersCte},
      picked AS (
        (SELECT 'due' AS bucket, id, NULL::bigint AS "malformedTotal"
         FROM v
         WHERE kind = ${CORRECTION_KIND} AND due
           AND (NOT ${forming.exclude}::boolean
                OR ("userId" NOT IN (SELECT "userId" FROM over)
                    AND NOT ("userId" = ANY(${forming.waiting}::text[]))))
         ORDER BY due_iso COLLATE "C", id
         LIMIT ${CORRECTION_BATCH})
        UNION ALL
        (SELECT 'due-summary', id, NULL
         FROM v
         WHERE kind = ${CORRECTION_SUMMARY_KIND} AND due
         ORDER BY due_iso COLLATE "C", id
         LIMIT ${CORRECTION_BATCH})
        UNION ALL
        (SELECT 'stale', id, NULL
         FROM v
         WHERE well_formed AND d->>'status' = 'SENDING'
           AND d->>'updatedAt' COLLATE "C" < ${staleIso}
         ORDER BY d->>'updatedAt' COLLATE "C", id
         LIMIT ${CORRECTION_BATCH})
        UNION ALL
        (SELECT 'malformed', id, count(*) OVER ()
         FROM v
         WHERE NOT well_formed
         ORDER BY created_iso COLLATE "C", id
         LIMIT ${MALFORMED_SHOWN})
      )
      SELECT p.bucket, n.id AS "rowId", n."userId", n.payload, p."malformedTotal"
      FROM picked p
      JOIN notifications n ON n.id = p.id`;

    const stale: { rowId: string; matchId: string }[] = [];
    const staleSummaries: { rowId: string; userId: string }[] = [];
    const due: { rowId: string; matchId: string; version: number }[] = [];
    const dueSummaries: { rowId: string; userId: string; version: number }[] =
      [];
    const malformed: string[] = [];
    let malformedTotal = 0;
    for (const row of rows) {
      const read = parseDelivery(row.payload);
      const items = isSummaryPayload(row.payload)
        ? parseSummary(row.payload)
        : null;
      const matchId = items ? null : correctsMatchIdOf(row.payload);
      // parseDelivery() reads a row with no delivery record as a legacy alert (SENT). A
      // correction or a summary is always created with one, so for them that row is malformed.
      const problem = !read.ok
        ? read.problem
        : read.legacy
          ? 'no delivery record'
          : items
            ? items.ok
              ? null
              : items.problem
            : matchId
              ? null
              : 'no correctsMatchId';
      if (!read.ok || problem !== null) {
        malformed.push(
          `notification ${row.rowId}: ${read.ok ? problem : read.problem}`,
        );
        malformedTotal = Math.max(
          malformedTotal,
          Number(row.malformedTotal ?? 0),
        );
      } else if (row.bucket === 'stale' && matchId) {
        stale.push({ rowId: row.rowId, matchId });
      } else if (row.bucket === 'stale' && items) {
        staleSummaries.push({ rowId: row.rowId, userId: row.userId });
      } else if (row.bucket === 'due' && matchId) {
        due.push({ rowId: row.rowId, matchId, version: read.state.version });
      } else if (row.bucket === 'due-summary' && items) {
        dueSummaries.push({
          rowId: row.rowId,
          userId: row.userId,
          version: read.state.version,
        });
      } else {
        this.logger.error(
          `alert correction ${row.rowId}: read as malformed by the query and as well-formed by parseDelivery; left alone`,
        );
      }
    }
    if (malformed.length > 0)
      this.logger.warn(
        `alert corrections: ${Math.max(malformedTotal, malformed.length)} malformed correction record(s), held and never sent: ` +
          malformed.join('; ') +
          (malformedTotal > MALFORMED_SHOWN ? '; …' : ''),
      );

    for (const s of stale) {
      try {
        await this.settleStaleCorrection(s.rowId, s.matchId, clock);
      } catch (err) {
        this.logger.error(
          `alert correction ${s.rowId}: settling a stale send failed (${err instanceof Error ? err.message : err})`,
        );
      }
    }
    for (const s of staleSummaries) {
      try {
        await this.settleStaleSummary(s.rowId, s.userId, clock);
      } catch (err) {
        this.logger.error(
          `alert correction summary ${s.rowId}: settling a stale send failed (${err instanceof Error ? err.message : err})`,
        );
      }
    }
    let sent = 0;
    for (const d of due) {
      try {
        if (await this.sendCorrection(d.rowId, d.matchId, d.version, clock))
          sent++;
      } catch (err) {
        this.logger.error(
          `alert correction ${d.rowId} (match ${d.matchId}): ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    for (const d of dueSummaries) {
      try {
        if (await this.sendSummary(d.rowId, d.userId, d.version, clock)) sent++;
      } catch (err) {
        this.logger.error(
          `alert correction summary ${d.rowId}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    if (due.length + dueSummaries.length > 0)
      this.logger.log(
        `alert corrections: ${sent} of ${due.length + dueSummaries.length} due sent (${dueSummaries.length} summaries)`,
      );
    return sent;
  }

  /**
   * 5.5, forming (S3): for the users with more than SUMMARY_ABOVE distinct due matches (S4),
   * those whose oldest due correction is oldest first, at most SUMMARY_USERS_PER_PASS. Skipped
   * without Telegram, or while it is held (B3).
   *
   * Returns what the individual path needs (B4): `exclude`, whether it must leave alone a user
   * who still has more than SUMMARY_ABOVE distinct due matches, counted by the same rule
   * (formingUsersSql and B4's CTE share it; S4). That holds only when summaries are possible,
   * that is with Telegram configured: without it, each correction is recorded in-app on its
   * own (A4). And
   * `waiting`, the users whose group waits in this pass (B1), at most SUMMARY_USERS_PER_PASS.
   */
  private async formSummaries(
    clock: () => Date,
  ): Promise<{ exclude: boolean; waiting: string[] }> {
    if (!this.telegram.isConfigured()) return { exclude: false, waiting: [] };
    if (this.telegram.heldReason() !== null)
      return { exclude: true, waiting: [] };
    const users = await this.prisma.$queryRaw<{ userId: string }[]>(
      formingUsersSql(clock().toISOString()),
    );
    const waiting: string[] = [];
    for (const { userId } of users) {
      try {
        if ((await this.formSummary(userId, clock)) === 'wait')
          waiting.push(userId);
      } catch (err) {
        // Fail closed: the group is left for the next pass, never sent one by one.
        waiting.push(userId);
        this.logger.error(
          `alert corrections: forming a summary for user ${userId} failed (${err instanceof Error ? err.message : err}); left for the next pass`,
        );
      }
    }
    return { exclude: true, waiting };
  }

  /**
   * Forming one user's summary (5.5), in one transaction: the per-user lock; the user's due
   * corrections, at most one per match (S4: the oldest due, ties to the smallest id), oldest
   * due first, at most SUMMARY_MAX_ITEMS (formingPickSql); their per-alert locks in
   * match-id order; each correction re-read under its lock and judged as 5.2 judges it, with
   * 5.2's writes; then planSummary() (B1). A summary absorbs the corrections that can be sent:
   * each is moved to FAILED `summarised in <id>` by a version compare-and-set, and its coverage
   * rows are repointed to the summary, in place (a transfer, not a release: C7).
   */
  private async formSummary(
    userId: string,
    clock: () => Date,
  ): Promise<'formed' | 'wait' | 'none'> {
    return this.prisma.$transaction(async (tx) => {
      await lockUserCorrections(tx, userId);
      if (correctionTestHooks.formingLocked)
        await correctionTestHooks.formingLocked(userId);
      const now = clock();
      // S4 (plan r4, 4.4): at most one correction per match, the oldest due (ties: smallest id).
      const picked = await tx.$queryRaw<{ id: string; version: bigint }[]>(
        formingPickSql(now.toISOString(), userId),
      );
      if (picked.length <= SUMMARY_ABOVE) return 'none';
      const matchOf = new Map(
        (
          await tx.notification.findMany({
            where: { id: { in: picked.map((p) => p.id) } },
            select: { id: true, payload: true },
          })
        ).map((r) => [r.id, correctsMatchIdOf(r.payload)]),
      );
      await this.lockAlerts(
        tx,
        [...matchOf.values()].filter((m): m is string => m !== null),
      );

      let waits = false;
      const sendable: {
        id: string;
        matchId: string;
        jobId: string;
        payload: unknown;
        state: DeliveryState;
        createdAt: Date;
      }[] = [];
      for (const p of picked) {
        const matchId = matchOf.get(p.id);
        if (!matchId) continue;
        // Re-read under its lock: skipped if its record changed since the query read it.
        const row = await tx.notification.findUnique({
          where: { id: p.id },
          select: { payload: true, createdAt: true },
        });
        const read = row ? parseDelivery(row.payload) : null;
        if (
          !row ||
          !read?.ok ||
          read.legacy ||
          read.state.version !== Number(p.version) ||
          !isDue(read.state, now)
        )
          continue;
        const state = read.state;
        const judgement = await this.readJudgement(tx, userId, matchId, {
          messageRowId: p.id,
        });
        const plan = this.planFor(judgement, row.createdAt, now, true, null);
        if (
          !(await this.settleAndRelease(
            tx,
            matchId,
            judgement.covered,
            plan,
            now,
            p.id,
          ))
        ) {
          waits = true;
          continue;
        }
        const outcome = plan.outcome;
        if (outcome.kind === 'wait') {
          waits = true;
          continue;
        }
        if (outcome.kind === 'fail') {
          if (
            await this.failCorrection(
              tx,
              p.id,
              row.payload,
              state,
              now,
              outcome.reason,
            )
          )
            this.logger.log(
              `alert correction ${p.id} (match ${matchId}) ended FAILED (${outcome.reason}); its coverage is released`,
            );
          continue;
        }
        if (!judgement.match) continue; // planCorrection failed it already
        sendable.push({
          id: p.id,
          matchId,
          jobId: judgement.match.jobId,
          payload: row.payload,
          state,
          createdAt: row.createdAt,
        });
      }

      const decision = planSummary({ waits, sendable: sendable.length });
      if (decision !== 'form') return decision;

      const items: SummaryItem[] = [];
      for (const s of sendable) {
        const covered = await tx.alertCorrectionCoverage.findMany({
          where: { messageRowId: s.id },
          orderBy: { alertRowId: 'asc' },
          select: { alertRowId: true },
        });
        items.push({
          correctionId: s.id,
          correctsMatchId: s.matchId,
          jobId: s.jobId,
          alertRowIds: covered.map((c) => c.alertRowId),
          createdAt: s.createdAt.toISOString(),
        });
      }
      const payload = {
        kind: CORRECTION_SUMMARY_KIND,
        items,
        delivery: queued(now),
      };
      if (correctionTestHooks.beforeSummaryWrite)
        await correctionTestHooks.beforeSummaryWrite(payload);
      // S4 belt (plan r4, 4.4): never commit a summary that its own claim would refuse. A throw
      // rolls the whole forming transaction back (K15's path); formSummaries() logs it.
      const check = parseSummary(payload);
      if (!check.ok)
        throw new Error(
          `forming would write a malformed summary (${check.problem}); nothing is formed`,
        );
      const summary = await tx.notification.create({
        data: {
          userId,
          type: NotificationType.NEW_MATCHES,
          payload: payload as unknown as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      for (const s of sendable) {
        if (correctionTestHooks.beforeAbsorb)
          await correctionTestHooks.beforeAbsorb(s.id);
        const absorbed = await this.writeIfVersion(
          tx,
          s.id,
          s.state.version,
          withDelivery(
            s.payload,
            failedUnsent(s.state, now, `summarised in ${summary.id}`),
          ),
        );
        if (!absorbed)
          throw new Error(
            `correction ${s.id} changed while it was absorbed; nothing is formed`,
          );
        // A transfer, not a release (C7): repointed in place, never deleted.
        await tx.alertCorrectionCoverage.updateMany({
          where: { messageRowId: s.id },
          data: { messageRowId: summary.id },
        });
      }
      if (correctionTestHooks.inForming)
        await correctionTestHooks.inForming(summary.id);
      this.logger.log(
        `alert corrections: ${sendable.length} corrections for user ${userId} summarised in ${summary.id}`,
      );
      return 'formed';
    });
  }

  /**
   * One due correction (5.2). Under the per-alert lock, in one transaction: re-read it, read
   * the match, the covered alert rows and the application, and apply planCorrection(). Then,
   * outside every lock, send it, and write the outcome under the lock again (A6).
   */
  private async sendCorrection(
    rowId: string,
    matchId: string,
    selectedVersion: number,
    clock: () => Date,
  ): Promise<boolean> {
    const configured = this.telegram.isConfigured();
    const held = configured ? this.telegram.heldReason() : null;

    const claim = await this.prisma.$transaction(
      async (tx): Promise<CorrectionClaim> => {
        await this.lockAlert(tx, matchId);
        const now = clock();
        const row = await tx.notification.findUnique({
          where: { id: rowId },
          select: { userId: true, payload: true, createdAt: true },
        });
        const read = row ? parseDelivery(row.payload) : null;
        if (
          !row ||
          !read?.ok ||
          read.state.version !== selectedVersion ||
          !isDue(read.state, now)
        )
          return {
            kind: 'skip',
            reason: 'its record changed after it was selected',
          };
        const state = read.state;

        const judgement = await this.readJudgement(tx, row.userId, matchId, {
          messageRowId: rowId,
        });
        if (correctionTestHooks.afterClaimRead)
          await correctionTestHooks.afterClaimRead(rowId);
        const plan = this.planFor(
          judgement,
          row.createdAt,
          now,
          configured,
          held,
        );

        if (
          !(await this.settleAndRelease(
            tx,
            matchId,
            judgement.covered,
            plan,
            now,
            rowId,
          ))
        )
          return {
            kind: 'wait',
            reason: 'a covered alert recorded its outcome meanwhile',
          };

        const outcome = plan.outcome;
        if (outcome.kind === 'wait')
          return { kind: 'wait', reason: outcome.reason };
        if (outcome.kind === 'fail') {
          if (
            !(await this.failCorrection(
              tx,
              rowId,
              row.payload,
              state,
              now,
              outcome.reason,
            ))
          )
            return {
              kind: 'skip',
              reason: 'its record changed while it was judged',
            };
          return { kind: 'failed', reason: outcome.reason };
        }

        // Fresh content: the match as it is now, never createdFor.
        const match = judgement.match;
        if (!match?.verdict)
          return { kind: 'skip', reason: 'the match has no verdict' }; // planCorrection failed it already
        const text = correctionText({
          wording: outcome.wording,
          verdict: match.verdict,
          reason: match.verdictReason,
          title: match.job.title,
          company: match.job.company.name,
          detailsUrl: this.dashboardUrl
            ? `${this.dashboardUrl}/jobs/${match.jobId}`
            : null,
        });
        const sent = {
          verdict: match.verdict,
          code: match.verdictCode,
          reason: match.verdictReason,
          wording: outcome.wording,
        };
        const next =
          outcome.kind === 'in-app'
            ? inAppOnly(state, now)
            : startSending(state, now);
        const claimed = await this.writeIfVersion(
          tx,
          rowId,
          state.version,
          withDelivery({ ...(row.payload as object), sent, text }, next),
        );
        if (!claimed)
          return {
            kind: 'skip',
            reason: 'its record changed while it was judged',
          };
        return outcome.kind === 'in-app'
          ? { kind: 'in-app' }
          : { kind: 'send', text, state: next };
      },
    );

    if (claim.kind === 'skip' || claim.kind === 'wait') {
      this.logger.log(
        `alert correction ${rowId} (match ${matchId}) not sent now: ${claim.reason}`,
      );
      return false;
    }
    if (claim.kind === 'failed') {
      this.logger.log(
        `alert correction ${rowId} (match ${matchId}) ended FAILED (${claim.reason}); its coverage is released`,
      );
      return false;
    }
    if (claim.kind === 'in-app') {
      this.logger.log(
        `[alert correction] (telegram not configured) recorded in-app for match ${matchId}`,
      );
      return false;
    }

    if (correctionTestHooks.beforeSend)
      await correctionTestHooks.beforeSend(rowId);
    let outcome: SendOutcome;
    try {
      await this.telegram.send(claim.text);
      outcome = { ok: true };
    } catch (err) {
      outcome = sendFailureOf(err);
    }
    if (correctionTestHooks.beforeOutcome)
      await correctionTestHooks.beforeOutcome(rowId);
    const next = afterSend(claim.state, outcome, clock());
    await this.recordCorrectionOutcome(
      rowId,
      matchId,
      claim.state.version,
      next,
    );
    if (!outcome.ok) {
      const when =
        next.status === 'RETRY' ? `; next try after ${next.nextAttemptAt}` : '';
      this.logger.error(
        `telegram delivery for alert correction ${rowId} (match ${matchId}): ${outcome.error} -> ${next.status}${when}`,
      );
    }
    return outcome.ok;
  }

  /**
   * One due summary (5.5), the steps of 5.2. The claim, in one transaction: the per-user
   * lock; the summary re-read; its items still in it (B7: an item counts only while at least
   * one of its alert rows is still covered by this summary); their per-alert locks in
   * match-id order; each item judged by 5.2's checks with its own `createdAt` (B5). An item
   * that fails is dropped: only this summary's coverage rows for its alerts are released, and
   * the drop is recorded in `payload.dropped`. Then the send, outside every lock, and the
   * outcome under the locks again. A wait, held Telegram included, writes nothing.
   */
  private async sendSummary(
    rowId: string,
    userId: string,
    selectedVersion: number,
    clock: () => Date,
  ): Promise<boolean> {
    const configured = this.telegram.isConfigured();
    const held = configured ? this.telegram.heldReason() : null;

    let claim: SummaryClaim;
    try {
      claim = await this.prisma.$transaction(
        async (tx): Promise<SummaryClaim> => {
          await lockUserCorrections(tx, userId);
          const now = clock();
          const row = await tx.notification.findUnique({
            where: { id: rowId },
            select: { userId: true, payload: true },
          });
          const read = row ? parseDelivery(row.payload) : null;
          const parsed = row ? parseSummary(row.payload) : null;
          if (
            !row ||
            row.userId !== userId ||
            !read?.ok ||
            read.legacy ||
            !parsed?.ok ||
            read.state.version !== selectedVersion ||
            !isDue(read.state, now)
          )
            return {
              kind: 'skip',
              reason: 'its record changed after it was selected',
            };
          const state = read.state;
          if (held) throw new SummaryWait(`sending is held: ${held}`);

          // B7: the coverage rows that point at this summary are its item set.
          const stillCovered = new Set(
            (
              await tx.alertCorrectionCoverage.findMany({
                where: { messageRowId: rowId },
                select: { alertRowId: true },
              })
            ).map((c) => c.alertRowId),
          );
          const items = parsed.items.filter((i) =>
            i.alertRowIds.some((id) => stillCovered.has(id)),
          );
          await this.lockAlerts(
            tx,
            items.map((i) => i.correctsMatchId),
          );
          const judged: {
            item: SummaryItem;
            judgement: Judgement;
            plan: CorrectionPlan;
          }[] = [];
          for (const item of items) {
            const judgement = await this.readJudgement(
              tx,
              userId,
              item.correctsMatchId,
              { messageRowId: rowId, alertRowId: { in: item.alertRowIds } },
            );
            judged.push({
              item,
              judgement,
              plan: this.planFor(
                judgement,
                new Date(item.createdAt),
                now,
                configured,
                null,
              ),
            });
          }
          if (correctionTestHooks.afterSummaryClaimRead)
            await correctionTestHooks.afterSummaryClaimRead(rowId);
          for (const j of judged)
            if (j.plan.outcome.kind === 'wait')
              throw new SummaryWait(j.plan.outcome.reason);

          const kept: {
            item: SummaryItem;
            match: NonNullable<Judgement['match']>;
            wording: CorrectionWording;
          }[] = [];
          const dropped: {
            correctsMatchId: string;
            reason: string;
            at: string;
          }[] = [];
          for (const j of judged) {
            if (
              !(await this.settleAndRelease(
                tx,
                j.item.correctsMatchId,
                j.judgement.covered,
                j.plan,
                now,
                rowId,
              ))
            )
              throw new SummaryWait(
                'a covered alert recorded its outcome meanwhile',
              );
            const outcome = j.plan.outcome;
            if (outcome.kind === 'fail') {
              await tx.alertCorrectionCoverage.deleteMany({
                where: {
                  messageRowId: rowId,
                  alertRowId: { in: j.item.alertRowIds },
                },
              });
              dropped.push({
                correctsMatchId: j.item.correctsMatchId,
                reason: outcome.reason,
                at: now.toISOString(),
              });
              continue;
            }
            if (outcome.kind === 'wait' || !j.judgement.match) continue; // a wait threw above
            kept.push({
              item: j.item,
              match: j.judgement.match,
              wording: outcome.wording,
            });
          }

          const earlier: unknown = (row.payload as { dropped?: unknown })
            .dropped;
          const record = {
            ...(row.payload as object),
            ...(dropped.length > 0
              ? {
                  dropped: [
                    ...(Array.isArray(earlier) ? (earlier as unknown[]) : []),
                    ...dropped,
                  ],
                }
              : {}),
          };
          if (kept.length === 0) {
            const failed = await this.writeIfVersion(
              tx,
              rowId,
              state.version,
              withDelivery(record, failedUnsent(state, now, 'no item left')),
            );
            if (!failed)
              return {
                kind: 'skip',
                reason: 'its record changed while it was judged',
              };
            return { kind: 'failed', reason: 'no item left' };
          }

          // Fresh content: each line from its match as it is now. Items in the order their
          // corrections were created, oldest first, then by id.
          kept.sort((a, b) =>
            a.item.createdAt !== b.item.createdAt
              ? a.item.createdAt < b.item.createdAt
                ? -1
                : 1
              : a.item.correctionId < b.item.correctionId
                ? -1
                : 1,
          );
          const lines: SummaryLine[] = kept.map((k) => ({
            wording: k.wording,
            verdict: k.match.verdict ?? '',
            reason: k.match.verdictReason,
            title: k.match.job.title,
            company: k.match.job.company.name,
            detailsUrl: this.dashboardUrl
              ? `${this.dashboardUrl}/jobs/${k.match.jobId}`
              : null,
          }));
          const text = summaryText(lines);
          const sent = {
            items: kept.map((k) => ({
              correctsMatchId: k.item.correctsMatchId,
              jobId: k.match.jobId,
              verdict: k.match.verdict,
              code: k.match.verdictCode,
              reason: k.match.verdictReason,
              wording: k.wording,
            })),
          };
          const next = configured
            ? startSending(state, now)
            : inAppOnly(state, now);
          const claimed = await this.writeIfVersion(
            tx,
            rowId,
            state.version,
            withDelivery({ ...record, sent, text }, next),
          );
          if (!claimed)
            return {
              kind: 'skip',
              reason: 'its record changed while it was judged',
            };
          return configured
            ? {
                kind: 'send',
                text,
                state: next,
                matchIds: kept.map((k) => k.item.correctsMatchId),
              }
            : { kind: 'in-app' };
        },
      );
    } catch (err) {
      if (!(err instanceof SummaryWait)) throw err;
      this.logger.log(
        `alert correction summary ${rowId} not sent now: ${err.message}`,
      );
      return false;
    }

    if (claim.kind === 'skip') {
      this.logger.log(
        `alert correction summary ${rowId} not sent now: ${claim.reason}`,
      );
      return false;
    }
    if (claim.kind === 'failed') {
      this.logger.log(
        `alert correction summary ${rowId} ended FAILED (${claim.reason})`,
      );
      return false;
    }
    if (claim.kind === 'in-app') {
      this.logger.log(
        `[alert correction summary] (telegram not configured) recorded in-app: ${rowId}`,
      );
      return false;
    }

    if (correctionTestHooks.beforeSend)
      await correctionTestHooks.beforeSend(rowId);
    let outcome: SendOutcome;
    try {
      await this.telegram.send(claim.text);
      outcome = { ok: true };
    } catch (err) {
      outcome = sendFailureOf(err);
    }
    if (correctionTestHooks.beforeOutcome)
      await correctionTestHooks.beforeOutcome(rowId);
    const next = afterSend(claim.state, outcome, clock());
    await this.recordSummaryOutcome(
      rowId,
      userId,
      claim.matchIds,
      claim.state.version,
      next,
    );
    if (!outcome.ok) {
      const when =
        next.status === 'RETRY' ? `; next try after ${next.nextAttemptAt}` : '';
      this.logger.error(
        `telegram delivery for alert correction summary ${rowId}: ${outcome.error} -> ${next.status}${when}`,
      );
    }
    return outcome.ok;
  }

  /**
   * What 5.2 judges a correction, or one item of a summary, by: the match as it is now, the
   * covered alert rows that `coverage` selects, and the application. Read under the match's
   * per-alert lock, which the caller holds.
   *
   * S4 (plan r4, 4.2): the match is read in ONE statement, the A7 decision point, together
   * with the user's active resume version and that version's match for the same job. One
   * statement has one snapshot, so the active version and its match can never be an
   * inconsistent pair, and the match's own verdict comes from the same moment. A plain read:
   * no new lock.
   *
   * S4 r2 (ownership): the match must belong to `userId`, the correction's or summary's own
   * user. The match id comes from a JSON payload; one that names another user's match reads as
   * no match ("match no longer exists"), so it is never judged or sent to this user (K57b).
   */
  private async readJudgement(
    tx: Prisma.TransactionClient,
    userId: string,
    matchId: string,
    coverage: Prisma.AlertCorrectionCoverageWhereInput,
  ): Promise<Judgement> {
    if (correctionTestHooks.beforeJudgementRead)
      await correctionTestHooks.beforeJudgementRead(matchId);
    const [m] = await tx.$queryRaw<
      {
        verdict: string | null;
        verdictCode: string | null;
        verdictReason: string | null;
        jobId: string;
        title: string;
        company: string;
        resumeVersionId: string;
        activeVersion: string | null;
        activeVerdict: string | null;
      }[]
    >`
      SELECT m.verdict, m."verdictCode", m."verdictReason", m."jobId",
             j.title, c.name AS company, m."resumeVersionId",
             av.id AS "activeVersion", am.verdict AS "activeVerdict"
      FROM job_matches m
      JOIN jobs j ON j.id = m."jobId"
      JOIN companies c ON c.id = j."companyId"
      LEFT JOIN resume_versions av ON av.id = (${activeVersionSql(userId)})
      LEFT JOIN job_matches am
        ON am."userId" = m."userId" AND am."jobId" = m."jobId"
       AND am."resumeVersionId" = av.id
      WHERE m.id = ${matchId} AND m."userId" = ${userId}`;
    if (correctionTestHooks.afterJudgementRead)
      await correctionTestHooks.afterJudgementRead(matchId);
    const match = m
      ? {
          verdict: m.verdict,
          verdictCode: m.verdictCode,
          verdictReason: m.verdictReason,
          jobId: m.jobId,
          job: { title: m.title, company: { name: m.company } },
        }
      : null;
    // A7 (D-S4-1 (ii)): only when a newer active version's match for the job says APPLY.
    const supersededByActiveVersion =
      !!m &&
      m.activeVersion !== null &&
      m.activeVersion !== m.resumeVersionId &&
      m.activeVerdict === 'APPLY';
    const covered = (
      await tx.alertCorrectionCoverage.findMany({
        where: coverage,
        orderBy: { alertRowId: 'asc' },
        select: { alertRowId: true, alert: { select: { payload: true } } },
      })
    ).map((c) => ({
      alertRowId: c.alertRowId,
      payload: c.alert.payload,
      read: parseDelivery(c.alert.payload),
    }));
    const actedOn = match
      ? await this.alreadyActedOn(userId, match.jobId, tx)
      : false;
    return { match, covered, actedOn, supersededByActiveVersion };
  }

  /** planCorrection() (5.2's checks, in the design's order) over a judgement. */
  private planFor(
    judgement: Judgement,
    createdAt: Date,
    now: Date,
    configured: boolean,
    held: string | null,
  ): CorrectionPlan {
    return planCorrection({
      verdict: judgement.match ? judgement.match.verdict : undefined,
      rows: judgement.covered.map((c) => ({
        alertRowId: c.alertRowId,
        kind: classifyCoveredRow(c.read, now),
      })),
      createdAt,
      now,
      actedOn: judgement.actedOn,
      configured,
      held,
      supersededByActiveVersion: judgement.supersededByActiveVersion,
    });
  }

  /**
   * A1 and 5.2's releases for one plan. A dead alert send becomes UNKNOWN, as settle() does
   * it; and the rows that never arrived stop being covered by `owner`, the correction or
   * summary that covers them. False when a dead send recorded its own outcome meanwhile: that
   * outcome stands, and the caller waits for the next pass to judge it.
   */
  private async settleAndRelease(
    tx: Prisma.TransactionClient,
    matchId: string,
    covered: Judgement['covered'],
    plan: CorrectionPlan,
    now: Date,
    owner: string,
  ): Promise<boolean> {
    for (const c of covered) {
      if (!plan.settle.includes(c.alertRowId) || !c.read.ok) continue;
      const settled = await this.writeIfVersion(
        tx,
        c.alertRowId,
        c.read.state.version,
        withDelivery(c.payload, abandoned(c.read.state, now)),
      );
      if (!settled) return false;
      this.logger.warn(
        `alert row ${c.alertRowId} (match ${matchId}): an interrupted send was found; marked UNKNOWN, not re-sent`,
      );
    }
    if (plan.release.length > 0)
      await tx.alertCorrectionCoverage.deleteMany({
        where: { messageRowId: owner, alertRowId: { in: plan.release } },
      });
    return true;
  }

  /**
   * A correction ended FAILED before any send (5.2), its coverage released in the same
   * transaction (C7). False when its record changed meanwhile: nothing is written.
   */
  private async failCorrection(
    tx: Prisma.TransactionClient,
    rowId: string,
    payload: unknown,
    state: DeliveryState,
    now: Date,
    reason: string,
  ): Promise<boolean> {
    const failed = await this.writeIfVersion(
      tx,
      rowId,
      state.version,
      withDelivery(payload, failedUnsent(state, now, reason)),
    );
    if (!failed) return false;
    if (correctionTestHooks.beforeRelease)
      await correctionTestHooks.beforeRelease(rowId);
    await tx.alertCorrectionCoverage.deleteMany({
      where: { messageRowId: rowId },
    });
    return true;
  }

  /** Per-alert locks of several matches (5.5): each once, in ascending match-id order. */
  private async lockAlerts(
    tx: Prisma.TransactionClient,
    matchIds: string[],
  ): Promise<void> {
    for (const id of [...new Set(matchIds)].sort())
      await this.lockAlert(tx, id);
  }

  /** A2 for a correction: under its per-alert lock. */
  private settleStaleCorrection(
    rowId: string,
    matchId: string,
    clock: () => Date,
  ): Promise<void> {
    return this.settleStale(
      rowId,
      (tx) => this.lockAlert(tx, matchId),
      clock,
      `alert correction ${rowId} (match ${matchId})`,
    );
  }

  /** A2 for a summary: under the per-user lock. Its coverage does not change (B6). */
  private settleStaleSummary(
    rowId: string,
    userId: string,
    clock: () => Date,
  ): Promise<void> {
    return this.settleStale(
      rowId,
      (tx) => lockUserCorrections(tx, userId),
      clock,
      `alert correction summary ${rowId}`,
    );
  }

  /**
   * A2: a correction or summary left SENDING longer than any live attempt is marked UNKNOWN,
   * under its lock, with a version compare-and-set. It is never re-sent and keeps its
   * coverage. If its outcome was recorded meanwhile, that outcome is kept.
   */
  private async settleStale(
    rowId: string,
    lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
    clock: () => Date,
    what: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lock(tx);
      const now = clock();
      const row = await tx.notification.findUnique({
        where: { id: rowId },
        select: { payload: true },
      });
      const read = row ? parseDelivery(row.payload) : null;
      if (!row || !read?.ok || !isStale(read.state, now)) return;
      const written = await this.writeIfVersion(
        tx,
        rowId,
        read.state.version,
        withDelivery(row.payload, abandoned(read.state, now)),
      );
      if (written)
        this.logger.warn(
          `${what}: an interrupted send was found; marked UNKNOWN, not re-sent`,
        );
    });
  }

  /** A6 for a correction: under its per-alert lock. */
  private recordCorrectionOutcome(
    rowId: string,
    matchId: string,
    claimedVersion: number,
    next: DeliveryState,
  ): Promise<void> {
    return this.recordMessageOutcome(
      rowId,
      (tx) => this.lockAlert(tx, matchId),
      claimedVersion,
      next,
      `alert correction ${rowId}`,
    );
  }

  /** A6 for a summary: the per-user lock, then the per-alert locks of the items it sent. */
  private recordSummaryOutcome(
    rowId: string,
    userId: string,
    matchIds: string[],
    claimedVersion: number,
    next: DeliveryState,
  ): Promise<void> {
    return this.recordMessageOutcome(
      rowId,
      async (tx) => {
        await lockUserCorrections(tx, userId);
        await this.lockAlerts(tx, matchIds);
      },
      claimedVersion,
      next,
      `alert correction summary ${rowId}`,
    );
  }

  /**
   * A6: a correction's or summary's send outcome, written under its locks, only over the
   * SENDING record that send claimed. The one exception is a late SENT over UNKNOWN, as in
   * record(): it is only ever more accurate, and SENT and UNKNOWN both keep the coverage. A
   * FAILED outcome releases the coverage in the same transaction (C7): every row that points
   * at this message. Tried RECORD_TRIES times; if it never succeeds the record stays SENDING,
   * is later marked UNKNOWN (A2), and is never re-sent. Never throws.
   */
  private async recordMessageOutcome(
    rowId: string,
    lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
    claimedVersion: number,
    next: DeliveryState,
    what: string,
  ): Promise<void> {
    for (let attempt = 1; attempt <= RECORD_TRIES; attempt++) {
      try {
        const done = await this.prisma.$transaction(async (tx) => {
          await lock(tx);
          if (correctionTestHooks.inOutcomeWrite)
            await correctionTestHooks.inOutcomeWrite(rowId);
          const row = await tx.notification.findUnique({
            where: { id: rowId },
            select: { payload: true },
          });
          const read = row ? parseDelivery(row.payload) : null;
          const current = read?.ok ? read.state : null;
          const ours =
            current &&
            (current.version === claimedVersion ||
              (next.status === 'SENT' && current.status === 'UNKNOWN'));
          if (!row || !current || !ours) {
            this.logger.warn(
              `${what} changed under a send` +
                (read && !read.ok
                  ? ` and is malformed (${read.problem})`
                  : '') +
                `; its outcome ${next.status} is not written`,
            );
            return true;
          }
          const written = await this.writeIfVersion(
            tx,
            rowId,
            current.version,
            withDelivery(row.payload, {
              ...next,
              version: current.version + 1,
            }),
          );
          if (!written) return false; // the record moved: read it again
          if (next.status === 'FAILED') {
            if (correctionTestHooks.beforeRelease)
              await correctionTestHooks.beforeRelease(rowId);
            await tx.alertCorrectionCoverage.deleteMany({
              where: { messageRowId: rowId },
            });
          }
          return true;
        });
        if (done) return;
      } catch (err) {
        if (attempt === RECORD_TRIES) {
          this.logger.error(
            `${what}: outcome ${next.status} not written (${err instanceof Error ? err.message : err}); ` +
              'it stays SENDING and will be marked UNKNOWN, so it is not re-sent',
          );
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
      }
    }
  }

  /**
   * Marks a match notified once its alert arrived. Wraps the NORMALIZED
   * modules, never the raw column: on a re-notify the column is already an
   * envelope, and wrapping it again would bury the modules a level deeper on
   * every send.
   */
  private async markNotified(match: {
    id: string;
    opportunityScore: number | null;
    scoreBreakdown: unknown;
  }): Promise<void> {
    await this.prisma.jobMatch.update({
      where: { id: match.id },
      data: {
        notifiedAt: new Date(),
        scoreBreakdown: {
          modules: readScoreModules(match.scoreBreakdown),
          notifiedScore: match.opportunityScore,
        } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  /**
   * Writes `payload` over the row only if its delivery record is still at
   * `version`: every write to an existing record goes through here or through
   * record(), which checks the same way. Every write bumps the version, so a
   * writer can never overwrite a record that changed after it read it.
   */
  private async writeIfVersion(
    db: Prisma.TransactionClient,
    rowId: string,
    version: number,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    const { count } = await db.notification.updateMany({
      where: {
        id: rowId,
        payload: { path: ['delivery', 'version'], equals: version },
      },
      data: { payload: payload as Prisma.InputJsonValue },
    });
    return count === 1;
  }

  /**
   * The per-alert lock claim() and settle() hold for the rest of their transaction. The one
   * shared definition (alert-lock.ts) is also taken by the correction hook (Option 2).
   */
  private lockAlert(tx: Prisma.TransactionClient, matchId: string) {
    return lockAlert(tx, matchId);
  }

  /**
   * Has the user already acted on this job? SAVED is a bookmark, not an action,
   * so it does not suppress a nudge — every later status does.
   */
  private async alreadyActedOn(
    userId: string,
    jobId: string,
    db: Pick<Prisma.TransactionClient, 'application'> = this.prisma,
  ): Promise<boolean> {
    const application = await db.application.findUnique({
      where: { userId_jobId: { userId, jobId } },
      select: { status: true },
    });
    return application != null && application.status !== 'SAVED';
  }

  /**
   * Decision-first format, v2 (23 Nov 2026; layout in telegram-format.ts): the decision and one
   * score, the title as the apply link, one line of facts, only the reasons specific to this job,
   * and a short analysis. The full analysis stays on the dashboard.
   */
  private formatMatch(
    match: {
      opportunityScore: number | null;
      overallScore: number;
      missingSkills: string[];
      scoreBreakdown: unknown;
      reasoning: string | null;
      job: {
        title: string;
        url: string;
        externalId: string;
        location: string | null;
        workMode: string | null;
        postedAt: Date | null;
        firstSeenAt: Date;
        salaryMin: number | null;
        salaryMax: number | null;
        currency: string | null;
        company: {
          name: string;
          atsProvider: string;
          atsIdentifier: string | null;
          careerPageUrl: string | null;
        };
      };
    },
    twinCount = 1,
    decision: Decision,
  ): string {
    const { job } = match;
    const listed = job.salaryMin != null || job.salaryMax != null;
    return formatAlert({
      action: decision.action,
      fitPct: match.overallScore,
      title: job.title,
      applyUrl: this.applyUrlFor(job),
      company: job.company.name,
      place: locationTags(job.location, job.workMode) || null,
      age: `posted ${ageLabel(job.postedAt, job.firstSeenAt)}`,
      salary: listed
        ? salaryLine(job.salaryMin, job.salaryMax, job.currency).replace(/^💰\s*/u, '')
        : null,
      reasons: decision.reasons,
      missingSkills: match.missingSkills,
      analysis: match.reasoning,
      twinCount,
    });
  }

  /**
   * The official-link rule: never route through an aggregator when a better link exists. A
   * direct-crawl job already carries the official URL; a board copy falls back to the company's
   * ATS board, then its career page, then the board's own link. The title link, the Apply button
   * and the "Apply via" line all use this one URL.
   */
  private applyUrlFor(job: {
    url: string;
    externalId: string;
    company: { atsProvider: string; atsIdentifier: string | null; careerPageUrl: string | null };
  }): string {
    if (!job.externalId.startsWith('remoteok-')) return job.url;
    const career = job.company.careerPageUrl;
    return (
      boardRootUrl(job.company.atsProvider, job.company.atsIdentifier) ??
      (career && !career.toLowerCase().includes('remoteok') ? career : null) ??
      job.url
    );
  }

  /** URL buttons (callback buttons need bot polling — Phase D-4). */
  private buildButtons(job: {
    id: string;
    url: string;
    externalId: string;
    company: { atsProvider: string; atsIdentifier: string | null; careerPageUrl: string | null };
  }) {
    // Job and career-page links come from external sources: a link that is not
    // http(s) gets no button at all (safeJobUrl), and the rest of the card stays.
    const applyUrl = safeJobUrl(this.applyUrlFor(job));

    const first: InlineButton[] = [];
    if (applyUrl) first.push({ text: '🚀 Apply', url: applyUrl });
    // "Read more": full description + why + track-application, on the dashboard.
    if (this.dashboardUrl) {
      first.push({
        text: '📄 Details',
        url: `${this.dashboardUrl}/jobs/${job.id}`,
      });
    }
    const rows: InlineButton[][] = first.length > 0 ? [first] : [];
    // "All openings" MUST point at the ATS board we actually crawl — not the
    // company's branded careers page, which shows different/cached jobs and
    // makes the notified job look "missing" (2026-07-09, AbhiBus report).
    const boardUrl = safeJobUrl(
      boardRootUrl(job.company.atsProvider, job.company.atsIdentifier) ??
        job.company.careerPageUrl,
    );
    if (boardUrl && boardUrl !== applyUrl) {
      rows.push([{ text: '🏢 All openings', url: boardUrl }]);
    }
    return rows;
  }

  /**
   * Records the alert in-app and pushes it, at most once per alert.
   *
   * One notification row per alert, created before the first send: its id is
   * what the "Applied" button carries back (callback_data is capped at 64 bytes,
   * so it holds this row, which resolves server-side to the user and the job —
   * see telegram-callback.ts), and its `payload.delivery` is the alert's
   * delivery record (alert-delivery.ts). A retry reuses the row, so the in-app
   * list shows each alert once and a later button still resolves.
   *
   *   'sent'          Telegram confirmed it now (or there is no channel: in-app only);
   *   'already-sent'  the record says it arrived earlier; nothing was sent now;
   *   'held'          nothing was sent now: refused for good, possibly arrived,
   *                   not yet due, in flight elsewhere, sending is held, or the
   *                   record is malformed.
   */
  private async deliver(
    matchId: string,
    userId: string,
    notifiedAt: Date | null,
    text: string,
    payload: Record<string, unknown>,
    buttons?: InlineButton[][],
  ): Promise<Delivery> {
    if (correctionTestHooks.beforeAlertClaim)
      await correctionTestHooks.beforeAlertClaim(matchId);
    const claim = await this.claim(matchId, userId, notifiedAt, {
      text,
      ...payload,
    });
    if (claim.kind === 'in-app') {
      this.logger.log(
        `[notification] (telegram not configured)\n${text.replace(/<[^>]+>/g, '')}`,
      );
      return 'sent';
    }
    if (claim.kind === 'already-sent') return 'already-sent';
    if (claim.kind === 'held') {
      this.logger.log(
        `alert for match ${matchId} not sent now: ${claim.reason}`,
      );
      return 'held';
    }

    const withApplied = this.appendAppliedButton(buttons, claim.rowId, payload);
    let outcome: SendOutcome;
    try {
      await this.telegram.send(text, { buttons: withApplied });
      outcome = { ok: true };
    } catch (err) {
      outcome =
        err instanceof TelegramSendError
          ? {
              ok: false,
              failure: err.failure,
              error: err.message,
              retryAfterSec: err.retryAfterSec,
            }
          : {
              ok: false,
              failure: 'ambiguous',
              error: err instanceof Error ? err.message : String(err),
            };
    }

    const next = afterSend(claim.state, outcome, new Date());
    await this.record(claim.rowId, claim.state.version, next);
    if (!outcome.ok) {
      const when =
        next.status === 'RETRY' ? `; next try after ${next.nextAttemptAt}` : '';
      this.logger.error(
        `telegram delivery for match ${matchId}: ${outcome.error} -> ${next.status}${when}`,
      );
    }
    return outcome.ok ? 'sent' : 'held';
  }

  /**
   * Decides, for one alert, whether a send may start now, and if so marks it
   * SENDING before returning. Runs in a transaction holding a per-alert advisory
   * lock: two retry passes, or a pass and a rescore, take turns here, and the
   * second one finds the first one's SENDING record instead of sending again.
   *
   * The alert's row is the newest one for this match created after notifiedAt
   * (a re-notify on a higher score is a new alert with a new row).
   */
  private claim(
    matchId: string,
    userId: string,
    notifiedAt: Date | null,
    content: Record<string, unknown>,
  ): Promise<Claim> {
    const inAppOnlyChannel = !this.telegram.isConfigured();
    const held = inAppOnlyChannel ? null : this.telegram.heldReason();

    return this.prisma.$transaction(async (tx) => {
      await this.lockAlert(tx, matchId);
      // S4 (plan r4, 4.1): F-a and F-c decide from this one statement, the decision point. One
      // statement has one snapshot, so the verdict and the active version come from the same
      // moment. A plain read: no row lock and no new lock, so the lock order is unchanged. An
      // activation or a verdict change that commits after it is not seen (K16d, K16b).
      // S4 r3 (ownership first): it is read first, and the match must belong to this alert's
      // user. If it does not, or the match is gone, the claim is held before any delivery record
      // is read or written (K57a, K57d). The only caller passes the match's own user; this makes
      // it explicit. F-a and F-c act on it further down, after the delivery record's own checks.
      const [decision] = await tx.$queryRaw<
        { verdict: string | null; active: boolean }[]
      >`
        SELECT m.verdict,
               COALESCE(m."resumeVersionId" = (${activeVersionSql(userId)}), false) AS active
        FROM job_matches m
        WHERE m.id = ${matchId} AND m."userId" = ${userId}`;
      if (correctionTestHooks.afterAlertDecision)
        await correctionTestHooks.afterAlertDecision(matchId);
      if (!decision)
        return { kind: 'held', reason: 'its match no longer exists' };

      const row = await tx.notification.findFirst({
        where: {
          userId,
          payload: { path: ['matchId'], equals: matchId },
          ...(notifiedAt ? { createdAt: { gt: notifiedAt } } : {}),
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, payload: true },
      });
      const now = new Date();
      const read = row ? parseDelivery(row.payload) : null;
      if (row && read && !read.ok) {
        // Fail closed: the row may describe an alert that arrived.
        this.logger.warn(
          `alert for match ${matchId}: the delivery record on notification ${row.id} is malformed ` +
            `(${read.problem}); held, never sent automatically and never overwritten`,
        );
        return { kind: 'held', reason: 'its delivery record is malformed' };
      }
      const state = read?.ok ? read.state : null;

      // A new row is created; an existing one is written only if its record is
      // still the version read here. The lock keeps other claims out, but
      // record() and the retry pass's move-back do not take it.
      const save = async (next: DeliveryState): Promise<string | null> => {
        if (!row)
          return (
            await tx.notification.create({
              data: {
                userId,
                type: NotificationType.NEW_MATCHES,
                payload: withDelivery(content, next) as Prisma.InputJsonValue,
              },
              select: { id: true },
            })
          ).id;
        const written = await this.writeIfVersion(
          tx,
          row.id,
          state?.version ?? 0,
          withDelivery({ ...(row.payload as object), ...content }, next),
        );
        return written ? row.id : null;
      };
      const changed = {
        kind: 'held',
        reason:
          'its delivery record changed while it was read; it is looked at again later',
      } as const;

      if (state) {
        if (state.status === 'SENT') return { kind: 'already-sent' };
        if (state.status === 'FAILED')
          return {
            kind: 'held',
            reason: `undeliverable (${state.lastError ?? 'refused'})`,
          };
        if (state.status === 'UNKNOWN')
          return {
            kind: 'held',
            reason: 'an earlier send may have arrived; not re-sent',
          };
        if (state.status === 'SENDING') {
          if (!isStale(state, now))
            return { kind: 'held', reason: 'a send is in flight' };
          if (!(await save(abandoned(state, now))))
            return {
              kind: 'held',
              reason:
                'the interrupted send recorded its outcome meanwhile; that outcome is kept',
            };
          this.logger.warn(
            `alert for match ${matchId}: an interrupted send was found; marked UNKNOWN, not re-sent`,
          );
          return {
            kind: 'held',
            reason: 'an interrupted send may have arrived; not re-sent',
          };
        }
        if (!isDue(state, now))
          return {
            kind: 'held',
            reason: `retry not due before ${state.nextAttemptAt}`,
          };
      }

      // F-a and F-c, from the decision read at the top (S4 r3: read there, acted on here).
      // F-a (D-S4-4): nothing is written. A waiting row stays as it is, as maybeNotifyMatch()'s
      // own verdict gate leaves it.
      if (decision.verdict !== 'APPLY')
        return {
          kind: 'held',
          reason: `its verdict is now ${decision.verdict ?? 'unset'}, not APPLY`,
        };
      // F-c (D-S4-3): a waiting row ends FAILED; a first send creates no row at all.
      if (!decision.active) {
        if (!row || !state)
          return {
            kind: 'held',
            reason:
              'its resume version is no longer the active one; nothing recorded',
          };
        if (!(await save(failedUnsent(state, now, 'version no longer active'))))
          return changed;
        return {
          kind: 'held',
          reason:
            'its resume version is no longer the active one; ended FAILED (version no longer active)',
        };
      }

      if (inAppOnlyChannel) {
        if (!(await save(inAppOnly(state, now)))) return changed;
        return { kind: 'in-app' };
      }
      if (held) {
        if (!row) await save(queued(now));
        return { kind: 'held', reason: held };
      }

      const sending = startSending(state, now);
      const rowId = await save(sending);
      if (!rowId) return changed;
      return { kind: 'send', rowId, state: sending };
    });
  }

  /**
   * Writes a send's outcome, but only over the SENDING record that send claimed:
   * the version must still match. The one exception is SENT over UNKNOWN, which
   * is only ever more accurate (the laptop slept mid-send and a pass gave up on
   * the attempt). Never throws. If the outcome cannot be written, the record
   * stays SENDING, is later resolved to UNKNOWN, and is not re-sent.
   */
  private async record(
    rowId: string,
    claimedVersion: number,
    next: DeliveryState,
  ): Promise<void> {
    for (let attempt = 1; attempt <= RECORD_TRIES; attempt++) {
      try {
        const row = await this.prisma.notification.findUnique({
          where: { id: rowId },
          select: { payload: true },
        });
        const read = row ? parseDelivery(row.payload) : null;
        const current = read?.ok ? read.state : null;
        const ours =
          current &&
          (current.version === claimedVersion ||
            (next.status === 'SENT' && current.status === 'UNKNOWN'));
        if (!row || !current || !ours) {
          this.logger.warn(
            `delivery record ${rowId} changed under a send` +
              (read && !read.ok ? ` and is malformed (${read.problem})` : '') +
              `; its outcome ${next.status} is not written`,
          );
          return;
        }
        const { count } = await this.prisma.notification.updateMany({
          where: {
            id: rowId,
            payload: { path: ['delivery', 'version'], equals: current.version },
          },
          data: {
            payload: withDelivery(row.payload, {
              ...next,
              version: current.version + 1,
            }) as Prisma.InputJsonValue,
          },
        });
        if (count === 1) return;
        // The record moved between the read and the write: read it again.
      } catch (err) {
        if (attempt === RECORD_TRIES) {
          this.logger.error(
            `delivery record ${rowId}: outcome ${next.status} not written (${err instanceof Error ? err.message : err}); ` +
              'it stays SENDING and will be marked UNKNOWN, so it is not re-sent',
          );
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
      }
    }
  }

  /**
   * Adds "✓ Applied" to a job notification — the only inbound signal CareerOS
   * has.
   *
   * Audited 2026-09-09: 104 of 107 APPLY matches were notified and `applications`
   * had never held a row, because the message was a one-way broadcast ending in
   * a raw employer URL. `applied_total = 0` measured the absence of a mechanism,
   * not the user's behaviour.
   *
   * Returns the buttons unchanged when there is no job to attribute or no
   * callback secret configured — a message without the button is the previous
   * behaviour, which is a fine fallback. Never throws: a formatting problem
   * here must not cost the user the notification itself.
   */
  private appendAppliedButton(
    buttons: InlineButton[][] | undefined,
    notificationId: string,
    payload: Record<string, unknown>,
  ): InlineButton[][] | undefined {
    const jobId = typeof payload.jobId === 'string' ? payload.jobId : null;
    const secret = this.callbackSecret();
    if (!jobId || !secret) return buttons;
    try {
      return [
        ...(buttons ?? []),
        [{ text: '✓ Applied', callback_data: encodeAppliedToken(notificationId, secret) }],
      ];
    } catch (err) {
      this.logger.warn(`applied button skipped: ${err instanceof Error ? err.message : err}`);
      return buttons;
    }
  }

  /**
   * Derived from the bot token rather than configured separately: the signature
   * only has to be unforgeable by outsiders, and requiring a new env var would
   * mean the button silently never appears on an otherwise working install.
   */
  private callbackSecret(): string | null {
    const token = this.config.get<string>('TELEGRAM_BOT_TOKEN');
    return token ? `careeros-callback:${token}` : null;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

/** The match a correction row corrects, or null if the row does not say. */
function correctsMatchIdOf(payload: unknown): string | null {
  const id =
    payload && typeof payload === 'object'
      ? (payload as { correctsMatchId?: unknown }).correctsMatchId
      : undefined;
  return typeof id === 'string' && id !== '' ? id : null;
}

/** Is this a summary row (S3), rather than a correction? */
function isSummaryPayload(payload: unknown): boolean {
  return (
    !!payload &&
    typeof payload === 'object' &&
    (payload as { kind?: unknown }).kind === CORRECTION_SUMMARY_KIND
  );
}

/**
 * Option 2's correction and summary rows (5.2, 5.5), as three CTEs for the correction pass's
 * queries. `c`: each row, its kind, its delivery record `d`, and its creation time as ISO
 * text. `w`: adds `well_formed`, and `due_iso`, when it is due. `v`: adds `due` (QUEUED, or
 * RETRY, and due at `nowIso`). With `userId`, only that user's rows.
 *
 * The well-formedness test repeats retryUndelivered()'s, which is not to be modified
 * (revision 7.1, 5.2), and agrees with parseDelivery(), which has the final word: an optional
 * field (nextAttemptAt, lastError, channel) is either absent or of its type, so an explicit
 * JSON null is malformed in both. No writer stores a null: every state leaves an unset field
 * out. A row with no delivery record at all is malformed too: every correction and summary is
 * created with one. (An alert without one is a legacy row, which is why retryUndelivered()
 * leaves those out.) A correction must also name its match; a summary must carry a list of 1
 * to SUMMARY_MAX_ITEMS items (parseSummary() checks each item).
 *
 * createdAt is a timestamp without a zone that holds UTC (Prisma writes it), so to_char()
 * prints it as stored, whatever the session's time zone. Converting it with AT TIME ZONE
 * would make the text depend on the session's zone.
 */
function optionTwoRowsSql(nowIso: string, userId?: string): Prisma.Sql {
  const onlyUser =
    userId === undefined
      ? Prisma.empty
      : Prisma.sql`AND n."userId" = ${userId}`;
  return Prisma.sql`
      c AS MATERIALIZED (
        SELECT n.id, n."userId", n.payload->>'kind' AS kind, n.payload->'delivery' AS d,
               jsonb_typeof(n.payload->'correctsMatchId') AS m_type,
               n.payload->>'correctsMatchId' AS m_text,
               n.payload->'items' AS items,
               to_char(n."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_iso
        FROM notifications n
        WHERE n.payload->>'kind' IN (${CORRECTION_KIND}, ${CORRECTION_SUMMARY_KIND})
          ${onlyUser}
      ),
      w AS MATERIALIZED (
        SELECT c.*,
               COALESCE(
                 jsonb_typeof(c.d) = 'object'
                 AND jsonb_typeof(c.d->'status') = 'string'
                 AND c.d->>'status' IN ('QUEUED', 'SENDING', 'SENT', 'RETRY', 'FAILED', 'UNKNOWN')
                 AND jsonb_typeof(c.d->'version') = 'number'
                 AND c.d->>'version' ~ '^[1-9][0-9]{0,14}$'
                 AND jsonb_typeof(c.d->'attempts') = 'number'
                 AND c.d->>'attempts' ~ '^(0|[1-9][0-9]{0,14})$'
                 AND jsonb_typeof(c.d->'updatedAt') = 'string'
                 AND c.d->>'updatedAt' ~ ${ISO_TIME_SQL}
                 AND pg_input_is_valid(c.d->>'updatedAt', 'timestamptz')
                 AND (c.d->'nextAttemptAt' IS NULL
                      OR (jsonb_typeof(c.d->'nextAttemptAt') = 'string'
                          AND c.d->>'nextAttemptAt' ~ ${ISO_TIME_SQL}
                          AND pg_input_is_valid(c.d->>'nextAttemptAt', 'timestamptz')))
                 AND (c.d->'lastError' IS NULL OR jsonb_typeof(c.d->'lastError') = 'string')
                 AND (c.d->'channel' IS NULL
                      OR (jsonb_typeof(c.d->'channel') = 'string'
                          AND c.d->>'channel' IN ('telegram', 'in-app')))
                 AND (CASE WHEN c.kind = ${CORRECTION_KIND}
                           THEN c.m_type = 'string' AND c.m_text <> ''
                           WHEN jsonb_typeof(c.items) = 'array'
                           THEN jsonb_array_length(c.items) BETWEEN 1 AND ${SUMMARY_MAX_ITEMS}
                           ELSE false
                      END),
                 false) AS well_formed,
               COALESCE(c.d->>'nextAttemptAt', c.created_iso) AS due_iso
        FROM c
      ),
      v AS (
        SELECT w.*,
               (well_formed AND d->>'status' IN ('QUEUED', 'RETRY')
                AND due_iso COLLATE "C" <= ${nowIso}) AS due
        FROM w
      )`;
}

/*
 * S4 (plan r4, 4.4): one rule for what counts as a due correction, and one key (m_text, the
 * correction's correctsMatchId), read by the three queries that must agree: the users forming
 * considers, the corrections it picks, and B4's count. Each reads the `v` CTE above.
 */
const DUE_CORRECTION = Prisma.sql`kind = ${CORRECTION_KIND} AND due`;

/** The users with more than SUMMARY_ABOVE distinct due matches, grouped from `v`. */
const DUE_GROUP_BY_USER = Prisma.sql`FROM v WHERE ${DUE_CORRECTION}
      GROUP BY "userId"
      HAVING count(DISTINCT m_text) > ${SUMMARY_ABOVE}`;

/** B4's CTE: the users the individual path leaves to forming. */
const overUsersCte = Prisma.sql`over AS (SELECT "userId" ${DUE_GROUP_BY_USER})`;

/**
 * The pick's ordering keys after the match: the earliest due first, then the smallest id. This
 * one list builds both the inner ORDER BY (after m_text, for DISTINCT ON) and the outer one, so
 * the tie-break cannot be dropped from one and kept in the other. Ids are unique, so the order
 * is total (K54).
 */
export const PICK_ORDER_KEYS: readonly string[] = [
  'due_iso COLLATE "C"',
  'id COLLATE "C"',
];
const pickOrder = Prisma.raw(PICK_ORDER_KEYS.join(', '));

/** The users forming considers this pass: the oldest due first, at most SUMMARY_USERS_PER_PASS. */
export function formingUsersSql(nowIso: string): Prisma.Sql {
  return Prisma.sql`
      WITH ${optionTwoRowsSql(nowIso)}
      SELECT "userId" ${DUE_GROUP_BY_USER}
      ORDER BY min(due_iso COLLATE "C"), "userId"
      LIMIT ${SUMMARY_USERS_PER_PASS}`;
}

/**
 * One user's pick for forming: at most one due correction per match (the oldest due; on a
 * tie, the smallest id), then at most SUMMARY_MAX_ITEMS of those, in the same order. DISTINCT ON
 * needs its expression first in ORDER BY, so the choice is an inner query and the order and
 * limit an outer one.
 */
export function formingPickSql(nowIso: string, userId: string): Prisma.Sql {
  return Prisma.sql`
      WITH ${optionTwoRowsSql(nowIso, userId)}
      SELECT id, version FROM (
        SELECT DISTINCT ON (m_text) id, (d->>'version')::bigint AS version, due_iso
        FROM v WHERE ${DUE_CORRECTION}
        ORDER BY m_text, ${pickOrder}
      ) one_per_match
      ORDER BY ${pickOrder}
      LIMIT ${SUMMARY_MAX_ITEMS}`;
}

/** For tests (K55): the users B4 leaves to forming, through the CTE B4 itself uses. */
export function overUsersSql(nowIso: string): Prisma.Sql {
  return Prisma.sql`WITH ${optionTwoRowsSql(nowIso)}, ${overUsersCte}
      SELECT "userId" FROM over`;
}

/** For tests (K55): one user's distinct due matches, by the same rule. */
export function dueMatchesSql(nowIso: string, userId: string): Prisma.Sql {
  return Prisma.sql`WITH ${optionTwoRowsSql(nowIso, userId)}
      SELECT DISTINCT m_text AS "matchId" FROM v WHERE ${DUE_CORRECTION}`;
}

/** A correction that ends before any send (5.2): FAILED with its reason, attempts unchanged. */
function failedUnsent(
  state: DeliveryState,
  now: Date,
  reason: string,
): DeliveryState {
  return {
    status: 'FAILED',
    attempts: state.attempts,
    version: state.version + 1,
    updatedAt: now.toISOString(),
    lastError: reason,
    ...(state.channel ? { channel: state.channel } : {}),
  };
}

/** A failed send, as the channel reported it (the same mapping deliver() makes inline). */
function sendFailureOf(err: unknown): SendOutcome {
  return err instanceof TelegramSendError
    ? {
        ok: false,
        failure: err.failure,
        error: err.message,
        retryAfterSec: err.retryAfterSec,
      }
    : {
        ok: false,
        failure: 'ambiguous',
        error: err instanceof Error ? err.message : String(err),
      };
}

/** The labels the alert card uses for these verdicts (decision.ts). */
const CORRECTION_LABELS: Record<string, string> = {
  CONSIDER: '🤔 CONSIDER',
  SKIP: '❌ SKIP',
  NEEDS_REVIEW: '🔎 NEEDS REVIEW',
};
/** Telegram's limit is 4096 characters; the cap leaves room, measured on the escaped text. */
export const CORRECTION_TEXT_MAX = 4000;
const CORRECTION_NAME_MAX = 300;

/**
 * The text of a correction (revision 7.1, 5.2; both texts approved 27 Nov). Built at claim
 * time from the match as it is then. Every dynamic value is HTML-escaped. The reasons are the
 * lines of the current verdictReason, added whole while the escaped message fits; a line that
 * does not fit is cut at a sentence boundary before it is escaped, then measured again, so an
 * escape sequence or a tag is never cut. The text is never longer than CORRECTION_TEXT_MAX.
 */
export function correctionText(c: {
  wording: CorrectionWording;
  verdict: string;
  reason: string | null;
  title: string;
  company: string;
  /** `${DASHBOARD_URL}/jobs/<jobId>`, or null when DASHBOARD_URL is not set. */
  detailsUrl: string | null;
}): string {
  const max = CORRECTION_TEXT_MAX;
  const label = CORRECTION_LABELS[c.verdict] ?? escapeHtml(c.verdict);
  const head = [
    c.wording === 'plain'
      ? '⚠️ <b>Update: no longer an APPLY</b>'
      : '⚠️ <b>Update on an earlier alert</b>',
    '',
    `<b>${escapeHtml(truncate(c.title, CORRECTION_NAME_MAX))}</b>`,
    escapeHtml(truncate(c.company, CORRECTION_NAME_MAX)),
    '',
    ...(c.wording === 'plain'
      ? [
          `We sent you this job as ✅ APPLY. It has been checked again and is now <b>${label}</b>.`,
        ]
      : [
          'If you saw our earlier alert telling you to apply for this job: it no longer holds.',
          `It has been checked again and is now <b>${label}</b>.`,
        ]),
  ];
  // The head always fits: the title and company are cut before escaping, so even fully
  // escaped they leave room (a unit test checks the worst case). The Details line is left
  // out when it does not fit beside the head; the reasons get what room is left after both.
  const details = c.detailsUrl
    ? ['', `Details: ${escapeHtml(c.detailsUrl)}`]
    : [];
  const tail = [...head, ...details].join('\n').length <= max ? details : [];
  const build = (bullets: string[]) =>
    [
      ...head,
      ...(bullets.length > 0 ? ['', '<b>Why:</b>', ...bullets] : []),
      ...tail,
    ].join('\n');

  const bullets: string[] = [];
  const lines = (c.reason ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const whole = `• ${escapeHtml(line)}`;
    if (build([...bullets, whole]).length <= max) {
      bullets.push(whole);
      continue;
    }
    let room = max - build([...bullets, '• ']).length;
    while (room > 0) {
      const cut = `• ${escapeHtml(truncateAtSentence(line, room).text)}`;
      const over = build([...bullets, cut]).length - max;
      if (over <= 0) {
        bullets.push(cut);
        break;
      }
      room -= over;
    }
    break;
  }
  return build(bullets);
}

/** One line of a summary (5.5), from its match as it is at claim time. */
export interface SummaryLine {
  wording: CorrectionWording;
  verdict: string;
  reason: string | null;
  title: string;
  company: string;
  /** `${DASHBOARD_URL}/jobs/<jobId>`, or null when DASHBOARD_URL is not set. */
  detailsUrl: string | null;
}
const SUMMARY_REASON_MAX = 200;

/**
 * The text of a summary (design revision 7.2, 5.5; approved 1 Dec). Two distinct sections,
 * by each line's own wording: the jobs whose alert was confirmed SENT, then those whose
 * delivery cannot be confirmed ("if you saw"). A section with no lines is left out. Each
 * line's reason is the lead line of its verdictReason (leadReason), cut at a sentence boundary
 * to SUMMARY_REASON_MAX characters before escaping. Every dynamic value is HTML-escaped.
 *
 * The text is never longer than CORRECTION_TEXT_MAX, measured on the escaped text: the first
 * tier that fits is used. Everything; then without the Details lines; then also without the
 * reasons; then with every title and company cut to the same length, the largest that fits.
 * With at most SUMMARY_MAX_ITEMS lines the fixed parts take under 1,200 characters, so the
 * last tier always fits.
 */
export function summaryText(lines: SummaryLine[]): string {
  const n = lines.length;
  const build = (details: boolean, reasons: boolean, nameMax: number) => {
    const block = (l: SummaryLine) => {
      const label = CORRECTION_LABELS[l.verdict] ?? escapeHtml(l.verdict);
      const out = [
        `• <b>${escapeHtml(truncate(l.title, nameMax))}</b>, ${escapeHtml(truncate(l.company, nameMax))}: now <b>${label}</b>`,
      ];
      const reason = reasons ? firstReason(l.reason) : null;
      if (reason) out.push(`  ${escapeHtml(reason)}`);
      if (details && l.detailsUrl)
        out.push(`  Details: ${escapeHtml(l.detailsUrl)}`);
      return out.join('\n');
    };
    const section = (lead: string, ls: SummaryLine[]) =>
      ls.length === 0 ? [] : ['', lead, ...ls.flatMap((l) => ['', block(l)])];
    return [
      `⚠️ <b>Update: ${n} ${n === 1 ? 'job is' : 'jobs are'} no longer an APPLY</b>`,
      ...section(
        'We sent you these jobs as ✅ APPLY. Each has been checked again:',
        lines.filter((l) => l.wording === 'plain'),
      ),
      ...section(
        'If you saw our earlier alert for any of these jobs, it no longer holds:',
        lines.filter((l) => l.wording === 'if-you-saw'),
      ),
    ].join('\n');
  };
  for (const [details, reasons] of [
    [true, true],
    [false, true],
    [false, false],
  ]) {
    const text = build(details, reasons, CORRECTION_NAME_MAX);
    if (text.length <= CORRECTION_TEXT_MAX) return text;
  }
  for (let nameMax = CORRECTION_NAME_MAX - 1; nameMax > 1; nameMax--) {
    const text = build(false, false, nameMax);
    if (text.length <= CORRECTION_TEXT_MAX) return text;
  }
  return build(false, false, 1);
}

/**
 * The line that says why a verdict is held: the first warning line (a blocker, or the score line
 * B16 puts first), else the first line. decide() lists the positives before its blockers, so the
 * first line alone can be a positive such as "strong resume match". null when there is none.
 */
function leadReason(reason: string | null): string | null {
  const lines = (reason ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.find((l) => l.startsWith('⚠')) ?? lines[0] ?? null;
}

/** The lead line of a reason, cut at a sentence boundary (5.5); null when there is none. */
function firstReason(reason: string | null): string | null {
  const line = leadReason(reason);
  return line ? truncateAtSentence(line, SUMMARY_REASON_MAX).text : null;
}

/**
 * Cut long reasoning at the last complete sentence inside `max`. Falls back to
 * a word boundary only when the text has no sentence break at all — never
 * mid-word, and never mid-sentence.
 */
export function truncateAtSentence(
  s: string,
  max: number,
): { text: string; truncated: boolean } {
  const trimmed = s.trim();
  if (trimmed.length <= max) return { text: trimmed, truncated: false };

  const slice = trimmed.slice(0, max);
  // Refuse any boundary so early it would throw away most of the explanation —
  // a four-character "Ok.…" is not a summary.
  const floor = max * 0.4;

  const sentence = Math.max(
    slice.lastIndexOf('. '),
    slice.lastIndexOf('.\n'),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? '),
  );
  if (sentence > floor) return { text: slice.slice(0, sentence + 1), truncated: true };

  const word = slice.lastIndexOf(' ');
  if (word > floor) return { text: `${slice.slice(0, word).trimEnd()}…`, truncated: true };

  // A single unbroken run of text: cut it and say so.
  return { text: `${slice.slice(0, max - 1).trimEnd()}…`, truncated: true };
}

/** Public board roots per ATS — official landing pages for a company's jobs. */
function boardRootUrl(provider: string, identifier: string | null): string | null {
  if (!identifier) return null;
  switch (provider) {
    case 'GREENHOUSE':
      return `https://boards.greenhouse.io/${identifier}`;
    case 'LEVER':
      return `https://jobs.lever.co/${identifier}`;
    case 'ASHBY':
      return `https://jobs.ashbyhq.com/${identifier}`;
    case 'WORKABLE':
      return `https://apply.workable.com/${identifier}`;
    case 'SMARTRECRUITERS':
      return `https://jobs.smartrecruiters.com/${identifier}`;
    case 'RECRUITEE':
      return `https://${identifier}.recruitee.com`;
    case 'BREEZY':
      return `https://${identifier}.breezy.hr`;
    default:
      return null;
  }
}
