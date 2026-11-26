import { NotificationType, Prisma, PrismaClient } from '@prisma/client';
import {
  parseDelivery,
  queued,
  type DeliveryState,
  type DeliveryStatus,
} from './alert-delivery';
import { lockAlert } from './alert-lock';

/**
 * Option 2 (design revision 6, approved 26 Nov 2026): correcting an APPLY alert that no longer
 * holds. Slice S1: recording the correction, in the same transaction as the verdict change.
 *
 * Both decision paths call recordCorrectionIfOwed() after writing a verdict, while holding
 * resume_versions FOR SHARE and the match row FOR UPDATE (5.1):
 *   - decideMatch (opportunity.service), cause 'evaluation' or 'rescore';
 *   - writeGateDecision (match-writes), cause 'gate'.
 *
 * It writes only when the verdict changes from APPLY to anything else (5.1c):
 *   1. it takes the per-alert lock (the third lock in the fixed order);
 *   2. it reads ALL alert rows of the match, with their delivery status and whether each is
 *      already covered;
 *   3. its candidates are the rows that may have reached the user (SENT, UNKNOWN or SENDING)
 *      and are not covered. A row written before delivery records existed reads as SENT. A row
 *      whose delivery record cannot be read counts as UNKNOWN: nothing shows it failed, so it
 *      may have arrived (reviewer decision, 26 Nov). QUEUED, RETRY and FAILED never arrived;
 *   4. if there are any, it writes one correction (delivery QUEUED, first send after the
 *      settle delay) and one coverage row per candidate.
 * The verdict, the correction and its coverage commit together, or not at all (C4).
 *
 * A correction has no payload.matchId: every alert query finds "the alert row" by it, so the
 * alert code never sees corrections (K11). It has no text and no buttons: the text is built
 * when it is claimed for sending (5.2, slice S2).
 */

export type CorrectionCause = 'evaluation' | 'rescore' | 'gate';

export const CORRECTION_KIND = 'alert-correction';
export const CORRECTION_SUMMARY_KIND = 'alert-correction-summary';

/** D2: the first send waits this long, so a verdict that returns to APPLY is never announced. */
export const SETTLE_DELAY_MS = 30 * 60_000;

/** C1: the delivery statuses of an alert row that may have reached the user. */
const MAY_HAVE_REACHED: readonly DeliveryStatus[] = [
  'SENT',
  'UNKNOWN',
  'SENDING',
];

/**
 * Test seam: runs inside the transaction, after the correction and its coverage are written.
 * Never set in production. Tests use it to force a failure there (K1, K20).
 */
export const correctionTestHooks: {
  afterWrite?: (correctionId: string) => Promise<void>;
} = {};

export interface CorrectionInput {
  userId: string;
  jobId: string;
  matchId: string;
  /** The verdict the locked row held before this write (null: no verdict, or no row). */
  oldVerdict: string | null;
  /** The verdict this write stores. */
  newVerdict: string;
  code: string | null;
  reason: string | null;
  cause: CorrectionCause;
}

/** The correction's id when one was written, null otherwise. */
export async function recordCorrectionIfOwed(
  tx: Prisma.TransactionClient,
  input: CorrectionInput,
  now: Date = new Date(),
): Promise<string | null> {
  if (input.oldVerdict !== 'APPLY' || input.newVerdict === 'APPLY') return null;

  await lockAlert(tx, input.matchId);
  const alertRows = await tx.notification.findMany({
    where: {
      userId: input.userId,
      payload: { path: ['matchId'], equals: input.matchId },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      payload: true,
      coveredBy: { select: { alertRowId: true } },
    },
  });
  const candidates = alertRows
    .filter((row) => {
      if (row.coveredBy) return false;
      const read = parseDelivery(row.payload);
      // Unreadable: treated as UNKNOWN, a possibly delivered alert.
      if (!read.ok) return true;
      return MAY_HAVE_REACHED.includes(read.state.status);
    })
    .map((row) => row.id);
  if (candidates.length === 0) return null;

  const delivery: DeliveryState = {
    ...queued(now),
    nextAttemptAt: new Date(now.getTime() + SETTLE_DELAY_MS).toISOString(),
  };
  const correction = await tx.notification.create({
    data: {
      userId: input.userId,
      type: NotificationType.NEW_MATCHES,
      payload: {
        kind: CORRECTION_KIND,
        correctsMatchId: input.matchId,
        jobId: input.jobId,
        // Informational; the coverage table is authoritative.
        coversAlertRowIds: candidates,
        fromVerdict: 'APPLY',
        // Why the correction exists; never sent as such (the text is built at claim time).
        createdFor: {
          verdict: input.newVerdict,
          code: input.code,
          reason: input.reason,
        },
        cause: input.cause,
        delivery,
      } as unknown as Prisma.InputJsonValue,
    },
    select: { id: true },
  });
  await tx.alertCorrectionCoverage.createMany({
    data: candidates.map((alertRowId) => ({
      alertRowId,
      messageRowId: correction.id,
    })),
  });
  if (correctionTestHooks.afterWrite)
    await correctionTestHooks.afterWrite(correction.id);
  return correction.id;
}

/**
 * G4: the admin health figure "notifications in the last 24 h" counts ordinary notification
 * activity only, so corrections and summaries are left out. Written in SQL so that rows with
 * no `kind` (every alert) are counted: `payload->>'kind'` is NULL for them, and a plain
 * NOT IN would drop them.
 */
export async function countOrdinaryNotificationsSince(
  db: Pick<PrismaClient, '$queryRaw'>,
  since: Date,
): Promise<number> {
  const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM notifications
    WHERE "createdAt" AT TIME ZONE 'UTC' >= ${since}
      AND COALESCE(payload->>'kind', '') NOT IN (${CORRECTION_KIND}, ${CORRECTION_SUMMARY_KIND})`;
  return Number(n);
}
