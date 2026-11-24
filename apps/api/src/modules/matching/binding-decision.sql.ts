import { Prisma } from '@prisma/client';
import { MIN_DESCRIPTION_CHARS } from '@careeros/shared';
import { PIPELINE_DECISION_VERSION } from './pipeline-version';

/**
 * SQL: job `j` already has a decision for this user and resume version that is still BINDING, so no
 * path may score or decide it again. The single definition, used by both scorers:
 *
 * - reconcileForUser (the evaluation belt) excludes such jobs from its candidates;
 * - matchNewJobs (the incremental path, run for freshly embedded jobs) excludes them too. Until
 *   2026-11-24 it did not: it re-scored whatever job ids it was given, so a match_new_jobs run
 *   that came after the belt (a retry after the AI quota pause, or a later embed of the same jobs)
 *   called the LLM again for a job already decided and alerted, overwrote its scores, and could
 *   turn an announced APPLY into CONSIDER with no correction sent (B18).
 *
 * Expects the query to alias the job table as `j`.
 */
export function bindingDecisionExists(input: {
  userId: string;
  resumeVersionId: string;
  profileUpdatedAt: Date;
}): Prisma.Sql {
  const { userId, resumeVersionId, profileUpdatedAt } = input;
  return Prisma.sql`EXISTS (
          SELECT 1 FROM job_matches m
          WHERE m."jobId" = j.id AND m."userId" = ${userId}
            AND m."resumeVersionId" = ${resumeVersionId}
            AND m."decidedAt" IS NOT NULL
            AND m."decidedAt" >= ${profileUpdatedAt}
            -- A decision is only binding while the pipeline that made it is
            -- current. Bump PIPELINE_DECISION_VERSION and every decision
            -- re-opens; scored matches (decisionVersion NULL) are unaffected.
            -- BOTH writers must stamp this same constant — see
            -- pipeline-version.ts for what happened when they did not.
            AND (m."decisionVersion" IS NULL OR m."decisionVersion" >= ${PIPELINE_DECISION_VERSION})
            -- EVIDENCE INVALIDATION (2026-09-09).
            --
            -- Until this clause, a decision was re-opened by a new profile or a
            -- new pipeline version and by nothing else — the JOB's own content
            -- was not part of the predicate at all. So when a body arrived late,
            -- ingest correctly rebuilt the embedding (batchUpsert/
            -- repairDescriptions clear it on a changed body) and the job
            -- re-entered retrieval carrying a good vector, only to be filtered
            -- out here by a verdict made when there was nothing to read.
            --
            -- Measured: 26 rows held at INSUFFICIENT_EVIDENCE whose descriptions
            -- had since grown to 1,496-3,851 characters. All 26 had an embedding
            -- rebuilt AFTER the decision. One fact, two consumers, one updated.
            --
            -- INSUFFICIENT_EVIDENCE is itself the record that the body was below
            -- MIN_DESCRIPTION_CHARS at decision time, so no extra column is
            -- needed to know the evidence changed: if it now clears the
            -- threshold, the decision was made on evidence that no longer
            -- exists. Scoped to that one code deliberately — a decision reached
            -- by READING a posting stays binding, and re-opening on any string
            -- edit would re-judge the corpus on cosmetic churn.
            AND NOT (
              m."verdictCode" = 'INSUFFICIENT_EVIDENCE'
              AND length(COALESCE(j.description, '')) >= ${MIN_DESCRIPTION_CHARS}
            )
        )`;
}
