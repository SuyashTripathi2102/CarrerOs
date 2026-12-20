import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { AiCallKind } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { countrySql } from './location-filter';
import { EMBEDDING_PROVIDER, LLM_PROVIDER } from '../ai/llm.provider';
import type { EmbeddingProvider, LlmProvider } from '../ai/llm.provider';
import { NotificationsService } from '../notifications/notifications.service';
import {
  OpportunityService,
  type OpportunityResult,
} from '../opportunity/opportunity.service';
import type { ParsedResume } from '../resumes/resume-intelligence.service';
import { CLASSIFIER_VERSION, JobClassifierService } from './job-classifier.service';
import { bindingDecisionExists } from './binding-decision.sql';
import {
  countDiscard,
  logDiscard,
  writeGateDecision,
  writeScores,
  type DiscardCounts,
  type WritePath,
} from './match-writes';
import {
  DEFAULT_ROLE_PROFILE,
  eligibility,
  offPathDiscipline,
  specializationBreakdown,
} from './role-classification';
import type { JobClassification } from './role-classification';
import { evidenceOf, isClassificationStale } from './classification-evidence';
import { SCORE_JD_CHARS, readRequirements } from './requirement-check';
import { atsKeywordAudit } from './ats-keywords';
import { opportunityScore, type HiringTrend } from './opportunity-score';
import { SourceTrustService } from '../source-trust/source-trust.service';
import { AiUsageService } from '../ai/ai-usage.service';
import { AiSpendBlockedError } from '../ai/spend-policy';
import { jobFreshness, type JobFreshness } from '../../common/job-freshness';

const SIMILARITY_TOP_K = 40; // pgvector prefilter size
const LLM_SCORE_TOP_N = 15; // how many get deep LLM scoring
const SCORE_BATCH = 5; // jobs per LLM call (free-tier RPM friendly)
const MIN_SIMILARITY = 0.45; // incremental path: below this, don't spend LLM calls
// Reconciliation only evaluates jobs a human could still act on. Beyond this,
// listings are overwhelmingly zombies (audit: 51% of the India pool is 90d+).
const RECONCILE_MAX_AGE_DAYS = 45;

interface JobScore {
  jobId: string;
  overallScore: number;
  technicalScore: number;
  experienceScore: number;
  missingSkills: string[];
  /** C3a: what the posting requires. Read by readRequirements(), never trusted as typed. */
  requirements?: unknown;
  reasoning: string;
}

export type Verdict = 'APPLY' | 'CONSIDER' | 'SKIP';

export function verdictOf(opportunityScore: number): Verdict {
  return opportunityScore >= 75 ? 'APPLY' : opportunityScore >= 60 ? 'CONSIDER' : 'SKIP';
}

/**
 * What a surface is allowed to claim about a job.
 *
 *   APPLY / CONSIDER  the decision engine evaluated it and said so
 *   POTENTIAL         similar to the resume, NOT yet evaluated — a candidate,
 *                     not a recommendation
 *   REFUSED           evaluated and rejected (gate refusal or SKIP)
 *
 * The distinction POTENTIAL vs REFUSED is the UNKNOWN != LOW invariant applied
 * to the surface: "we have not looked at this" and "we looked and it is wrong
 * for you" are different claims, and only the second may suppress a job as a
 * judgement. With evaluation coverage at 1.14% (235 of 20,671 active jobs),
 * collapsing POTENTIAL into REFUSED would empty the product; collapsing it into
 * APPLY is what caused the 2026-08-14 integrity failure.
 */
export type RecommendationState = 'APPLY' | 'CONSIDER' | 'POTENTIAL' | 'REFUSED';

/** Gate refusals: the eligibility layer rejected the job before any scoring.
 *  Their stored opportunityScore is a placeholder (overallScore = 0 means
 *  "never LLM-scored", not "0% match"), so it is never shown as a score. */
const GATE_REFUSAL_CODES = new Set([
  'TARGET_ROLE_TOO_SENIOR',
  'NOT_DEVELOPMENT',
  'DEVELOPMENT_WRONG_SPECIALIZATION',
  'TARGET_ROLE_BELOW_LEVEL',
  'LOW_CODING_RESPONSIBILITY',
  'CORE_STACK_MISMATCH',
]);

export function recommendationState(
  verdict: string | null,
  verdictCode: string | null,
  decidedAt: Date | null,
): RecommendationState {
  // Undecided is undecided, whatever else is on the row. A verdict written
  // without decidedAt is not a decision the surface may act on.
  if (!decidedAt) return 'POTENTIAL';
  if (verdictCode && GATE_REFUSAL_CODES.has(verdictCode)) return 'REFUSED';
  if (verdict === 'APPLY') return 'APPLY';
  if (verdict === 'CONSIDER') return 'CONSIDER';
  if (verdict === 'SKIP') return 'REFUSED';
  return 'POTENTIAL';
}

const STATE_RANK: Record<RecommendationState, number> = {
  APPLY: 0,
  CONSIDER: 1,
  POTENTIAL: 2,
  REFUSED: 3,
};

/**
 * Evaluated recommendations outrank unevaluated candidates, always — an
 * approved job must not be pushed below a merely-similar one. Within the
 * evaluated buckets the canonical Opportunity Score orders; within POTENTIAL,
 * where no such score exists, the similarity signal does.
 *
 * Freshness (job-freshness.ts) orders WITHIN a state, never across one: an
 * UNVERIFIED job sinks below RECENTLY_SEEN jobs of the same state, but an
 * evaluated APPLY is never pushed below a candidate. Items without freshness
 * rank as recently seen, so callers that do not pass it are unaffected.
 */
const FRESHNESS_RANK: Record<JobFreshness, number> = {
  RECENTLY_SEEN: 0,
  UNVERIFIED: 1,
  CLOSED: 2,
  EXPIRED: 2,
};

export function byRecommendation(
  a: {
    state: RecommendationState;
    opportunity: number | null;
    matchSignal: number;
    freshness?: JobFreshness;
  },
  b: {
    state: RecommendationState;
    opportunity: number | null;
    matchSignal: number;
    freshness?: JobFreshness;
  },
): number {
  const byState = STATE_RANK[a.state] - STATE_RANK[b.state];
  if (byState !== 0) return byState;
  const byFreshness =
    FRESHNESS_RANK[a.freshness ?? 'RECENTLY_SEEN'] -
    FRESHNESS_RANK[b.freshness ?? 'RECENTLY_SEEN'];
  if (byFreshness !== 0) return byFreshness;
  if (a.state === 'POTENTIAL') return b.matchSignal - a.matchSignal;
  return (b.opportunity ?? 0) - (a.opportunity ?? 0);
}

export interface ScoreChange {
  jobId: string;
  title: string;
  company: string;
  oldScore: number;
  newScore: number;
  oldVerdict: Verdict | null;
  newVerdict: Verdict;
}

/** What changed when a resume version was activated — the answer to "did it help?" */
export interface ReconcileReport {
  inspected: number;
  created: number;
  /** Jobs with no score under any earlier resume version. */
  newlyEvaluated: number;
  unchanged: number;
  increased: number;
  decreased: number;
  averageScoreChange: number;
  apply: number;
  consider: number;
  skip: number;
  upgradedToApply: number;
  downgraded: number;
  notified: number;
  duplicateNotificationsPrevented: number;
  failures: number;
  /** Writes the write-time guard refused, by `stage:reason` (e.g. `decision:ALREADY_DECIDED`). */
  discarded: DiscardCounts;
  topChanges: ScoreChange[];
}

/** The resume a run scores with: the profile, and the revision read in the same statement. */
interface ResumeContext {
  resumeVersionId: string;
  profileRevision: number;
  parsed: ParsedResume;
}

function emptyReconcileReport(): ReconcileReport {
  return {
    inspected: 0,
    created: 0,
    newlyEvaluated: 0,
    unchanged: 0,
    increased: 0,
    decreased: 0,
    averageScoreChange: 0,
    apply: 0,
    consider: 0,
    skip: 0,
    upgradedToApply: 0,
    downgraded: 0,
    notified: 0,
    duplicateNotificationsPrevented: 0,
    failures: 0,
    discarded: {},
    topChanges: [],
  };
}

/**
 * reconcileForUser's budget check refused the whole run before it started: nothing was read,
 * scored or written. Still an AiSpendBlockedError (an HTTP 503 with the reason) wherever it was one.
 * Resume activation records it as waiting for AI budget, not as a failure.
 */
export class ReconcileNotStartedError extends AiSpendBlockedError {}

@Injectable()
export class MatchingService {
  private readonly logger = new Logger(MatchingService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(LLM_PROVIDER) private readonly llm: LlmProvider,
    @Inject(EMBEDDING_PROVIDER) private readonly embedder: EmbeddingProvider,
    private readonly opportunity: OpportunityService,
    private readonly notifications: NotificationsService,
    private readonly classifier: JobClassifierService,
    private readonly sourceTrust: SourceTrustService,
    private readonly ai: AiUsageService,
  ) {}

  /**
   * Stage 0: ensure every ACTIVE job has an embedding (batched backfill).
   * Stage 1: pgvector cosine similarity — cheap prefilter over ALL jobs.
   * Stage 2: LLM deep-scores the top candidates against the parsed resume.
   */
  async generateForUser(userId: string): Promise<{ matched: number; scanned: number }> {
    const resume = await this.getPrimaryResumeContext(userId);
    const countries = await this.preferredCountries(userId);

    // Backfill is best-effort: chunks persist as they finish, so if quota
    // runs dry we score with what's embedded and complete coverage next run.
    try {
      const embedded = await this.backfillJobEmbeddings();
      if (embedded > 0) this.logger.log(`Backfilled ${embedded} job embeddings`);
    } catch (err) {
      this.logger.warn(
        `Embedding backfill stopped early (${err instanceof Error ? err.message.slice(0, 120) : err}) — matching with existing embeddings`,
      );
    }

    const candidates = await this.similarJobs(
      userId,
      resume,
      SIMILARITY_TOP_K,
      countries,
    );
    this.logger.log(`Prefilter: ${candidates.length} candidates by cosine similarity`);

    // Role eligibility before scoring — similarity ranks, it never admits.
    const { eligible, rejected, needsReview } = await this.gateByRole(
      userId,
      candidates,
      resume.resumeVersionId,
    );
    const discarded: DiscardCounts = {};
    await this.recordGateRejections(
      userId,
      resume,
      rejected,
      'generate',
      discarded,
    );
    await this.recordNeedsReview(
      userId,
      resume,
      needsReview,
      'generate',
      discarded,
    );
    const toScore = eligible.slice(0, LLM_SCORE_TOP_N);
    const { matchIds } = await this.scoreAndUpsert(
      userId,
      resume,
      toScore,
      'generate',
      discarded,
    );

    // Opportunity scoring + notification (memory prevents bulk-run spam). Only a decision this
    // run actually wrote may alert.
    for (const id of matchIds) {
      if (await this.decide(id, resume, 'generate', discarded))
        await this.notifications.maybeNotifyMatch(id);
    }

    return { matched: matchIds.length, scanned: candidates.length };
  }

  /**
   * Evaluate-mode decision write for a match this run scored. The result when written; null when
   * nothing was written — the job is no longer active, or the write-time guard refused it (another
   * path decided first, the profile changed, the scores are not this revision's). A refusal is
   * logged and counted, and nothing may be announced for it.
   */
  private async decide(
    matchId: string,
    resume: ResumeContext,
    path: WritePath,
    discarded: DiscardCounts,
  ): Promise<OpportunityResult | null> {
    const outcome = await this.opportunity.decideMatch(matchId, {
      mode: 'evaluate',
      profileRevision: resume.profileRevision,
    });
    if (outcome.written) return outcome.result;
    if (outcome.reason !== 'NOT_FOUND' && outcome.reason !== 'JOB_INACTIVE') {
      countDiscard(discarded, 'decision', outcome.reason);
      const row = await this.prisma.jobMatch.findUnique({
        where: { id: matchId },
        select: { userId: true, jobId: true },
      });
      logDiscard(this.logger, {
        path,
        stage: 'decision',
        reason: outcome.reason,
        userId: row?.userId ?? '?',
        resumeVersionId: resume.resumeVersionId,
        jobId: row?.jobId ?? '?',
        mine: resume.profileRevision,
        current: outcome.current,
        error: outcome.error,
      });
    }
    return null;
  }

  /**
   * Incremental path (Phase C): freshly ingested+embedded jobs get matched
   * against every user with a parsed primary resume, scored, and — if they
   * clear the bar — pushed as a notification within the crawl tier's latency.
   */
  async matchNewJobs(jobIds: string[]): Promise<{ notified: number; matched: number }> {
    // Deferring is safe: these jobs stay undecided, and the evaluation belt
    // judges undecided jobs once the budget allows.
    const exhausted = await this.budgetExhausted();
    if (exhausted) {
      this.logger.warn(
        `incremental matching deferred for ${jobIds.length} jobs: ${exhausted}`,
      );
      return { notified: 0, matched: 0 };
    }

    const users = await this.prisma.user.findMany({
      where: {
        resumes: { some: { isPrimary: true, versions: { some: { embedding: { isNot: null } } } } },
      },
      select: { id: true },
    });

    let matched = 0;
    let notified = 0;
    for (const user of users) {
      let resume: ResumeContext;
      try {
        resume = await this.getPrimaryResumeContext(user.id);
      } catch {
        continue; // resume not parsed yet
      }

      const countries = await this.preferredCountries(user.id);
      const { resumeVersionId, profileRevision } = resume;
      const candidates = await this.prisma.$queryRaw<
        {
          id: string;
          title: string;
          description: string;
          source: string | null;
          similarity: number;
        }[]
      >`
        SELECT j.id, j.title, j.description, j.source,
               1 - (je.vector <=> re.vector) AS similarity
        FROM job_embeddings je
        JOIN jobs j ON j.id = je."jobId" AND j.status = 'ACTIVE'
        CROSS JOIN (SELECT vector FROM resume_embeddings WHERE "resumeVersionId" = ${resume.resumeVersionId}) re
        WHERE j.id = ANY(${jobIds})
          AND 1 - (je.vector <=> re.vector) > ${MIN_SIMILARITY}
          AND ${countrySql(countries)}
          -- Never re-judge a job that already has a binding decision (B18).
          AND NOT ${bindingDecisionExists({
            userId: user.id,
            resumeVersionId,
            profileRevision,
          })}
        ORDER BY je.vector <=> re.vector
        LIMIT 10
      `;
      if (candidates.length === 0) continue;

      const { eligible } = await this.gateByRole(
        user.id,
        candidates,
        resumeVersionId,
      );
      if (eligible.length === 0) continue;
      const discarded: DiscardCounts = {};
      const { matchIds } = await this.scoreAndUpsert(
        user.id,
        resume,
        eligible,
        'incremental',
        discarded,
      );
      matched += matchIds.length;
      for (const id of matchIds) {
        if (!(await this.decide(id, resume, 'incremental', discarded)))
          continue;
        if (await this.notifications.maybeNotifyMatch(id)) notified++;
      }
    }
    if (matched > 0) {
      this.logger.log(`Incremental: ${jobIds.length} new jobs -> ${matched} matches, ${notified} notified`);
    }
    return { matched, notified };
  }

  /**
   * Recompute opportunity scores for a user's existing matches (no LLM —
   * freshness decays, preferences change, company intel improves) and run
   * the notification gate over the results.
   */
  /** Rescore every user — the post-deploy sweep after a decision-logic change. */
  async rescoreAllUsers(): Promise<{
    users: number;
    rescored: number;
    notified: number;
    pending: number;
  }> {
    const users = await this.prisma.user.findMany({ select: { id: true } });
    let rescored = 0;
    let notified = 0;
    let pending = 0;
    for (const u of users) {
      const r = await this.rescoreExisting(u.id);
      rescored += r.rescored;
      notified += r.notified;
      pending += r.pending;
    }
    return { users: users.length, rescored, notified, pending };
  }

  /**
   * Explicit re-decision of the active version's matches from their stored scores (no LLM). It may
   * replace a binding decision — that is what it is for — but only from scores computed on the
   * CURRENT profile revision (design R7, option (i), owner-approved 2026-11-25). A match whose
   * scores predate the last profile save is left open for a fresh LLM score and counted in
   * `pending`; re-deciding it from the old scores would make them binding against the corrected
   * profile, which is what this used to do.
   */
  async rescoreExisting(
    userId: string,
  ): Promise<{ rescored: number; notified: number; pending: number }> {
    // Only the active version's matches drive recommendations; older versions
    // are kept for outcome analytics and must never be re-scored or re-notified.
    const active = await this.prisma.resumeVersion.findFirst({
      where: {
        resume: { userId, isPrimary: true },
        activatedAt: { not: null },
      },
      orderBy: { versionNumber: 'desc' },
      select: { id: true, profileRevision: true },
    });
    if (!active) return { rescored: 0, notified: 0, pending: 0 };
    const matches = await this.prisma.jobMatch.findMany({
      where: { userId, resumeVersionId: active.id, job: { status: 'ACTIVE' } },
      select: { id: true, jobId: true },
    });
    let rescored = 0;
    let notified = 0;
    let pending = 0;
    for (const m of matches) {
      const outcome = await this.opportunity.decideMatch(m.id, {
        mode: 'redecide',
        profileRevision: active.profileRevision,
      });
      if (!outcome.written) {
        // Both leave the match open for a fresh score, so both count as pending:
        //   SCORES_STALE   its scores predate the current profile (expected after every save, so
        //                  counted but not logged per row: not an overlap event);
        //   STALE_PROFILE  the profile was saved while this rescore ran (an overlap: logged too).
        if (
          outcome.reason === 'SCORES_STALE' ||
          outcome.reason === 'STALE_PROFILE'
        )
          pending++;
        if (
          outcome.reason !== 'SCORES_STALE' &&
          outcome.reason !== 'NOT_FOUND' &&
          outcome.reason !== 'JOB_INACTIVE'
        )
          logDiscard(this.logger, {
            path: 'rescore',
            stage: 'decision',
            reason: outcome.reason,
            userId,
            resumeVersionId: active.id,
            jobId: m.jobId,
            mine: active.profileRevision,
            current: outcome.current,
            error: outcome.error,
          });
        continue;
      }
      rescored++;
      if (await this.notifications.maybeNotifyMatch(m.id)) notified++;
    }
    if (pending > 0)
      this.logger.log(
        `rescore ${userId} v=${active.id} rev=${active.profileRevision}: ${rescored} re-decided, ` +
          `${pending} left open for a fresh score (scores or profile changed since)`,
      );
    return { rescored, notified, pending };
  }

  /**
   * Null while background AI work may still spend today, otherwise why not. The rule itself
   * (credit period, post-credit budget, reserve for the user's own actions) lives in
   * ai/spend-policy.ts, where every provider call is checked too.
   */
  private budgetExhausted(): Promise<string | null> {
    return this.ai.blockReason(AiCallKind.GENERATE);
  }

  /** Reconcile every user with a parsed primary resume (system-driven catch-up:
   *  runs after a resume re-parse and on a schedule). */
  async reconcileAll(
    cap = 60,
  ): Promise<{ users: number; scored: number; apply: number; skipped?: string }> {
    // Ahead of the budget check, because re-sending an alert makes no AI call.
    await this.notifications
      .retryUndelivered()
      .catch((err: unknown) =>
        this.logger.warn(`alert retry skipped: ${String(err)}`),
      );
    // Corrections of alerted APPLYs (Option 2) make no AI call either.
    await this.notifications
      .sendDueCorrections()
      .catch((err: unknown) =>
        this.logger.warn(`alert corrections skipped: ${String(err)}`),
      );

    // Checked BEFORE any candidate work: the point is to spend nothing once the
    // ceiling is hit, not to notice afterwards.
    const exhausted = await this.budgetExhausted();
    if (exhausted) {
      this.logger.warn(`evaluation skipped: ${exhausted}`);
      return { users: 0, scored: 0, apply: 0, skipped: exhausted };
    }

    const users = await this.prisma.user.findMany({
      where: {
        resumes: { some: { isPrimary: true, versions: { some: { embedding: { isNot: null } } } } },
      },
      select: { id: true },
    });
    let scored = 0;
    let apply = 0;
    for (const u of users) {
      const r = await this.reconcileForUser(u.id, cap).catch((e) => {
        this.logger.error(`reconcile failed for ${u.id}: ${e instanceof Error ? e.message : e}`);
        return null;
      });
      if (r) {
        scored += r.created;
        apply += r.apply;
      }
    }
    return { users: users.length, scored, apply };
  }

  /**
   * Reconciliation (2026-07-09): the incremental pipeline only matches jobs at
   * INGEST time. Jobs already in the DB before a resume improves — or that were
   * ingested faster than they were matched — sit unscored forever. This finds
   * active, preferred-country jobs with an embedding but NO current match,
   * ranks them by similarity to the current resume, and scores a capped batch.
   *
   * Safe by construction: idempotent (scoreAndUpsert), bounded (cap), does NOT
   * spam — only fresh APPLY verdicts notify immediately; CONSIDER jobs land in
   * the DB unnotified so the 2 PM digest picks them up.
   */
  async reconcileForUser(userId: string, cap = 60): Promise<ReconcileReport> {
    // Resume activation reaches this directly, not through reconcileAll, and
    // re-scores up to 400 jobs: it must not start once the day's budget is spent.
    // A refusal later in the run is not this one: the scoring loop counts the rest as failures.
    const exhausted = await this.budgetExhausted();
    if (exhausted) throw new ReconcileNotStartedError(exhausted);

    // The profile and its revision, read together. A resume version is not a profile:
    // correcting the skills on version 2 raises its revision, which re-opens version 2's
    // matches, and refuses the writes of any run that read the profile before the save.
    const resume = await this.getPrimaryResumeContext(userId);
    const countries = await this.preferredCountries(userId);

    // Actionable-first: only jobs a human could still act on (<= RECONCILE_MAX_AGE
    // days). 51% of the India pool is 90d+ zombie listings — ranking purely by
    // similarity burned LLM budget on ghosts while leaving fresh jobs unscored
    // (2026-07-09 audit). Coverage that matters = eligible ACTIONABLE jobs.
    //
    // A job is a candidate when it has NO match for this resume version, or a
    // match decided BEFORE the profile last changed. Keying idempotence on the
    // version id alone (2026-07-09) meant a corrected profile re-scored
    // nothing: every actionable job already had a row, so reconciliation
    // finished in 286ms and reported success. Keying it on (jobId, userId), as
    // it was before that, was the same bug one level up.
    const candidates = await this.prisma.$queryRaw<
      {
        id: string;
        title: string;
        description: string;
        source: string | null;
      }[]
    >`
      SELECT j.id, j.title, j.description, j.source
      FROM job_embeddings je
      JOIN jobs j ON j.id = je."jobId" AND j.status = 'ACTIVE'
      CROSS JOIN (SELECT vector FROM resume_embeddings WHERE "resumeVersionId" = ${resume.resumeVersionId}) re
      WHERE ${countrySql(countries)}
        AND now()::date - COALESCE(j."postedAt", j."firstSeenAt")::date <= ${RECONCILE_MAX_AGE_DAYS}
        AND 1 - (je.vector <=> re.vector) >= ${MIN_SIMILARITY}
        -- The binding-decision rule lives in binding-decision.sql.ts, shared with matchNewJobs.
        AND NOT ${bindingDecisionExists({
          userId,
          resumeVersionId: resume.resumeVersionId,
          profileRevision: resume.profileRevision,
        })}
      -- FRESHNESS TIERS BEFORE SIMILARITY (2026-08-15). Ordering purely by
      -- similarity meant a 40-day-old listing at 0.85 was evaluated ahead of a
      -- job posted 30 minutes ago at 0.80. Once evaluation runs as a scheduled
      -- conveyor belt every job is judged eventually, so this changes LATENCY,
      -- not verdicts: it decides what gets looked at FIRST, and a fresh job is
      -- worth more because it is still open and has fewer applicants.
      ORDER BY
        CASE
          WHEN now()::date - COALESCE(j."postedAt", j."firstSeenAt")::date <= 7 THEN 0
          WHEN now()::date - COALESCE(j."postedAt", j."firstSeenAt")::date <= 14 THEN 1
          ELSE 2
        END,
        je.vector <=> re.vector
      LIMIT ${cap}
    `;

    if (candidates.length === 0) return emptyReconcileReport();

    // Hard role gate before any personalized LLM call.
    const gate = await this.gateByRole(
      userId,
      candidates,
      resume.resumeVersionId,
    );
    this.logger.log(
      `role gate: ${gate.eligible.length}/${candidates.length} eligible · ` +
        Object.entries(gate.rejectedByCode)
          .map(([k, v]) => `${k}=${v}`)
          .join(' '),
    );
    const report = emptyReconcileReport();
    report.inspected = candidates.length;

    // Record refusals BEFORE the early return: a run where nothing is eligible
    // is exactly the run that must clear those slots, or the next run inspects
    // the identical 60 jobs and the pipeline never advances.
    const recorded = await this.recordGateRejections(
      userId,
      resume,
      gate.rejected,
      'reconcile',
      report.discarded,
    );
    if (recorded > 0) this.logger.log(`recorded ${recorded} gate refusals as decided SKIPs`);

    // Undecided jobs are recorded too, or they stay invisible AND keep
    // consuming candidate slots on every tick — the same early return applies.
    const escalated = await this.recordNeedsReview(
      userId,
      resume,
      gate.needsReview,
      'reconcile',
      report.discarded,
    );
    if (escalated > 0) this.logger.log(`escalated ${escalated} jobs to Needs Review`);

    if (gate.eligible.length === 0) return report;

    // Baseline from the previous resume version, so we can report the delta
    // rather than just "60 scored".
    const previous = await this.previousScores(
      userId,
      resume.resumeVersionId,
      gate.eligible.map((c) => c.id),
    );

    const { matchIds, failedJobIds } = await this.scoreAndUpsert(
      userId,
      resume,
      gate.eligible,
      'reconcile',
      report.discarded,
    );

    report.created = matchIds.length;
    report.failures = failedJobIds.length;
    const deltas: number[] = [];

    for (const id of matchIds) {
      // Refused or not written: nothing to report and nothing to announce. A guard refusal is
      // counted in report.discarded; a failed transaction there is TX_FAILED.
      const result = await this.decide(
        id,
        resume,
        'reconcile',
        report.discarded,
      );
      if (!result) continue;
      const score = result.opportunityScore;
      const match = await this.prisma.jobMatch.findUnique({
        where: { id },
        select: { jobId: true, job: { select: { title: true, company: { select: { name: true } } } } },
      });
      if (!match) continue;

      const before = previous.get(match.jobId) ?? null;
      const verdictNow = verdictOf(score);
      const verdictBefore = before === null ? null : verdictOf(before);

      if (before === null) {
        report.newlyEvaluated++;
      } else {
        const delta = score - before;
        deltas.push(delta);
        if (Math.abs(delta) < 1) report.unchanged++;
        else if (delta > 0) report.increased++;
        else report.decreased++;
        if (verdictBefore !== verdictNow) {
          report.topChanges.push({
            jobId: match.jobId,
            title: match.job.title,
            company: match.job.company.name,
            oldScore: Math.round(before),
            newScore: Math.round(score),
            oldVerdict: verdictBefore,
            newVerdict: verdictNow,
          });
          if (verdictNow === 'APPLY') report.upgradedToApply++;
          else if (verdictBefore === 'APPLY') report.downgraded++;
        }
      }

      if (verdictNow === 'APPLY') report.apply++;
      else if (verdictNow === 'CONSIDER') report.consider++;
      else report.skip++;

      // A new resume version must not re-announce jobs you have already seen.
      // Interrupt only for a genuinely new APPLY, or a material upgrade into
      // APPLY. Everything else lands in the resume-update summary.
      const seenBefore = await this.jobEverNotified(userId, match.jobId);
      const materialUpgrade =
        verdictNow === 'APPLY' && verdictBefore !== null && verdictBefore !== 'APPLY';

      if (verdictNow === 'APPLY' && (!seenBefore || materialUpgrade)) {
        if (await this.notifications.maybeNotifyMatch(id)) report.notified++;
      } else if (verdictNow === 'APPLY' && seenBefore) {
        report.duplicateNotificationsPrevented++;
      }
    }

    report.averageScoreChange = deltas.length
      ? Number((deltas.reduce((a, b) => a + b, 0) / deltas.length).toFixed(1))
      : 0;
    report.topChanges.sort(
      (a, b) => Math.abs(b.newScore - b.oldScore) - Math.abs(a.newScore - a.oldScore),
    );
    report.topChanges = report.topChanges.slice(0, 10);

    this.logger.log(
      `Reconcile ${userId} v=${resume.resumeVersionId}: ${report.inspected} inspected, ` +
        `${report.increased}↑ ${report.decreased}↓ ${report.unchanged}= avg ${report.averageScoreChange}, ` +
        `${report.apply} APPLY (${report.notified} notified, ${report.duplicateNotificationsPrevented} suppressed), ` +
        `${report.consider} CONSIDER, ${report.failures} failed` +
        (Object.keys(report.discarded).length
          ? `, discarded ${Object.entries(report.discarded)
              .map(([k, v]) => `${k}=${v}`)
              .join(' ')}`
          : ''),
    );
    return report;
  }

  /**
   * The hard role gate. Runs BEFORE personalized scoring, so no LLM call is
   * spent on a job that could never be recommended. Jobs we have not read yet
   * are classified here — an unclassified job is never eligible, and letting
   * that silently starve the pipeline would be worse than the bug it fixes.
   *
   * Returns only the jobs a human could act on. Everything else is recorded
   * with a truthful code (NOT_DEVELOPMENT, DEVELOPMENT_WRONG_SPECIALIZATION,
   * TARGET_ROLE_TOO_SENIOR, AMBIGUOUS_NEEDS_REVIEW …), never collapsed.
   */
  private async gateByRole(
    userId: string,
    candidates: {
      id: string;
      title: string;
      description: string;
      source?: string | null;
    }[],
    /** The run's resume version: the gate judges against ITS profile, not whichever is active now. */
    resumeVersionId: string,
  ): Promise<{
    eligible: typeof candidates;
    rejectedByCode: Record<string, number>;
    /** Per-job refusals, so the caller can RECORD them. Counting them only
     *  (as this did until 2026-08-12) left every refused job with no
     *  job_matches row — so `NOT EXISTS(decided)` re-admitted it on every
     *  run, and refusals silently ate the candidate cap forever. */
    rejected: { id: string; code: string; reason: string }[];
    /** Genuinely undecided. Carries code+reason so the caller can RECORD them
     *  as NEEDS_REVIEW — until 2026-08-15 this was `string[]` and the caller
     *  ignored it entirely, which left every uncertain job with no
     *  job_matches row: invisible to /needs-review, unable to collect human
     *  feedback, and re-fetched by the belt on every tick forever. */
    needsReview: { id: string; code: string; reason: string }[];
  }> {
    const rejectedByCode: Record<string, number> = {};
    const rejected: { id: string; code: string; reason: string }[] = [];
    const needsReview: { id: string; code: string; reason: string }[] = [];
    if (candidates.length === 0)
      return { eligible: [], rejectedByCode, rejected, needsReview };

    const known = await this.prisma.jobClassification.findMany({
      where: { jobId: { in: candidates.map((c) => c.id) } },
      orderBy: { classifierVersion: 'desc' },
    });
    const byJob = new Map<string, (typeof known)[number]>();
    for (const k of known) if (!byJob.has(k.jobId)) byJob.set(k.jobId, k);

    /**
     * A classification may only be used while it matches the job's current
     * material evidence.
     *
     * Measured 2026-09-09: jobs re-opened by the evidence-invalidation clause
     * were judged against classifications whose own stored reasoning said "the
     * job description is completely empty" — for postings that by then carried
     * 8,097 characters. The resulting NOT_DEVELOPMENT is precisely the
     * confident-claim-about-an-unread-posting that INSUFFICIENT_EVIDENCE exists
     * to prevent, and it is terminal, because only INSUFFICIENT_EVIDENCE
     * re-opens.
     */
    const byId = new Map(candidates.map((c) => [c.id, c]));
    let staleClassifications = 0;
    for (const [jobId, row] of byJob) {
      const job = byId.get(jobId);
      if (!job) continue;
      if (isClassificationStale(row, { title: job.title, description: job.description })) {
        byJob.delete(jobId);
        staleClassifications++;
      }
    }
    if (staleClassifications > 0) {
      // Loud: this means evidence arrived after a job was already classified,
      // and every one of these was previously judged on the older evidence.
      this.logger.warn(
        `${staleClassifications} cached classification(s) discarded — computed on evidence ` +
          `the job no longer has; reclassifying before any verdict`,
      );
    }

    const unclassified = candidates.filter((c) => !byJob.has(c.id));
    if (unclassified.length) {
      this.logger.log(`classifying ${unclassified.length} job(s) before scoring`);
      const { classified } = await this.classifier.classify(unclassified, async (batch) => {
        for (const c of batch) {
          const job = byId.get(c.jobId);
          const fields = {
            primaryFunction: c.primaryFunction,
            roleFamily: c.roleFamily,
            specializations: c.specialization,
            codingIntensity: c.codingIntensity,
            developmentConfidence: c.developmentConfidence,
            seniority: c.seniority,
            minimumYears: c.minimumYears,
            maximumYears: c.maximumYears,
            requiredSkills: c.requiredSkills,
            preferredSkills: c.preferredSkills,
            responsibilities: c.responsibilities,
            developmentEvidence: c.developmentEvidence,
            nonDevelopmentEvidence: c.nonDevelopmentEvidence,
            classificationReason: c.classificationReason,
            // Provenance: what this classification was computed FROM. Without
            // it, staleness can only be guessed at from the reasoning prose.
            ...evidenceOf({ title: job?.title ?? '', description: job?.description ?? '' }),
          };
          const row = await this.prisma.jobClassification.upsert({
            where: { jobId_classifierVersion: { jobId: c.jobId, classifierVersion: CLASSIFIER_VERSION } },
            create: { jobId: c.jobId, classifierVersion: CLASSIFIER_VERSION, ...fields },
            // Was `{}`. A reclassification could therefore never persist: the
            // row survived, the fresh answer was discarded, and the next run
            // read the stale one again.
            update: fields,
          });
          byJob.set(c.jobId, row);
        }
      });
      this.logger.log(`classified ${classified.length}/${unclassified.length}`);
    }

    const profile = {
      ...DEFAULT_ROLE_PROFILE,
      yearsExperience: await this.versionYears(resumeVersionId),
    };
    // Standing career-direction signal: disciplines the user said "No" to are
    // excluded outright, even when the skill match is otherwise fine.
    const [userSkills, noDisciplines] = await Promise.all([
      this.versionSkills(resumeVersionId),
      this.excludedDisciplines(userId),
    ]);
    const eligible: typeof candidates = [];

    for (const cand of candidates) {
      const c = byJob.get(cand.id);
      if (!c) {
        rejectedByCode['UNCLASSIFIED'] = (rejectedByCode['UNCLASSIFIED'] ?? 0) + 1;
        continue;
      }
      if (noDisciplines.size > 0) {
        const off = offPathDiscipline(
          { requiredSkills: c.requiredSkills, specialization: c.specializations } as JobClassification,
          userSkills,
        );
        if (off && noDisciplines.has(off.key)) {
          rejectedByCode['CAREER_PATH_EXCLUDED'] = (rejectedByCode['CAREER_PATH_EXCLUDED'] ?? 0) + 1;
          rejected.push({
            id: cand.id,
            code: 'CAREER_PATH_EXCLUDED',
            reason: `You said no to ${off.key} roles.`,
          });
          continue;
        }
      }
      const e = eligibility(
        {
          primaryFunction: c.primaryFunction as never,
          roleFamily: c.roleFamily as never,
          specialization: c.specializations,
          codingIntensity: c.codingIntensity as never,
          developmentConfidence: c.developmentConfidence,
          seniority: c.seniority as never,
          minimumYears: c.minimumYears,
          maximumYears: c.maximumYears,
          requiredSkills: c.requiredSkills,
          preferredSkills: c.preferredSkills,
          responsibilities: c.responsibilities,
          developmentEvidence: c.developmentEvidence,
          nonDevelopmentEvidence: c.nonDevelopmentEvidence,
          classificationReason: c.classificationReason,
        },
        profile,
        // What the classifier actually had to read. Without this the gate
        // cannot tell "no coding in this role" from "no description existed",
        // and refuses body-less postings as NOT_DEVELOPMENT.
        { descriptionLength: (cand.description ?? '').length },
      );
      if (e.eligible) eligible.push(cand);
      else {
        rejectedByCode[e.code] = (rejectedByCode[e.code] ?? 0) + 1;
        // "I am not confident" is a terminal outcome, not the absence of one,
        // so it is recorded as NEEDS_REVIEW — a distinct verdict, never a SKIP.
        const row = { id: cand.id, code: e.code, reason: e.reason ?? e.code };
        if (e.needsReview) needsReview.push(row);
        else rejected.push(row);
      }
    }
    return { eligible, rejectedByCode, rejected, needsReview };
  }

  /**
   * Record gate refusals as decided SKIP matches.
   *
   * Two things depend on this, and both were broken while refusals were only
   * counted: the candidate query excludes jobs via `NOT EXISTS(decidedAt)`,
   * so an unrecorded refusal was re-fetched on EVERY run and permanently
   * consumed a slot under LIMIT (measured 2026-08-12: 19 of 60 slots dead,
   * 106 pool-wide and climbing) — and `/excluded` reads exactly these rows,
   * so the audit surface showed nothing.
   *
   * decisionVersion carries PIPELINE_DECISION_VERSION — the SAME constant the
   * deep scorer stamps and the candidate query tests. Bump it and every refusal
   * becomes a candidate again, which is the point of versioning at all.
   */
  private async recordGateRejections(
    userId: string,
    resume: ResumeContext,
    rejected: { id: string; code: string; reason: string }[],
    path: WritePath,
    discarded: DiscardCounts,
  ): Promise<number> {
    return this.recordGateDecisions(
      userId,
      resume,
      rejected,
      'SKIP',
      path,
      discarded,
    );
  }

  /**
   * Record gate uncertainty as decided NEEDS_REVIEW matches.
   *
   * `gateByRole` has always separated "refused" from "genuinely undecided", but
   * until 2026-08-15 the undecided list was returned and then dropped on the
   * floor. The comment said they must "stay candidates for the Needs Review
   * surface" — except `ReviewService.needsReview()` reads
   * `jobMatch.verdict = 'NEEDS_REVIEW'`, and no such row was ever written.
   * Measured: 0 NEEDS_REVIEW rows, 0 review-feedback rows, and 16 India jobs
   * with no job_matches row at all, re-fetched by the belt on every tick.
   *
   * The surface, the endpoints and the enum value all existed; only the write
   * connecting them was missing. Same bug class as the queue-starvation and
   * decisionVersion incidents: a decision the system reached and did not store.
   *
   * NEEDS_REVIEW is deliberately NOT a SKIP. Four states must stay distinct:
   *   APPLY        recommend applying
   *   CONSIDER     possibly worth it
   *   SKIP         recommend rejecting
   *   NEEDS_REVIEW not confident enough to decide — a human should look
   *
   * Collapsing the fourth into SKIP would silently discard the jobs the
   * classifier is least sure about, which are exactly the ones worth learning
   * from.
   */
  private async recordNeedsReview(
    userId: string,
    resume: ResumeContext,
    uncertain: { id: string; code: string; reason: string }[],
    path: WritePath,
    discarded: DiscardCounts,
  ): Promise<number> {
    return this.recordGateDecisions(
      userId,
      resume,
      uncertain,
      'NEEDS_REVIEW',
      path,
      discarded,
    );
  }

  /**
   * One writer for every gate outcome.
   *
   * Both verdicts stamp PIPELINE_DECISION_VERSION and set decidedAt, so both
   * are excluded from the candidate query by the same predicate and both
   * re-open together when the version is bumped. Two near-identical upserts
   * maintained separately is precisely how the decisionVersion split-brain
   * happened; there is one writer here on purpose (writeGateDecision).
   *
   * Through the write-time guard: a gate outcome never replaces a binding
   * decision another path wrote meanwhile, and never lands for a profile that
   * changed after this run read it.
   */
  private async recordGateDecisions(
    userId: string,
    resume: ResumeContext,
    rows: { id: string; code: string; reason: string }[],
    verdict: 'SKIP' | 'NEEDS_REVIEW',
    path: WritePath,
    discarded: DiscardCounts,
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const now = new Date();
    let written = 0;
    for (const r of rows) {
      const outcome = await writeGateDecision(this.prisma, {
        userId,
        jobId: r.id,
        resumeVersionId: resume.resumeVersionId,
        profileRevision: resume.profileRevision,
        verdict,
        code: r.code,
        reason: r.reason,
        decidedAt: now,
      });
      if (outcome.written) {
        written++;
        continue;
      }
      countDiscard(discarded, 'gate', outcome.reason);
      logDiscard(this.logger, {
        path,
        stage: 'gate',
        reason: outcome.reason,
        userId,
        resumeVersionId: resume.resumeVersionId,
        jobId: r.id,
        mine: resume.profileRevision,
        current: outcome.current,
        error: outcome.error,
      });
    }
    return written;
  }

  /**
   * Confirmed skills of one resume version — for off-path discipline checks. By version id, not
   * "the active version": a run judges against the profile it started with (design R4).
   */
  private async versionSkills(resumeVersionId: string): Promise<string[]> {
    const v = await this.prisma.resumeVersion.findUnique({
      where: { id: resumeVersionId },
      select: { confirmedProfile: true },
    });
    return (v?.confirmedProfile as { skills?: string[] } | null)?.skills ?? [];
  }

  /** Discipline tokens the user has said "No" to — excluded from matching. */
  private async excludedDisciplines(userId: string): Promise<Set<string>> {
    const prefs = await this.prisma.careerPreference.findMany({
      where: { userId, preference: 'NO' },
      select: { discipline: true },
    });
    return new Set(prefs.map((p) => p.discipline));
  }

  /** Store a standing "want roles like this?" answer. Re-runs on next matching. */
  async setCareerPreference(userId: string, discipline: string, preference: string) {
    const value = ['YES', 'NO', 'SOMETIMES'].includes(preference) ? preference : 'SOMETIMES';
    return this.prisma.careerPreference.upsert({
      where: { userId_discipline: { userId, discipline } },
      create: { userId, discipline, preference: value },
      update: { preference: value },
    });
  }

  /** Years of experience from one resume version's confirmed profile (by id; see versionSkills). */
  private async versionYears(resumeVersionId: string): Promise<number> {
    const v = await this.prisma.resumeVersion.findUnique({
      where: { id: resumeVersionId },
      select: { confirmedProfile: true, parsedJson: true },
    });
    const years =
      (v?.confirmedProfile as { totalYearsExperience?: number } | null)?.totalYearsExperience ??
      (v?.parsedJson as { structured?: { totalYearsExperience?: number } } | null)?.structured
        ?.totalYearsExperience ??
      2;
    return Math.round(years);
  }

  /** Scores these jobs received under the user's previous resume version. */
  private async previousScores(
    userId: string,
    currentVersionId: string,
    jobIds: string[],
  ): Promise<Map<string, number>> {
    if (jobIds.length === 0) return new Map();
    const rows = await this.prisma.jobMatch.findMany({
      where: {
        userId,
        jobId: { in: jobIds },
        resumeVersionId: { not: currentVersionId },
        opportunityScore: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      select: { jobId: true, opportunityScore: true },
    });
    const out = new Map<string, number>();
    for (const r of rows) {
      // findMany is newest-first, so the first row per job is the latest prior score.
      if (!out.has(r.jobId) && r.opportunityScore !== null) out.set(r.jobId, r.opportunityScore);
    }
    return out;
  }

  /** Notification memory spans resume versions — notifiedAt lives per match row. */
  private async jobEverNotified(userId: string, jobId: string): Promise<boolean> {
    const n = await this.prisma.jobMatch.count({
      where: { userId, jobId, notifiedAt: { not: null } },
    });
    return n > 0;
  }

  /**
   * "Why didn't I get notified about this job?" — reconstructs the exact
   * decision path from stored data: similarity gate, scoring, threshold,
   * board-copy hold, notification memory. Trust through explainability.
   */
  async explainNotification(userId: string, jobId: string, minScore: number) {
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      include: {
        company: { select: { name: true, atsIdentifier: true, confidence: true } },
        embedding: { select: { id: true } },
      },
    });
    if (!job) throw new BadRequestException('Unknown job');

    const activeVersionId = await this.activeResumeVersionId(userId);
    const match = await this.prisma.jobMatch.findFirst({
      where: { userId, jobId, ...(activeVersionId ? { resumeVersionId: activeVersionId } : {}) },
      orderBy: { createdAt: 'desc' },
    });

    const verdict = (reason: string, detail: Record<string, unknown> = {}) => ({
      job: { title: job.title, company: job.company.name },
      notified: !!match?.notifiedAt,
      reason,
      ...detail,
    });

    if (match?.notifiedAt) return verdict('You were notified.', { at: match.notifiedAt });

    if (!match) {
      if (!job.embedding) return verdict('Job is not embedded yet — pipeline still processing.');
      let resume;
      try {
        resume = await this.getPrimaryResumeContext(userId);
      } catch {
        return verdict('Your primary resume is not parsed yet.');
      }
      const [sim] = await this.prisma.$queryRaw<{ similarity: number }[]>`
        SELECT 1 - (je.vector <=> re.vector) AS similarity
        FROM job_embeddings je
        CROSS JOIN (SELECT vector FROM resume_embeddings WHERE "resumeVersionId" = ${resume.resumeVersionId}) re
        WHERE je."jobId" = ${jobId}
      `;
      const similarity = Math.round((sim?.similarity ?? 0) * 100) / 100;
      return similarity <= MIN_SIMILARITY
        ? verdict(
            `Below the similarity gate: ${similarity} vs ${MIN_SIMILARITY} required — not close enough to your resume to spend scoring on.`,
            { similarity },
          )
        : verdict(
            `Similar enough (${similarity}) but not yet deep-scored — it wasn't in the top candidates of the last run.`,
            { similarity },
          );
    }

    if (job.externalId.startsWith('remoteok-') && job.company.atsIdentifier) {
      return verdict(
        'Board copy held — this company is directly monitored; the official posting notifies instead.',
      );
    }

    if ((match.opportunityScore ?? 0) < minScore) {
      return verdict(
        `Opportunity score ${match.opportunityScore} is below your threshold ${minScore}.`,
        {
          opportunityScore: match.opportunityScore,
          threshold: minScore,
          breakdown: match.scoreBreakdown,
        },
      );
    }

    return verdict(
      'Qualifies but not yet delivered — it will notify on the next scoring pass.',
      { opportunityScore: match.opportunityScore },
    );
  }

  private async scoreAndUpsert(
    userId: string,
    resume: ResumeContext,
    toScore: {
      id: string;
      title: string;
      description: string;
      /** B19: a snippet source is read as a cut-off posting. */
      source?: string | null;
    }[],
    path: WritePath = 'reconcile',
    discarded: DiscardCounts = {},
  ): Promise<{ matchIds: string[]; failedJobIds: string[] }> {
    const matchIds: string[] = [];
    const failedJobIds: string[] = [];
    for (let i = 0; i < toScore.length; i += SCORE_BATCH) {
      if (i > 0) await new Promise((r) => setTimeout(r, 8_000)); // free-tier RPM pacing
      const batch = toScore.slice(i, i + SCORE_BATCH);

      // One malformed model response must not destroy the whole run. On
      // 2026-07-09 a batch of 5 aborted a 312-job reconcile at minute four and
      // no report was ever written. Losing five scores beats losing all of them.
      let scores: JobScore[];
      try {
        scores = await this.scoreBatch(resume.parsed, batch);
      } catch (err) {
        if (err instanceof AiSpendBlockedError) {
          // The budget is spent: every later batch would be refused the same way. Stop here; the
          // rest stay unscored (never recorded as low) and are judged once the budget allows.
          failedJobIds.push(...toScore.slice(i).map((b) => b.id));
          this.logger.warn(
            `scoring stopped at ${i}/${toScore.length} jobs: ${err.message}`,
          );
          break;
        }
        failedJobIds.push(...batch.map((b) => b.id));
        this.logger.error(
          `score batch ${i / SCORE_BATCH + 1} of ${Math.ceil(toScore.length / SCORE_BATCH)} failed, continuing: ${
            err instanceof Error ? err.message.slice(0, 200) : err
          }`,
        );
        continue;
      }

      const posting = new Map(
        batch.map((b) => [
          b.id,
          { chars: b.description.length, source: b.source },
        ]),
      );
      for (const s of scores) {
        const job = posting.get(s.jobId);
        const req = readRequirements(
          s.requirements,
          job?.chars ?? Number.POSITIVE_INFINITY,
          job?.source,
        );
        // Keyed on the resume version: re-running for the same version is idempotent, a new
        // version writes a new row beside the old one. Through the write-time guard: scores never
        // land on a row another path has decided meanwhile, or for a profile that changed after
        // this run read it — and only a row whose scores this run wrote goes on to a decision.
        const outcome = await writeScores(this.prisma, {
          userId,
          jobId: s.jobId,
          resumeVersionId: resume.resumeVersionId,
          profileRevision: resume.profileRevision,
          overallScore: s.overallScore,
          technicalScore: s.technicalScore,
          experienceScore: s.experienceScore,
          missingSkills: req.missingSkills ?? s.missingSkills,
          reasoning: s.reasoning,
          requirementCheck: req.check,
        });
        if (outcome.written) {
          matchIds.push(outcome.id);
          continue;
        }
        countDiscard(discarded, 'score', outcome.reason);
        logDiscard(this.logger, {
          path,
          stage: 'score',
          reason: outcome.reason,
          userId,
          resumeVersionId: resume.resumeVersionId,
          jobId: s.jobId,
          mine: resume.profileRevision,
          current: outcome.current,
          error: outcome.error,
        });
      }
    }
    return { matchIds, failedJobIds };
  }

  async list(userId: string, minScore = 0) {
    const activeVersionId = await this.activeResumeVersionId(userId);
    if (!activeVersionId) return [];
    return this.prisma.jobMatch.findMany({
      where: {
        userId,
        resumeVersionId: activeVersionId,
        overallScore: { gte: minScore },
        job: { status: 'ACTIVE' },
      },
      orderBy: { overallScore: 'desc' },
      include: {
        job: {
          select: {
            id: true,
            title: true,
            url: true,
            location: true,
            workMode: true,
            salaryMin: true,
            salaryMax: true,
            currency: true,
            postedAt: true,
            company: { select: { id: true, name: true, website: true } },
          },
        },
      },
    });
  }

  /**
   * The resume version matching runs against: the newest ACTIVATED version of
   * the primary resume. Never merely the newest upload — an unreviewed parse
   * must not start scoring jobs before the user has confirmed it.
   */
  async activeResumeVersionId(userId: string): Promise<string | null> {
    const v = await this.prisma.resumeVersion.findFirst({
      where: { resume: { userId, isPrimary: true }, activatedAt: { not: null } },
      orderBy: { versionNumber: 'desc' },
      select: { id: true },
    });
    return v?.id ?? null;
  }

  /**
   * Browse jobs ranked by resume-embedding similarity — NO LLM, instant. This
   * exists because verdict scoring is throttled (free-tier LLM): a job can be
   * in the index, embedded, and relevant, yet unscored for days. Cosine
   * similarity is already computed for every job and the resume, so we can
   * surface the whole relevant feed immediately. Verdicts (when present) badge
   * the row; their absence never hides it.
   *
   * That broad-pool intent is deliberate and preserved. What changed on
   * 2026-08-15 is the honesty of the labelling (audit in CAREEROS_2_ROADMAP):
   *
   *   1. The similarity blend is `matchSignal`, an ORDERING signal only. It is
   *      no longer called an Opportunity Score — that name belongs solely to the
   *      persisted 10-module decision (ADR-10). Two different questions were
   *      sharing one name: "how similar is this?" vs "should you apply?".
   *   2. `opportunity` is populated ONLY from the stored decision, and is null
   *      for unevaluated jobs. A job we have not evaluated never gets a number
   *      that looks like a verdict.
   *   3. Gate-refused jobs are excluded from the actionable feed. Previously the
   *      gate was bypassed entirely here: 15 of the top 100 were jobs the
   *      eligibility gate had explicitly refused (mostly TARGET_ROLE_TOO_SENIOR),
   *      shown as "Apply".
   *   4. Evaluated jobs enter the pool unconditionally. The old top-200
   *      similarity pool had an effective cutoff of 0.8037, which hid 6 of the 7
   *      APPLY jobs (similarity 0.78–0.80) — the decision engine had approved
   *      them at 74–92 and the surface could not show them. Deep retrieval
   *      reaches MIN_SIMILARITY 0.45, so evaluation was never the constraint.
   */
  async browseByFit(userId: string, opts: { limit?: number; indiaOnly?: boolean } = {}) {
    const versionId = await this.activeResumeVersionId(userId);
    if (!versionId) return { items: [], resumeReady: false };

    const limit = Math.min(120, Math.max(1, opts.limit ?? 60));
    const indiaOnly = opts.indiaOnly ?? true;
    // Pull a wider similarity pool, then re-rank so a referral/watchlist/fresh
    // job can rise above a slightly-higher-fit cold one.
    const pool = Math.min(200, limit * 3);

    const trustMap = await this.sourceTrust.trustMap();

    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        title: string;
        company: string;
        location: string | null;
        workMode: string | null;
        url: string;
        country: string | null;
        postedAt: Date | null;
        firstSeenAt: Date;
        lastSeenAt: Date;
        source: string | null;
        similarity: number;
        applied: boolean;
        verdict: string | null;
        verdict_code: string | null;
        stored_opportunity: number | null;
        decided_at: Date | null;
        ref_contacted: boolean;
        ref_found: boolean;
        watched: boolean;
        hiring_trend: string | null;
      }>
    >`
      SELECT j.id, j.title, j.location, j."workMode", j.url, j.country,
             j."postedAt", j."firstSeenAt", j."lastSeenAt", j.source, c.name AS company,
             (1 - (je.vector <=> re.vector))::float8 AS similarity,
             (a.id IS NOT NULL) AS applied,
             m.verdict,
             m."verdictCode" AS verdict_code,
             m."opportunityScore" AS stored_opportunity,
             m."decidedAt" AS decided_at,
             COALESCE(ref.contacted, false) AS ref_contacted,
             COALESCE(ref.found, false) AS ref_found,
             (cw.id IS NOT NULL) AS watched,
             ci."hiringTrend" AS hiring_trend
      FROM job_embeddings je
      JOIN jobs j ON j.id = je."jobId" AND j.status = 'ACTIVE'
      JOIN companies c ON c.id = j."companyId"
      CROSS JOIN (SELECT vector FROM resume_embeddings WHERE "resumeVersionId" = ${versionId}) re
      LEFT JOIN applications a ON a."jobId" = j.id AND a."userId" = ${userId}
      LEFT JOIN job_matches m
        ON m."jobId" = j.id AND m."userId" = ${userId} AND m."resumeVersionId" = ${versionId}
      LEFT JOIN LATERAL (
        SELECT bool_or(rc.status IN ('CONTACTED', 'REPLIED')) AS contacted, count(*) > 0 AS found
        FROM referral_contacts rc WHERE rc."userId" = ${userId} AND rc."companyName" = c.name
      ) ref ON true
      LEFT JOIN company_watches cw ON cw."companyId" = c.id AND cw."userId" = ${userId}
      LEFT JOIN company_intelligence ci ON ci."companyId" = c.id
      WHERE (${indiaOnly}::boolean = false OR j.country = 'IN' OR j."workMode" = 'REMOTE')
      -- SELECTION IS BY DECISION, NOT BY SIMILARITY.
      --
      -- Evaluated jobs first (the 2026-08-15 fix), but the second key used to be
      -- cosine, and that was still the bug wearing a smaller hat: with ~8,700
      -- evaluated jobs the pool filled entirely from them ORDERED BY SIMILARITY,
      -- so cosine decided which decisions were eligible to be SEEN -- and cosine
      -- is not the decision.
      --
      -- Measured 2026-08-28 against the live corpus, same LIMIT, same universe:
      --
      --   cosine, LIMIT 72             APPLY  3   CONSIDER 20
      --   opportunityScore, LIMIT 72   APPLY 47   CONSIDER 25
      --   cosine, LIMIT 200            APPLY  9   CONSIDER 40   <- size does not fix it
      --   total available              APPLY 59   CONSIDER 286
      --
      -- /today renders the top 2 APPLY cards: it was picking the best of 3 when
      -- 59 existed, which is why the corpus's best job (opportunity 94.5) could
      -- not appear while an 84.5 did.
      --
      -- Third key stays cosine: it orders the UNDECIDED tail, whose
      -- opportunityScore is NULL by definition (a score it has not earned), and
      -- similarity is the only honest signal there.
      ORDER BY (m."decidedAt" IS NOT NULL) DESC,
               m."opportunityScore" DESC NULLS LAST,
               je.vector <=> re.vector
      LIMIT ${pool}
    `;

    const items = rows
      .map((r) => {
        const ageDays = Math.floor((Date.now() - new Date(r.firstSeenAt).getTime()) / 86_400_000);
        // An ORDERING signal, not a verdict. Same maths as before; the rename is
        // the point — a similarity blend must not wear the name of the decision.
        const signal = opportunityScore({
          resumeFit: r.similarity * 100,
          ageDays,
          referral: r.ref_contacted ? 'CONTACTED' : r.ref_found ? 'FOUND' : 'NONE',
          watched: r.watched,
          hiringTrend: (r.hiring_trend as HiringTrend) ?? null,
          applied: r.applied,
          sourceTrust: r.source ? (trustMap.get(r.source) ?? null) : null,
        });
        const state = recommendationState(r.verdict, r.verdict_code, r.decided_at);
        // The query joins on status ACTIVE, so this is RECENTLY_SEEN or
        // UNVERIFIED. Unverified jobs stay in the feed (Browse shows them);
        // they only sort below recently seen ones of the same state.
        const freshness = jobFreshness({
          status: 'ACTIVE',
          lastSeenAt: r.lastSeenAt,
        });
        return {
          jobId: r.id,
          title: r.title,
          company: r.company,
          location: r.location,
          workMode: r.workMode,
          url: r.url,
          country: r.country,
          postedAt: r.postedAt,
          lastSeenAt: r.lastSeenAt,
          freshness,
          ageDays,
          fit: Math.round(r.similarity * 100),
          applied: r.applied,
          verdict: r.verdict,
          state,
          /**
           * The canonical Opportunity Score, from the persisted decision only.
           * NULL for POTENTIAL means "not evaluated yet" and must render as a
           * pending state — never as a score, and never as 0.
           */
          opportunity: state === 'POTENTIAL' ? null : (r.stored_opportunity ?? null),
          matchSignal: signal.score,
          competition: signal.competition,
          factors: signal.factors,
          watched: r.watched,
          referral: r.ref_contacted ? 'CONTACTED' : r.ref_found ? 'FOUND' : 'NONE',
        };
      })
      // The eligibility gate is authoritative here, not decorative. A refused
      // job never reaches an actionable surface — invariant #2.
      .filter((i) => i.state !== 'REFUSED')
      .sort(byRecommendation)
      .slice(0, limit);

    return { resumeReady: true, items };
  }

  /**
   * Everything the job detail page shows, for THIS user: the stored canonical
   * verdict and its four separated dimensions, the objective classification,
   * and the specialization breakdown (strong / transferable / missing) computed
   * against the user's confirmed skills. All read from stored data — no LLM,
   * no re-decision. The page renders the verdict; it never recomputes one.
   */
  async jobDetail(userId: string, jobId: string) {
    const activeVersionId = await this.activeResumeVersionId(userId);
    const match = activeVersionId
      ? await this.prisma.jobMatch.findFirst({
          where: { userId, jobId, resumeVersionId: activeVersionId },
        })
      : null;

    const c = await this.prisma.jobClassification.findFirst({
      where: { jobId },
      orderBy: { classifierVersion: 'desc' },
    });

    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      select: {
        company: {
          select: {
            name: true,
            confidence: true,
            atsProvider: true,
            intelligence: { select: { activeJobs: true, hiringTrend: true, hiresJuniors: true } },
          },
        },
      },
    });

    // Confirmed skills drive the specialization breakdown, so it matches the
    // number stored on the match rather than a hardcoded stack. rawText drives
    // the ATS keyword audit — an ATS matches the literal document, not skills.
    const version = activeVersionId
      ? await this.prisma.resumeVersion.findUnique({
          where: { id: activeVersionId },
          select: { confirmedProfile: true, parsedJson: true },
        })
      : null;
    const confirmedSkills =
      (version?.confirmedProfile as { skills?: string[] } | null)?.skills ?? [];
    const userYears =
      (version?.confirmedProfile as { totalYearsExperience?: number } | null)
        ?.totalYearsExperience ?? null;
    const resumeText = (version?.parsedJson as { rawText?: string } | null)?.rawText ?? '';

    const jdSkills = c
      ? ({ requiredSkills: c.requiredSkills, specialization: c.specializations } as JobClassification)
      : null;
    const specialization = jdSkills
      ? specializationBreakdown(jdSkills, confirmedSkills)
      : null;

    // What-if: a real, deterministic simulation. For every JD skill the user
    // lacks, recompute the stack fit AS IF they had it, and report the gain.
    // No invented numbers — the same breakdown function, one skill richer.
    const whatIf =
      jdSkills && specialization?.fit != null
        ? [
            ...specialization.missing,
            ...specialization.transferable.map((t) => t.skill),
          ]
            .map((skill) => {
              const withIt = specializationBreakdown(jdSkills, [...confirmedSkills, skill]);
              return { skill, newFit: withIt.fit, delta: (withIt.fit ?? 0) - specialization.fit! };
            })
            .filter((w) => w.delta > 0)
            .sort((a, b) => b.delta - a.delta)
            .slice(0, 5)
        : [];

    // ATS keyword audit — literal-match the JD's exact wording against the
    // resume text, so the user adds the phrases a keyword filter looks for.
    const atsKeywords =
      c && resumeText
        ? atsKeywordAudit(c.requiredSkills, c.preferredSkills, resumeText, confirmedSkills)
        : null;

    // Career direction — is this a foreign ecosystem (.NET, PHP, mobile)? If so,
    // surface it with the user's standing preference so they can teach CareerOS.
    const offPath = c
      ? offPathDiscipline(
          { requiredSkills: c.requiredSkills, specialization: c.specializations } as JobClassification,
          confirmedSkills,
        )
      : null;
    const careerPath = offPath
      ? {
          discipline: offPath.key,
          label: offPath.label,
          preference:
            (
              await this.prisma.careerPreference.findUnique({
                where: { userId_discipline: { userId, discipline: offPath.key } },
              })
            )?.preference ?? null,
        }
      : null;

    return {
      userYears,
      whatIf,
      atsKeywords,
      careerPath,
      company: job?.company
        ? {
            name: job.company.name,
            confidence: Math.round(job.company.confidence),
            atsProvider: job.company.atsProvider,
            activeJobs: job.company.intelligence?.activeJobs ?? null,
            hiringTrend: job.company.intelligence?.hiringTrend ?? null,
            hiresJuniors: job.company.intelligence?.hiresJuniors ?? null,
          }
        : null,
      verdict: match
        ? {
            verdict: match.verdict,
            code: match.verdictCode,
            reason: match.verdictReason,
            action: match.actionRecommendation,
            opportunityScore: match.opportunityScore == null ? null : Math.round(match.opportunityScore),
            developmentConfidence: match.developmentConfidence,
            targetRoleFit: match.targetRoleFit,
            specializationFit: match.specializationFit,
            resumeFit: match.overallScore,
            missingSkills: match.missingSkills,
          }
        : null,
      classification: c
        ? {
            roleFamily: c.roleFamily,
            primaryFunction: c.primaryFunction,
            codingIntensity: c.codingIntensity,
            seniority: c.seniority,
            minimumYears: c.minimumYears,
            maximumYears: c.maximumYears,
            requiredSkills: c.requiredSkills,
            responsibilities: c.responsibilities,
            developmentEvidence: c.developmentEvidence,
          }
        : null,
      specialization,
    };
  }

  /**
   * The profile a run scores with AND its profileRevision, from the same row in ONE statement.
   * Two separate reads could pair an old profile with a newer revision and let a stale result
   * through the write-time guard.
   */
  private async getPrimaryResumeContext(
    userId: string,
  ): Promise<ResumeContext> {
    const version = await this.prisma.resumeVersion.findFirst({
      where: { resume: { userId, isPrimary: true }, activatedAt: { not: null } },
      orderBy: { versionNumber: 'desc' },
      include: { embedding: { select: { id: true } } },
    });
    if (!version) {
      throw new BadRequestException(
        'No activated resume — upload one, review the parsed profile, then activate it',
      );
    }
    // The user's confirmed corrections outrank the AI parse. Every skill the
    // old profile claimed came from a vision read of a broken PDF.
    const structured =
      (version.confirmedProfile as ParsedResume | null) ??
      (version.parsedJson as { structured?: ParsedResume } | null)?.structured;
    if (!structured || !version.embedding) {
      throw new BadRequestException(
        'Primary resume is not parsed yet — run POST /resumes/versions/:id/parse first',
      );
    }
    return {
      resumeVersionId: version.id,
      profileRevision: version.profileRevision,
      parsed: structured,
    };
  }

  /** Embed specific jobs (embed-at-ingest path — called by EmbedProcessor). */
  async embedJobsByIds(jobIds: string[]): Promise<number> {
    // Returning instead of failing keeps the queue quiet; the embedding sweep
    // re-offers these jobs once spending is allowed again.
    const blocked = await this.ai.blockReason(AiCallKind.EMBED);
    if (blocked) {
      this.logger.warn(
        `embedding deferred for ${jobIds.length} jobs: ${blocked}`,
      );
      return 0;
    }

    const missing = await this.prisma.job.findMany({
      where: { id: { in: jobIds }, embedding: null },
      select: { id: true, title: true, description: true, location: true },
    });
    return this.embedJobs(missing);
  }

  /**
   * Embed ACTIVE jobs that don't have vectors yet, persisting after every
   * chunk — a crash or rate-limit failure mid-backfill loses at most one
   * chunk, and the next run resumes where this one stopped.
   */
  private async backfillJobEmbeddings(): Promise<number> {
    const missing = await this.prisma.job.findMany({
      where: { status: 'ACTIVE', embedding: null },
      select: { id: true, title: true, description: true, location: true },
    });
    return this.embedJobs(missing);
  }

  private async embedJobs(
    missing: { id: string; title: string; description: string; location: string | null }[],
  ): Promise<number> {
    if (missing.length === 0) return 0;

    const CHUNK = 20;
    let done = 0;
    for (let i = 0; i < missing.length; i += CHUNK) {
      const chunk = missing.slice(i, i + CHUNK);
      // ~2k chars ≈ 500 tokens — similarity semantics live in the head of
      // the description, and small texts keep free-tier token limits happy.
      const texts = chunk.map((j) =>
        `${j.title}\n${j.location ?? ''}\n${j.description.slice(0, 2_000)}`.trim(),
      );
      const vectors = await this.embedder.embed(texts);

      for (let k = 0; k < chunk.length; k++) {
        const literal = `[${vectors[k].join(',')}]`;
        await this.prisma.$executeRaw`
          INSERT INTO job_embeddings (id, "jobId", model, vector, "createdAt")
          VALUES (${randomUUID()}, ${chunk[k].id}, ${this.embedder.embeddingModelId}, ${literal}::vector, now())
          ON CONFLICT ("jobId") DO NOTHING
        `;
      }
      done += chunk.length;
      if (done % 200 === 0 || done === missing.length) {
        this.logger.log(`Embedding backfill: ${done}/${missing.length}`);
      }
    }
    return missing.length;
  }

  /** Preferred countries from user preferences — [] means no restriction. */
  private async preferredCountries(userId: string): Promise<string[]> {
    const prefs = await this.prisma.userPreference.findUnique({
      where: { userId },
      select: { countries: true },
    });
    return prefs?.countries ?? [];
  }

  /**
   * generateForUser's candidates: the `limit` most similar active jobs that do NOT already have a
   * binding decision for this user and resume version (B18b). The exclusion is in WHERE, so it
   * applies before ORDER BY and LIMIT: decided jobs never take a candidate slot or reach the LLM.
   * The version and revision come from the run's one ResumeContext, the same revision the
   * write-time guard checks; the guard still protects every write.
   */
  private async similarJobs(
    userId: string,
    resume: ResumeContext,
    limit: number,
    countries: string[] = [],
  ): Promise<
    {
      id: string;
      title: string;
      description: string;
      source: string | null;
      similarity: number;
    }[]
  > {
    return this.prisma.$queryRaw`
      SELECT j.id, j.title, j.description, j.source,
             1 - (je.vector <=> re.vector) AS similarity
      FROM job_embeddings je
      JOIN jobs j ON j.id = je."jobId" AND j.status = 'ACTIVE'
      CROSS JOIN (SELECT vector FROM resume_embeddings WHERE "resumeVersionId" = ${resume.resumeVersionId}) re
      WHERE ${countrySql(countries)}
        AND NOT ${bindingDecisionExists({
          userId,
          resumeVersionId: resume.resumeVersionId,
          profileRevision: resume.profileRevision,
        })}
      ORDER BY je.vector <=> re.vector
      LIMIT ${limit}
    `;
  }

  private async scoreBatch(
    resume: ParsedResume,
    jobs: { id: string; title: string; description: string }[],
  ): Promise<JobScore[]> {
    const prompt = `You are scoring how well ONE candidate fits each job below.

CANDIDATE:
${resume.summaryForMatching}
Skills: ${(resume.skills as Array<string | { name?: string }>)
      .map((s) => (typeof s === 'string' ? s : (s?.name ?? '')))
      .filter(Boolean)
      .join(', ')}
Total experience: ${resume.totalYearsExperience ?? 'unknown'} years

JOBS:
${jobs
  .map(
    (j, i) => `--- JOB ${i + 1} (id: ${j.id}) ---
${j.title}
${j.description.slice(0, SCORE_JD_CHARS)}`,
  )
  .join('\n\n')}

For EACH job return: overallScore, technicalScore, experienceScore (0-100 integers, be honest —
seniority mismatches and missing core requirements should hurt the score), missingSkills
(candidate lacks but job needs, lowercase), requirements (below), reasoning (2-3 frank sentences:
why this fits or doesn't, addressed to the candidate as "you").

requirements: the technologies the posting asks for (languages, frameworks, databases and
platforms, not practices such as unit testing or Agile):
- readable: false if the posting's requirements are missing, cut off or cannot be read
- mandatoryStated: true if the posting names at least one technology as required
- missingMandatory: required technologies the candidate lacks, named as the posting names them.
  A choice such as "one of X, Y or Z" is met when the candidate has any one of them.
- missingOptional: technologies the posting calls preferred, a plus or nice to have, that the
  candidate lacks

Return JSON: {"scores":[{"jobId":string,"overallScore":number,"technicalScore":number,"experienceScore":number,"missingSkills":[string],"requirements":{"readable":boolean,"mandatoryStated":boolean,"missingMandatory":[string],"missingOptional":[string]},"reasoning":string}]}`;

    const res = await this.llm.generateJson<{ scores: JobScore[] }>(prompt);
    const valid = new Set(jobs.map((j) => j.id));
    return (res.scores ?? []).filter((s) => valid.has(s.jobId));
  }
}
