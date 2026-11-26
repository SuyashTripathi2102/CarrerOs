import { Prisma } from '@prisma/client';
import { MIN_DESCRIPTION_CHARS } from '@careeros/shared';
import { PIPELINE_DECISION_VERSION } from './pipeline-version';

/**
 * THE BINDING RULE, written once. A match row `m` for job `j` holds a BINDING decision when this is
 * true: no path may score or decide that job again for that resume version. Both the candidate
 * selection (bindingDecisionExists) and the write-time guard (rowIsNotBinding) are built from it, so
 * what is skipped when choosing work and what is refused when writing cannot drift apart.
 *
 * Revision, not time (write-time guard, design revision 6). Until 2026-11-25 the rule compared
 * `decidedAt >= resume_versions.profileUpdatedAt`, two application clocks. A profile save could take
 * its timestamp before a decision write and commit after it, leaving a decision made from the old
 * profile binding against the new one. A decision now records the profileRevision it was made on,
 * and is binding only while that is still the version's revision. The revision is raised in SQL on
 * every save, and a database trigger refuses a save that does not raise it.
 *
 * Expects `m` = job_matches and `j` = jobs in the surrounding SQL. The callers below set both.
 * NULLs: every caller uses the rule in a WHERE or wraps it in EXISTS, where a NULL counts as
 * false, so a row with a NULL decidedOnRevision (or decidedAt) is never binding.
 *
 * `profileRevision` is a revision number (a run's revision) or a SQL expression (the deploy
 * check in binding-set.ts compares against each row's own resume_versions."profileRevision").
 *
 * The clauses, in order:
 *
 * 1. Decided, on the current profile revision.
 *
 * 2. PIPELINE VERSION. A decision is only binding while the pipeline that made it is current. Bump
 *    PIPELINE_DECISION_VERSION and every decision re-opens; scored matches (decisionVersion NULL)
 *    are unaffected. BOTH writers must stamp this same constant — see pipeline-version.ts for what
 *    happened when they did not.
 *
 * 3. EVIDENCE INVALIDATION (2026-09-09). Until this clause, a decision was re-opened by a new
 *    profile or a new pipeline version and by nothing else — the JOB's own content was not part of
 *    the predicate at all. So when a body arrived late, ingest correctly rebuilt the embedding
 *    (batchUpsert/repairDescriptions clear it on a changed body) and the job re-entered retrieval
 *    carrying a good vector, only to be filtered out here by a verdict made when there was nothing
 *    to read. Measured: 26 rows held at INSUFFICIENT_EVIDENCE whose descriptions had since grown to
 *    1,496-3,851 characters. All 26 had an embedding rebuilt AFTER the decision. One fact, two
 *    consumers, one updated.
 *
 *    INSUFFICIENT_EVIDENCE is itself the record that the body was below MIN_DESCRIPTION_CHARS at
 *    decision time, so no extra column is needed to know the evidence changed: if it now clears
 *    the threshold, the decision was made on evidence that no longer exists. Scoped to that one code
 *    deliberately — a decision reached by READING a posting stays binding, and re-opening on any
 *    string edit would re-judge the corpus on cosmetic churn.
 *
 *    SQL three-valued logic, pinned by a database test (write-guard.int.spec.ts, "NULL verdictCode"):
 *    for a decided row with a NULL verdictCode and a description at or over the threshold,
 *    `NOT (NULL AND true)` is NULL, so the row is NOT binding. That is how this clause has behaved
 *    on main since 2026-09-09; the write-time guard preserves it exactly (the migration's binding
 *    set must not change). Current writers never store a decided row without a verdictCode.
 *
 * The comments live here, not inside the SQL, so the statement Postgres receives stays short:
 * pg_stat_activity keeps only the first 1024 bytes of a query, which hid the lock waits of the
 * statements that embed this rule.
 */
export function bindingRule(profileRevision: number | Prisma.Sql): Prisma.Sql {
  return Prisma.sql`m."decidedAt" IS NOT NULL
            AND m."decidedOnRevision" = ${profileRevision}
            AND (m."decisionVersion" IS NULL OR m."decisionVersion" >= ${PIPELINE_DECISION_VERSION})
            AND NOT (
              m."verdictCode" = 'INSUFFICIENT_EVIDENCE'
              AND length(COALESCE(j.description, '')) >= ${MIN_DESCRIPTION_CHARS}
            )`;
}

/**
 * Candidate selection: job `j` already has a binding decision for this user and resume version.
 * Used by reconcileForUser (the evaluation belt), matchNewJobs (the incremental path) and
 * generateForUser's similarJobs. B18: until 2026-11-24 matchNewJobs had no such exclusion and
 * re-judged decided, alerted matches; B18b (2026-11-25): neither had generateForUser.
 *
 * `profileRevision` is the revision the run read together with the profile it scores with. If the
 * profile changes after that, the run's writes are refused at write time (match-writes.ts).
 * Expects the query to alias the job table as `j`.
 */
export function bindingDecisionExists(input: {
  userId: string;
  resumeVersionId: string;
  profileRevision: number;
}): Prisma.Sql {
  const { userId, resumeVersionId, profileRevision } = input;
  return Prisma.sql`EXISTS (
          SELECT 1 FROM job_matches m
          WHERE m."jobId" = j.id AND m."userId" = ${userId}
            AND m."resumeVersionId" = ${resumeVersionId}
            AND ${bindingRule(profileRevision)}
        )`;
}

/**
 * Write-time guard: the job_matches row aliased `m` (an UPDATE target, the existing row of an
 * INSERT ... ON CONFLICT, or a row being read FOR UPDATE) does NOT hold a binding decision at
 * `profileRevision`. Always true or false: NOT EXISTS never yields NULL.
 */
export function rowIsNotBinding(profileRevision: number): Prisma.Sql {
  return Prisma.sql`NOT EXISTS (
          SELECT 1 FROM jobs j
          WHERE j.id = m."jobId"
            AND ${bindingRule(profileRevision)}
        )`;
}
