import { NotificationType, Prisma, PrismaClient } from '@prisma/client';
import {
  isStale,
  parseDelivery,
  queued,
  type DeliveryRead,
  type DeliveryState,
  type DeliveryStatus,
} from './alert-delivery';
import { lockAlert } from './alert-lock';
import { BRIEF_KIND } from './brief-delivery';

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

/** D2: a correction not sent within this long after it was created ends FAILED `expired`. */
export const CORRECTION_WINDOW_MS = 48 * 3_600_000;

/**
 * Test seams. Never set in production. Each runs at one named point, so a test can force a
 * failure there or hold that point open.
 *   afterWrite      S1: inside the decision transaction, after the correction and its
 *                   coverage are written (K1, K20).
 *   afterClaimRead  S2: inside the send pass's transaction, under the per-alert lock, after
 *                   the correction, the match and the covered alert rows are read (K22, K30).
 *   beforeRelease   S2: between a FAILED write and the coverage release, in the same
 *                   transaction: before the send (5.2) or after it (the outcome write) (K7).
 *   beforeSend      S2: after the claim commits SENDING, before the Telegram call (K7, K23).
 *   beforeOutcome   S2: after the Telegram call, before the outcome write (K7).
 *   inOutcomeWrite  S2: inside each attempt of the outcome write, under the lock (K7).
 *                   beforeRelease, beforeSend, beforeOutcome and inOutcomeWrite also run for a
 *                   summary (S3), with the summary's id.
 *   formingLocked   S3: inside a forming transaction, right after the per-user lock (K40).
 *   beforeAbsorb    S3: inside a forming transaction, after a correction is judged and before
 *                   the compare-and-set that absorbs it (K15).
 *   inForming       S3: inside a forming transaction, after the summary is created and every
 *                   coverage row transferred, before the commit (K15).
 *   afterSummaryClaimRead  S3: inside a summary's claim, after every read and before any write
 *                   (K40).
 *   beforeAlertClaim       S4: between maybeNotifyMatch()'s read of the match and claim() (K9,
 *                   K16a).
 *   afterAlertDecision     S4: inside claim(), right after the F-a/F-c statement (K16d).
 *   beforeJudgementRead    S4: right before the A7 statement in readJudgement() (K53).
 *   afterJudgementRead     S4: right after the A7 statement in readJudgement() (K53).
 *   beforeSummaryWrite     S4: inside a forming transaction, with the payload about to be
 *                   written, before forming checks it with parseSummary() (K52).
 */
export const correctionTestHooks: {
  afterWrite?: (correctionId: string) => Promise<void>;
  afterClaimRead?: (correctionId: string) => Promise<void>;
  beforeRelease?: (correctionId: string) => Promise<void>;
  beforeSend?: (correctionId: string) => Promise<void>;
  beforeOutcome?: (correctionId: string) => Promise<void>;
  inOutcomeWrite?: (correctionId: string) => Promise<void>;
  formingLocked?: (userId: string) => Promise<void>;
  beforeAbsorb?: (correctionId: string) => Promise<void>;
  inForming?: (summaryId: string) => Promise<void>;
  afterSummaryClaimRead?: (summaryId: string) => Promise<void>;
  beforeAlertClaim?: (matchId: string) => Promise<void>;
  afterAlertDecision?: (matchId: string) => Promise<void>;
  beforeJudgementRead?: (matchId: string) => Promise<void>;
  afterJudgementRead?: (matchId: string) => Promise<void>;
  beforeSummaryWrite?: (payload: { items: unknown[] }) => Promise<void>;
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

/*
 * Slice S2: sending (design revision 7.1, approved 27 Nov 2026, 5.2). The send pass itself is
 * NotificationsService.sendDueCorrections(); the decision it applies is here, with no database
 * access, so each row of 5.2's table can be tested on its own.
 */

export type CorrectionWording = 'plain' | 'if-you-saw';

/** What a covered alert row's delivery record means for the send pass. */
export type CoveredRowKind =
  /** SENT, or a row from before delivery records existed (it reads as SENT). */
  | 'arrived'
  /** UNKNOWN, or a record that cannot be read (S1 review: an unreadable record is UNKNOWN). */
  | 'maybe'
  /** SENDING for less than 5 minutes: its send may still be in flight. */
  | 'in-flight'
  /** SENDING for more than 5 minutes: a dead send, to be marked UNKNOWN (A1). */
  | 'dead'
  /** QUEUED, RETRY or FAILED: it never arrived. */
  | 'never-arrived';

export function classifyCoveredRow(
  read: DeliveryRead,
  now: Date,
): CoveredRowKind {
  if (!read.ok) return 'maybe';
  switch (read.state.status) {
    case 'SENT':
      return 'arrived';
    case 'UNKNOWN':
      return 'maybe';
    case 'SENDING':
      return isStale(read.state, now) ? 'dead' : 'in-flight';
    case 'QUEUED':
    case 'RETRY':
    case 'FAILED':
      return 'never-arrived';
  }
}

/** The verdicts a correction can be sent for: anything but APPLY that the text can name. */
const CORRECTABLE_VERDICTS: readonly string[] = [
  'CONSIDER',
  'SKIP',
  'NEEDS_REVIEW',
];

export interface CorrectionFacts {
  /** The match's current verdict; undefined when the match row no longer exists. */
  verdict: string | null | undefined;
  /** Every alert row this correction covers. */
  rows: { alertRowId: string; kind: CoveredRowKind }[];
  /** When the correction was created (the 48 h window counts from here). */
  createdAt: Date;
  now: Date;
  /** The user has an application for the job past SAVED (C6). */
  actedOn: boolean;
  /** Telegram is configured (A4). */
  configured: boolean;
  /** Why sending is held (a configuration refusal), or null. */
  held: string | null;
  /**
   * S4, A7 (plan r4, D-S4-1 (ii)): the match's resume version is no longer the active one, and
   * the active version's match for the same job is APPLY. Read in one statement (4.2).
   */
  supersededByActiveVersion?: boolean;
}

export type CorrectionOutcome =
  /** FAILED with this reason; every coverage row of the correction is released. */
  | { kind: 'fail'; reason: string }
  /** Nothing is written to the correction. */
  | { kind: 'wait'; reason: string }
  /** Recorded SENT in-app (no channel), or claimed and sent. */
  | { kind: 'in-app' | 'send'; wording: CorrectionWording };

export interface CorrectionPlan {
  /** Covered alert rows to mark UNKNOWN first (A1). If one of those writes fails, wait. */
  settle: string[];
  /** Covered alert rows whose coverage is released first: they never arrived. */
  release: string[];
  outcome: CorrectionOutcome;
}

/**
 * 5.2's checks, in the design's order; the first that applies decides. The plan assumes each
 * settlement in `settle` succeeds; the caller waits instead if one does not.
 */
export function planCorrection(f: CorrectionFacts): CorrectionPlan {
  const only = (outcome: CorrectionOutcome): CorrectionPlan => ({
    settle: [],
    release: [],
    outcome,
  });
  if (f.verdict === undefined)
    return only({ kind: 'fail', reason: 'match no longer exists' });
  if (f.verdict === 'APPLY')
    return only({ kind: 'fail', reason: 'superseded: APPLY again' });
  // A7: a newer resume version's recommendation for the same job is APPLY, so a correction
  // about the old version would contradict it.
  if (f.supersededByActiveVersion)
    return only({ kind: 'fail', reason: 'superseded by the active version' });
  // A8: no code writes a null verdict. An unrecognised one is treated the same way: the
  // correction never sends a message it cannot word truthfully.
  if (f.verdict === null || !CORRECTABLE_VERDICTS.includes(f.verdict))
    return only({ kind: 'fail', reason: 'match has no verdict' });
  if (f.rows.some((r) => r.kind === 'in-flight'))
    return only({
      kind: 'wait',
      reason: 'a covered alert is still being sent',
    });

  const ids = (kind: CoveredRowKind) =>
    f.rows.filter((r) => r.kind === kind).map((r) => r.alertRowId);
  const settle = ids('dead');
  const release = ids('never-arrived');
  const left = f.rows.filter((r) => r.kind !== 'never-arrived');
  const then = (outcome: CorrectionOutcome): CorrectionPlan => ({
    settle,
    release,
    outcome,
  });

  if (left.length === 0)
    return then({ kind: 'fail', reason: 'alert never arrived' });
  if (f.now.getTime() - f.createdAt.getTime() > CORRECTION_WINDOW_MS)
    return then({ kind: 'fail', reason: 'expired' });
  if (f.actedOn) return then({ kind: 'fail', reason: 'already acted on' });
  if (f.configured && f.held)
    return then({ kind: 'wait', reason: `sending is held: ${f.held}` });
  // A dead send counts as UNKNOWN once settled.
  const wording: CorrectionWording = left.some((r) => r.kind === 'arrived')
    ? 'plain'
    : 'if-you-saw';
  return then({ kind: f.configured ? 'send' : 'in-app', wording });
}

/*
 * Slice S3: summaries (design revision 7.2, approved 2 Dec 2026, 5.5). The pass itself is in
 * NotificationsService; the limits, the record check and the forming decision are here.
 */

/** A summary replaces the individual corrections when more than this many can be sent (D4). */
export const SUMMARY_ABOVE = 3;
/** At most this many corrections are absorbed into one summary (B4). */
export const SUMMARY_MAX_ITEMS = 20;
/** At most this many users' groups are formed per pass (B4). */
export const SUMMARY_USERS_PER_PASS = 20;

/** One absorbed correction, as the summary records it when formed (B7). */
export interface SummaryItem {
  correctionId: string;
  correctsMatchId: string;
  jobId: string;
  /** The alert rows it covered when absorbed. The coverage table is authoritative. */
  alertRowIds: string[];
  /** The correction's `createdAt` (ISO): the 48 h window is per item (B5). */
  createdAt: string;
}

export type SummaryRead =
  { ok: true; items: SummaryItem[] } | { ok: false; problem: string };

/**
 * S4 (plan r4, 4.3): the id formats the writers produce. A notification id (a correction, an
 * alert row) is always a Prisma cuid. A job id or a match id is a cuid or the lowercase UUID v4
 * that randomUUID() produces: jobs are inserted with it since July, and matches since the
 * write-time guard. Nothing is coerced, trimmed or case-folded.
 */
const CUID = /^c[a-z0-9]{24}$/;
const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const isCuid = (v: string) => CUID.test(v);
const isCuidOrUuid = (v: string) => CUID.test(v) || UUID_V4.test(v);

/**
 * A summary's item list, checked item by item, then as a whole (S4): an id in the wrong format,
 * or the same correction, match or alert row twice, makes the summary malformed. A malformed
 * summary is never sent and never written (K43, K49). The problem names item positions only.
 */
export function parseSummary(payload: unknown): SummaryRead {
  const items =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as { items?: unknown }).items
      : undefined;
  if (!Array.isArray(items) || items.length === 0)
    return { ok: false, problem: 'no item list' };
  if (items.length > SUMMARY_MAX_ITEMS)
    return {
      ok: false,
      problem: `${items.length} items, more than ${SUMMARY_MAX_ITEMS}`,
    };
  const text = (v: unknown): v is string => typeof v === 'string' && v !== '';
  const out: SummaryItem[] = [];
  for (const [i, raw] of items.entries()) {
    const item = (
      raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    ) as Record<string, unknown>;
    const ids = item.alertRowIds;
    const created = item.createdAt;
    if (
      !text(item.correctionId) ||
      !text(item.correctsMatchId) ||
      !text(item.jobId) ||
      !Array.isArray(ids) ||
      ids.length === 0 ||
      !ids.every(text) ||
      !text(created) ||
      Number.isNaN(Date.parse(created)) ||
      new Date(created).toISOString() !== created
    )
      return { ok: false, problem: `item ${i} is malformed` };
    if (!isCuid(item.correctionId))
      return { ok: false, problem: `item ${i} has a malformed correctionId` };
    if (!isCuidOrUuid(item.correctsMatchId))
      return {
        ok: false,
        problem: `item ${i} has a malformed correctsMatchId`,
      };
    if (!isCuidOrUuid(item.jobId))
      return { ok: false, problem: `item ${i} has a malformed jobId` };
    if (!ids.every(isCuid))
      return { ok: false, problem: `item ${i} has a malformed alert row id` };
    if (new Set(ids).size !== ids.length)
      return { ok: false, problem: `item ${i} lists an alert row twice` };
    out.push({
      correctionId: item.correctionId,
      correctsMatchId: item.correctsMatchId,
      jobId: item.jobId,
      alertRowIds: ids,
      createdAt: created,
    });
  }
  const twice = (
    key: (item: SummaryItem) => string[],
    what: string,
  ): string | null => {
    const first = new Map<string, number>();
    for (const [i, item] of out.entries())
      for (const k of key(item)) {
        const j = first.get(k);
        if (j !== undefined) return `${what} in items ${j} and ${i}`;
        first.set(k, i);
      }
    return null;
  };
  const problem =
    twice((it) => [it.correctionId], 'duplicate correctionId') ??
    twice((it) => [it.correctsMatchId], 'duplicate correctsMatchId') ??
    twice((it) => it.alertRowIds, 'the same alert row');
  if (problem) return { ok: false, problem };
  return { ok: true, items: out };
}

/**
 * B1: what forming does with one user's due corrections, once each is judged by 5.2's checks.
 * Only the corrections that pass the checks are counted, and if one waits on an alert in
 * flight, the whole group waits one pass.
 */
export function planSummary(group: {
  waits: boolean;
  sendable: number;
}): 'wait' | 'form' | 'none' {
  if (group.waits) return 'wait';
  return group.sendable > SUMMARY_ABOVE ? 'form' : 'none';
}

/**
 * G4: the admin health figure "notifications in the last 24 h" counts ordinary notification
 * activity only, so corrections and summaries are left out, and so are the daily brief's
 * delivery records (DAILY_DIGEST rows of kind BRIEF_KIND, brief-delivery.ts). Written in SQL
 * so that rows with no `kind` (every alert) are counted: `payload->>'kind'` is NULL for them,
 * and a plain NOT IN would drop them. The same COALESCE keeps a DAILY_DIGEST row with no kind
 * counted, as NOT_BRIEF_RECORD does.
 */
export async function countOrdinaryNotificationsSince(
  db: Pick<PrismaClient, '$queryRaw'>,
  since: Date,
): Promise<number> {
  const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM notifications
    WHERE "createdAt" AT TIME ZONE 'UTC' >= ${since}
      AND COALESCE(payload->>'kind', '') NOT IN (${CORRECTION_KIND}, ${CORRECTION_SUMMARY_KIND})
      AND NOT ("type" = 'DAILY_DIGEST' AND COALESCE(payload->>'kind', '') = ${BRIEF_KIND})`;
  return Number(n);
}
