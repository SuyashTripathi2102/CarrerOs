import type { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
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
  },
): Promise<WriteOutcome> {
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
            "scoredOnRevision"
          ) VALUES (
            ${randomUUID()}, ${input.userId}, ${input.jobId}, ${input.resumeVersionId},
            ${input.overallScore}, ${input.technicalScore}, ${input.experienceScore},
            ${input.missingSkills}::text[], ${input.reasoning},
            ${cur}
          )
          ON CONFLICT ("userId", "jobId", "resumeVersionId") DO UPDATE SET
            "overallScore" = EXCLUDED."overallScore",
            "technicalScore" = EXCLUDED."technicalScore",
            "experienceScore" = EXCLUDED."experienceScore",
            "missingSkills" = EXCLUDED."missingSkills",
            reasoning = EXCLUDED.reasoning,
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
 * Store one gate outcome (SKIP or NEEDS_REVIEW) as a decision. Gate decisions read the confirmed
 * skills and years, so they carry the profile revision too. They are not made from scores:
 * scoredOnRevision is cleared, so a rescore can never re-decide them from placeholder zeros or from
 * scores left over from an earlier evaluation.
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
        // No personalized scoring happened — the gate decided before any LLM call. Zero is "not
        // scored", not "scored badly"; verdictCode carries the real explanation.
        const rows = await tx.$queryRaw<{ id: string }[]>`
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
          ON CONFLICT ("userId", "jobId", "resumeVersionId") DO UPDATE SET
            verdict = EXCLUDED.verdict,
            "verdictCode" = EXCLUDED."verdictCode",
            "verdictReason" = EXCLUDED."verdictReason",
            "decidedAt" = EXCLUDED."decidedAt",
            "decisionVersion" = EXCLUDED."decisionVersion",
            "decidedOnRevision" = EXCLUDED."decidedOnRevision",
            "scoredOnRevision" = NULL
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
