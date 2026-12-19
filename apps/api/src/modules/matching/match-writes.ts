import type { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { recordCorrectionIfOwed } from '../notifications/alert-corrections';
import type { RequirementCheck } from '../notifications/decision';
import { rowIsNotBinding } from './binding-decision.sql';
import { PIPELINE_DECISION_VERSION } from './pipeline-version';

/**
 * The write-time guard for match decisions (B18 follow-up, design revision 6).
 *
 * Candidate selection skips jobs that already have a binding decision, but selection happens
 * minutes before the writes (a tick scores every batch, then decides). Two paths could select the
 * same undecided job and both write, the later write winning: an APPLY announced on Telegram could
 * be overwritten by a second judgement nobody was told about. And a run that read the profile before
 * a save could store its result as binding for the new profile.
 *
 * So every write here re-checks, inside one short transaction, with the database ordering it:
 *   1. the REVISION GATE: lock the resume version FOR SHARE and require the revision the run started
 *      on. A profile save (an UPDATE) waits for in-flight writes and they wait for it; a write that
 *      started on an older revision is refused (STALE_PROFILE);
 *   2. the row is written only while it is not binding (rowIsNotBinding), atomically with the write.
 *
 * Lock order, everywhere: resume_versions (FOR SHARE) → job_matches (row lock). Nothing is held
 * across an LLM or Telegram call: each write is its own transaction, one job each.
 */

/** Where a write came from, for the discard log. */
export type WritePath = 'reconcile' | 'incremental' | 'generate' | 'rescore';
export type WriteStage = 'score' | 'gate' | 'decision';
export type DiscardReason =
  | 'ALREADY_DECIDED' // another path decided this job first; its decision stands
  | 'STALE_PROFILE' // the profile changed after this run read it
  | 'SCORES_STALE' // the stored scores are not from the current profile revision
  | 'TX_FAILED'; // the transaction failed or timed out; nothing was written

export type WriteOutcome =
  | { written: true; id: string }
  | {
      written: false;
      reason: DiscardReason;
      current: number | null;
      error?: string;
    };

export const WRITE_TX_TIMEOUT_MS = 5_000;

type Db = Pick<PrismaClient, '$transaction'>;

/**
 * The revision gate. Returns the version's current profileRevision, holding a FOR SHARE lock on the
 * row until the transaction ends (FOR KEY SHARE would not conflict with the profile save's UPDATE).
 * null when the version no longer exists.
 */
export async function lockRevision(
  tx: Prisma.TransactionClient,
  resumeVersionId: string,
): Promise<number | null> {
  const rows = await tx.$queryRaw<{ rev: number }[]>`
    SELECT "profileRevision" AS rev FROM resume_versions WHERE id = ${resumeVersionId} FOR SHARE`;
  return rows[0]?.rev ?? null;
}

function failed(err: unknown): WriteOutcome {
  return {
    written: false,
    reason: 'TX_FAILED',
    current: null,
    error: err instanceof Error ? err.message.slice(0, 300) : String(err),
  };
}

/**
 * Store one job's LLM scores. The existing row is overwritten only while it holds no binding
 * decision; scoredOnRevision records the profile revision the scores were computed from.
 * requirementCheck (C3a) is written with the scores, under the same guard. Scoring always passes
 * one; without it the row stores NULL, the mark of a score from before C3a.
 */
export async function writeScores(
  db: Db,
  input: {
    userId: string;
    jobId: string;
    resumeVersionId: string;
    profileRevision: number;
    overallScore: number;
    technicalScore: number;
    experienceScore: number;
    missingSkills: string[];
    reasoning: string | null;
    requirementCheck?: RequirementCheck;
  },
): Promise<WriteOutcome> {
  const check = input.requirementCheck
    ? JSON.stringify(input.requirementCheck)
    : null;
  try {
    return await db.$transaction(
      async (tx): Promise<WriteOutcome> => {
        const cur = await lockRevision(tx, input.resumeVersionId);
        if (cur !== input.profileRevision)
          return { written: false, reason: 'STALE_PROFILE', current: cur };
        const rows = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO job_matches AS m (
            id, "userId", "jobId", "resumeVersionId",
            "overallScore", "technicalScore", "experienceScore", "missingSkills", reasoning,
            "requirementCheck", "scoredOnRevision"
          ) VALUES (
            ${randomUUID()}, ${input.userId}, ${input.jobId}, ${input.resumeVersionId},
            ${input.overallScore}, ${input.technicalScore}, ${input.experienceScore},
            ${input.missingSkills}::text[], ${input.reasoning},
            ${check}::jsonb, ${cur}
          )
          ON CONFLICT ("userId", "jobId", "resumeVersionId") DO UPDATE SET
            "overallScore" = EXCLUDED."overallScore",
            "technicalScore" = EXCLUDED."technicalScore",
            "experienceScore" = EXCLUDED."experienceScore",
            "missingSkills" = EXCLUDED."missingSkills",
            reasoning = EXCLUDED.reasoning,
            "requirementCheck" = EXCLUDED."requirementCheck",
            "scoredOnRevision" = EXCLUDED."scoredOnRevision"
          WHERE ${rowIsNotBinding(cur)}
          RETURNING m.id`;
        return rows.length
          ? { written: true, id: rows[0].id }
          : { written: false, reason: 'ALREADY_DECIDED', current: cur };
      },
      { timeout: WRITE_TX_TIMEOUT_MS },
    );
  } catch (err) {
    return failed(err);
  }
}

/**
 * Test seam: runs inside writeGateDecision's transaction, after step 1 found no row and before
 * the insert of step 3. Never set in production. K20 uses it to create the row from a second
 * connection in that window.
 */
export const gateWriteTestHooks: { afterEmptyRead?: () => Promise<void> } = {};

/**
 * Store one gate outcome (SKIP or NEEDS_REVIEW) as a decision. Gate decisions read the confirmed
 * skills and years, so they carry the profile revision too. They are not made from scores:
 * scoredOnRevision is cleared, so a rescore can never re-decide them from placeholder zeros or from
 * scores left over from an earlier evaluation.
 *
 * Option 2 (design revision 6, 5.1b): a gate write can turn an alerted APPLY into SKIP or
 * NEEDS_REVIEW, so it must know the verdict it replaces. One upsert cannot report that
 * (RETURNING sees only the new row), so the write is split, inside this one transaction:
 *   1. read and lock the row: SELECT … FOR UPDATE. If another transaction holds it, this waits
 *      and then reads the committed version;
 *   2. a row exists: binding → nothing written (ALREADY_DECIDED); otherwise UPDATE it, under
 *      that lock, with rowIsNotBinding kept as a second guard. `old` is its verdict;
 *   3. no row: INSERT … ON CONFLICT DO NOTHING. Nothing returned means another transaction
 *      created the row after step 1: nothing is written (ALREADY_DECIDED), and the next tick
 *      judges the job again. A row this write did not read is never overwritten.
 * Then the correction hook runs (cause 'gate'). Lock order: resume_versions, the match row,
 * then the alert lock (taken only for APPLY → non-APPLY).
 */
export async function writeGateDecision(
  db: Db,
  input: {
    userId: string;
    jobId: string;
    resumeVersionId: string;
    profileRevision: number;
    verdict: 'SKIP' | 'NEEDS_REVIEW';
    code: string;
    reason: string;
    decidedAt: Date;
  },
): Promise<WriteOutcome> {
  try {
    return await db.$transaction(
      async (tx): Promise<WriteOutcome> => {
        const cur = await lockRevision(tx, input.resumeVersionId);
        if (cur !== input.profileRevision)
          return { written: false, reason: 'STALE_PROFILE', current: cur };
        const alreadyDecided = {
          written: false,
          reason: 'ALREADY_DECIDED',
          current: cur,
        } as const;

        // Step 1: read and lock the row.
        const [row] = await tx.$queryRaw<
          { id: string; verdict: string | null; notBinding: boolean }[]
        >`
          SELECT m.id, m.verdict, ${rowIsNotBinding(cur)} AS "notBinding"
          FROM job_matches m
          WHERE m."userId" = ${input.userId} AND m."jobId" = ${input.jobId}
            AND m."resumeVersionId" = ${input.resumeVersionId}
          FOR UPDATE OF m`;

        if (row) {
          // Step 2: the row is locked until COMMIT.
          if (!row.notBinding) return alreadyDecided;
          const updated = await tx.$queryRaw<{ id: string }[]>`
            UPDATE job_matches AS m SET
              verdict = ${input.verdict},
              "verdictCode" = ${input.code},
              "verdictReason" = ${input.reason},
              "decidedAt" = ${input.decidedAt},
              "decisionVersion" = ${PIPELINE_DECISION_VERSION},
              "decidedOnRevision" = ${cur},
              "scoredOnRevision" = NULL
            WHERE m.id = ${row.id} AND ${rowIsNotBinding(cur)}
            RETURNING m.id`;
          if (updated.length === 0) return alreadyDecided; // the second guard; unreachable under the lock
          await recordCorrectionIfOwed(tx, {
            userId: input.userId,
            jobId: input.jobId,
            matchId: row.id,
            oldVerdict: row.verdict,
            newVerdict: input.verdict,
            code: input.code,
            reason: input.reason,
            cause: 'gate',
          });
          return { written: true, id: row.id };
        }

        // Step 3: no row. A new row has no earlier alert, so no correction is possible.
        if (gateWriteTestHooks.afterEmptyRead)
          await gateWriteTestHooks.afterEmptyRead();
        // No personalized scoring happened — the gate decided before any LLM call. Zero is "not
        // scored", not "scored badly"; verdictCode carries the real explanation.
        const inserted = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO job_matches AS m (
            id, "userId", "jobId", "resumeVersionId",
            "overallScore", "technicalScore", "experienceScore",
            verdict, "verdictCode", "verdictReason", "decidedAt", "decisionVersion",
            "decidedOnRevision", "scoredOnRevision"
          ) VALUES (
            ${randomUUID()}, ${input.userId}, ${input.jobId}, ${input.resumeVersionId},
            0, 0, 0,
            ${input.verdict}, ${input.code}, ${input.reason}, ${input.decidedAt}, ${PIPELINE_DECISION_VERSION},
            ${cur}, NULL
          )
          ON CONFLICT ("userId", "jobId", "resumeVersionId") DO NOTHING
          RETURNING m.id`;
        return inserted.length
          ? { written: true, id: inserted[0].id }
          : alreadyDecided;
      },
      { timeout: WRITE_TX_TIMEOUT_MS },
    );
  } catch (err) {
    return failed(err);
  }
}

/**
 * One structured line per discarded write. Ids only: no titles or company names, because logs get
 * quoted in reviews. These lines are what decides later whether overlap is common enough to justify
 * claims (design G3).
 */
export function logDiscard(
  logger: Pick<Logger, 'log'>,
  d: {
    path: WritePath;
    stage: WriteStage;
    reason: DiscardReason;
    userId: string;
    resumeVersionId: string;
    jobId: string;
    mine: number;
    current: number | null;
    error?: string;
  },
): void {
  logger.log(
    `match write discarded: path=${d.path} stage=${d.stage} reason=${d.reason} ` +
      `user=${d.userId} version=${d.resumeVersionId} job=${d.jobId} rev=${d.mine}/${d.current ?? 'none'}` +
      (d.error ? ` error=${d.error}` : ''),
  );
}

/** Discard counts by `stage:reason`, for the run report. */
export type DiscardCounts = Record<string, number>;

export function countDiscard(
  counts: DiscardCounts,
  stage: WriteStage,
  reason: DiscardReason,
): void {
  const key = `${stage}:${reason}`;
  counts[key] = (counts[key] ?? 0) + 1;
}
