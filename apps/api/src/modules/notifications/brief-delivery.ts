import { NotificationType, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';

/**
 * The durable delivery record of one user's scheduled brief for one IST day.
 *
 * GUARANTEE: at most one brief per user per IST day, across API restarts and
 * across API instances. A brief can be LOST, never DUPLICATED. If the process
 * stops after Telegram accepted the message but before SENT is recorded, the
 * record stays SENDING, and no later attempt that day sends again: whether it
 * arrived cannot be known, and a second copy is the failure this prevents.
 * (Exactly-once is not achievable here: Telegram's sendMessage has no
 * idempotency key, so the gap between "accepted" and "recorded" stays open.)
 *
 * The record replaces an in-memory guard that a process restart erased: a
 * brief delivered just before a restart, whose job BullMQ then retried, went
 * out twice. It lives on a notification row of type DAILY_DIGEST (no schema
 * change), payload { kind: 'daily-brief', day, status, token, claimedAt,
 * updatedAt, attempts }.
 *
 *   PENDING  claimed, nothing sent yet (written before the brief is composed).
 *            A fresh claim belongs to a live attempt; a stale one (older than
 *            PENDING_STALE_MS) was probably left by a process that stopped
 *            before sending, so it may be claimed again. Taking over a claim is
 *            safe even if its owner is alive: only the holder of the current
 *            token can move PENDING to SENDING, so the old owner never sends.
 *   SENDING  written just before the send: it may have arrived. Never resent.
 *   SENT     Telegram confirmed it.
 *   RETRY    certainly not delivered: nothing was sent (composing failed), or
 *            Telegram was not reached, rate-limited us, or answered 5xx.
 *   UNKNOWN  a send went out and its outcome is unknown. Never resent.
 *   FAILED   Telegram refused it (bot or chat misconfigured, message rejected),
 *            so it did not arrive. The job does not retry it (it would only
 *            fail again), but a later run that day may send it: no duplicate.
 *
 * A record that cannot be read (see resolveDayRecord) holds that day's brief:
 * it is never treated as "no record", never overwritten, and nothing is sent.
 * That covers a damaged payload on a row that still exists, with type
 * DAILY_DIGEST, for that day or made within the last 48 hours, as long as it
 * keeps either kind 'daily-brief' or the record's own fields (token,
 * claimedAt, attempts). It cannot cover a row that was deleted, whose type
 * was changed, or whose payload no longer looks like a record at all (say,
 * replaced by a string): nothing then shows a brief went out, so one may be
 * sent again.
 */
export type BriefDeliveryStatus =
  'PENDING' | 'SENDING' | 'SENT' | 'RETRY' | 'UNKNOWN' | 'FAILED';

export const BRIEF_KIND = 'daily-brief';
/**
 * A claim older than this, still PENDING, is treated as abandoned before any send. It bounds how
 * long a crash before the send delays the brief, not safety (see PENDING). Same as alerts' SENDING.
 */
export const PENDING_STALE_MS = 5 * 60_000;

export interface BriefRecord {
  kind: typeof BRIEF_KIND;
  day: string;
  status: BriefDeliveryStatus;
  token: string;
  claimedAt: string;
  updatedAt: string;
  attempts: number;
}

/** What a new attempt may do, given the day's record. */
export type ClaimDecision =
  'claim' | 'already-sent' | 'possibly-sent' | 'in-progress' | 'malformed';

export function claimDecision(
  record: Pick<BriefRecord, 'status' | 'claimedAt'> | null,
  now: Date,
): ClaimDecision {
  if (!record) return 'claim';
  switch (record.status) {
    case 'RETRY':
    case 'FAILED':
      return 'claim';
    case 'PENDING':
      return now.getTime() - Date.parse(record.claimedAt) > PENDING_STALE_MS
        ? 'claim'
        : 'in-progress';
    case 'SENT':
      return 'already-sent';
    case 'SENDING':
    case 'UNKNOWN':
      return 'possibly-sent';
    default: {
      // An unreadable status is treated as possibly delivered: never resend.
      return 'possibly-sent';
    }
  }
}

export type BriefClaim =
  | { claimed: true; recordId: string; token: string }
  | {
      claimed: false;
      reason: Exclude<ClaimDecision, 'claim'>;
      problem?: string;
    };

export type BriefOutcome = 'SENT' | 'RETRY' | 'UNKNOWN' | 'FAILED';

/** The record store: Postgres in production (PrismaBriefDeliveryStore); memory in unit tests. */
export interface BriefDeliveryStore {
  claim(userId: string, day: string, now: Date): Promise<BriefClaim>;
  /** PENDING -> SENDING for this claim; false if the claim was lost (do not send). */
  markSending(
    userId: string,
    day: string,
    token: string,
    now: Date,
  ): Promise<boolean>;
  settle(
    userId: string,
    day: string,
    token: string,
    outcome: BriefOutcome,
    now: Date,
  ): Promise<void>;
}

const STATUSES: readonly BriefDeliveryStatus[] = [
  'PENDING',
  'SENDING',
  'SENT',
  'RETRY',
  'UNKNOWN',
  'FAILED',
];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A real calendar day written YYYY-MM-DD: 2026-02-30 and 2026-99-99 are not. Compared field by
 * field because Date.parse rolls an impossible day over (2026-02-30 reads as 2 March). Built with
 * setUTCFullYear, not Date.UTC, which reads years 0-99 as 1900-1999.
 */
export function isRealDay(v: unknown): v is string {
  if (typeof v !== 'string' || !DAY.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const t = new Date(0);
  t.setUTCFullYear(y, m - 1, d);
  return (
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === m - 1 &&
    t.getUTCDate() === d
  );
}

/**
 * The record's own bookkeeping fields. No notification message carries all three, so a row that
 * has them is a brief record even if its `kind` was damaged.
 */
const RECORD_FIELDS = ['token', 'claimedAt', 'attempts'] as const;
const hasRecordFields = (p: Record<string, unknown>) =>
  RECORD_FIELDS.every((k) => k in p);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isTime = (v: unknown) =>
  typeof v === 'string' && !Number.isNaN(Date.parse(v));

/** Reads a stored payload as a brief record, checking every field. */
export function parseBriefRecord(
  payload: unknown,
): { ok: true; record: BriefRecord } | { ok: false; problem: string } {
  if (!isObject(payload)) return { ok: false, problem: 'not an object' };
  const p = payload;
  if (p.kind !== BRIEF_KIND) return { ok: false, problem: 'kind' };
  if (!isRealDay(p.day)) return { ok: false, problem: 'day' };
  if (!STATUSES.includes(p.status as BriefDeliveryStatus))
    return { ok: false, problem: 'status' };
  if (typeof p.token !== 'string' || p.token.length === 0)
    return { ok: false, problem: 'token' };
  if (!isTime(p.claimedAt)) return { ok: false, problem: 'claimedAt' };
  if (!isTime(p.updatedAt)) return { ok: false, problem: 'updatedAt' };
  if (!Number.isInteger(p.attempts) || (p.attempts as number) < 1)
    return { ok: false, problem: 'attempts' };
  return { ok: true, record: p as unknown as BriefRecord };
}

/** How far back a brief record whose day cannot be read still holds today's brief. */
export const UNREADABLE_DAY_WINDOW_MS = 48 * 3_600_000;

export interface StoredRow {
  id: string;
  payload: unknown;
  createdAt: Date;
}

export type DayRecord =
  | { kind: 'none' }
  | { kind: 'one'; id: string; record: BriefRecord }
  | { kind: 'malformed'; problem: string };

/**
 * The record of `day` among a user's DAILY_DIGEST rows, failing closed:
 * - a row for `day` that does not read as a full record holds the brief (never "no record",
 *   which would let a second claim, and a resend, through);
 * - so does a recent row (created within UNREADABLE_DAY_WINDOW_MS) whose day is not a real
 *   calendar day: it may be today's (today's record is always created today);
 * - so does a row with the record's own fields (RECORD_FIELDS) whose kind is not 'daily-brief',
 *   for `day` or recent with no real day: a record whose kind was damaged;
 * - so do two rows for one day, which the lock should make impossible.
 * Ignored: rows of another real day, even if otherwise malformed, and ordinary messages (a
 * DAILY_DIGEST row without kind 'daily-brief' and without the record's fields).
 *
 * "Recent" has no lower bound on age: a row whose createdAt is in the future (the clock was set
 * back after it was written) stays recent until the clock passes its createdAt plus
 * UNREADABLE_DAY_WINDOW_MS, so a damaged one holds the brief for longer. That fails closed: a
 * brief may be delayed or lost, never sent twice (follow-up F3, 24 Nov 2026).
 */
export function resolveDayRecord(
  rows: StoredRow[],
  day: string,
  wallNow: Date,
): DayRecord {
  const found: { id: string; record: BriefRecord }[] = [];
  for (const row of rows) {
    const p = row.payload;
    if (!isObject(p)) continue;
    const isBrief = p.kind === BRIEF_KIND;
    if (!isBrief && !hasRecordFields(p)) continue;
    const recent =
      wallNow.getTime() - row.createdAt.getTime() <= UNREADABLE_DAY_WINDOW_MS;
    const rowDay = isRealDay(p.day) ? p.day : null;
    if (rowDay !== null && rowDay !== day) continue;
    if (!isBrief) {
      if (rowDay === day || recent)
        return { kind: 'malformed', problem: `record ${row.id}: kind` };
      continue;
    }
    if (rowDay === null) {
      if (recent)
        return {
          kind: 'malformed',
          problem: `record ${row.id}: day unreadable`,
        };
      continue;
    }
    const read = parseBriefRecord(p);
    if (!read.ok)
      return {
        kind: 'malformed',
        problem: `record ${row.id}: ${read.problem}`,
      };
    found.push({ id: row.id, record: read.record });
  }
  if (found.length > 1)
    return { kind: 'malformed', problem: `${found.length} records for ${day}` };
  return found.length === 1 ? { kind: 'one', ...found[0] } : { kind: 'none' };
}

/**
 * Prisma filter for every notification except the brief's delivery records: DAILY_DIGEST rows
 * whose payload.kind is 'daily-brief'. Any other DAILY_DIGEST row stays visible, including one
 * with no `kind` or a non-object payload. The last branch is needed: in SQL, a missing kind makes
 * "kind = 'daily-brief'" NULL rather than false, so NOT(...) alone would hide those rows too
 * (checked on Postgres: without it, 3 of 7 such rows were hidden).
 */
export const NOT_BRIEF_RECORD: Prisma.NotificationWhereInput = {
  OR: [
    { type: { not: NotificationType.DAILY_DIGEST } },
    { NOT: { payload: { path: ['kind'], equals: BRIEF_KIND } } },
    { payload: { path: ['kind'], equals: Prisma.AnyNull } },
  ],
};

function claimedRecord(day: string, now: Date, attempts: number): BriefRecord {
  const at = now.toISOString();
  return {
    kind: BRIEF_KIND,
    day,
    status: 'PENDING',
    token: randomUUID(),
    claimedAt: at,
    updatedAt: at,
    attempts,
  };
}

type Tx = Prisma.TransactionClient;

/**
 * Postgres-backed store. Every read-decide-write runs in one transaction under
 * a transaction-scoped advisory lock keyed by (user, day), so two API instances
 * cannot both claim the same brief, and no write races another.
 */
export class PrismaBriefDeliveryStore implements BriefDeliveryStore {
  constructor(
    private readonly prisma: {
      $transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
    },
  ) {}

  private async locked<T>(
    userId: string,
    day: string,
    fn: (tx: Tx, current: DayRecord) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      const key = `careeros-brief:${userId}:${day}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      const wallNow = new Date();
      // DAILY_DIGEST rows for this day or made recently, whatever their kind, so that a record
      // with a damaged day or kind is still seen (resolveDayRecord decides).
      const rows = await tx.notification.findMany({
        where: {
          userId,
          type: NotificationType.DAILY_DIGEST,
          OR: [
            { payload: { path: ['day'], equals: day } },
            {
              createdAt: {
                gte: new Date(wallNow.getTime() - UNREADABLE_DAY_WINDOW_MS),
              },
            },
          ],
        },
        select: { id: true, payload: true, createdAt: true },
      });
      return fn(tx, resolveDayRecord(rows, day, wallNow));
    });
  }

  async claim(userId: string, day: string, now: Date): Promise<BriefClaim> {
    return this.locked(userId, day, async (tx, current) => {
      if (current.kind === 'malformed')
        return {
          claimed: false,
          reason: 'malformed',
          problem: current.problem,
        };
      const row = current.kind === 'one' ? current : null;
      const decision = claimDecision(row?.record ?? null, now);
      if (decision !== 'claim') return { claimed: false, reason: decision };
      const record = claimedRecord(day, now, (row?.record.attempts ?? 0) + 1);
      const payload = record as unknown as Prisma.InputJsonValue;
      const id = row
        ? (
            await tx.notification.update({
              where: { id: row.id },
              data: { payload },
              select: { id: true },
            })
          ).id
        : (
            await tx.notification.create({
              data: { userId, type: NotificationType.DAILY_DIGEST, payload },
              select: { id: true },
            })
          ).id;
      return { claimed: true, recordId: id, token: record.token };
    });
  }

  async markSending(
    userId: string,
    day: string,
    token: string,
    now: Date,
  ): Promise<boolean> {
    return this.locked(userId, day, async (tx, row) => {
      if (
        row.kind !== 'one' ||
        row.record.token !== token ||
        row.record.status !== 'PENDING'
      )
        return false;
      const payload = {
        ...row.record,
        status: 'SENDING',
        updatedAt: now.toISOString(),
      };
      await tx.notification.update({
        where: { id: row.id },
        data: { payload },
      });
      return true;
    });
  }

  async settle(
    userId: string,
    day: string,
    token: string,
    outcome: BriefOutcome,
    now: Date,
  ): Promise<void> {
    await this.locked(userId, day, async (tx, row) => {
      if (row.kind !== 'one' || row.record.token !== token) return;
      const payload = {
        ...row.record,
        status: outcome,
        updatedAt: now.toISOString(),
      };
      await tx.notification.update({
        where: { id: row.id },
        data: { payload },
      });
    });
  }
}

/**
 * In-memory store with the same rules (it resolves records with resolveDayRecord too), for unit
 * tests: "a restart" is a new service on the same store. `rows` holds raw payloads, so a test
 * can store a malformed one.
 */
export class MemoryBriefDeliveryStore implements BriefDeliveryStore {
  readonly rows: (StoredRow & { userId: string })[] = [];
  private nextId = 1;

  private current(userId: string, day: string): DayRecord {
    return resolveDayRecord(
      this.rows.filter((r) => r.userId === userId),
      day,
      new Date(),
    );
  }

  private write(id: string, payload: BriefRecord) {
    const row = this.rows.find((r) => r.id === id);
    if (row) row.payload = payload;
  }

  /** The record of (user, day), for assertions. */
  record(userId: string, day: string): BriefRecord | null {
    const c = this.current(userId, day);
    return c.kind === 'one' ? c.record : null;
  }

  claim(userId: string, day: string, now: Date): Promise<BriefClaim> {
    const c = this.current(userId, day);
    if (c.kind === 'malformed')
      return Promise.resolve({
        claimed: false,
        reason: 'malformed',
        problem: c.problem,
      });
    const existing = c.kind === 'one' ? c : null;
    const decision = claimDecision(existing?.record ?? null, now);
    if (decision !== 'claim')
      return Promise.resolve({ claimed: false, reason: decision });
    const record = claimedRecord(
      day,
      now,
      (existing?.record.attempts ?? 0) + 1,
    );
    let id = existing?.id;
    if (id) this.write(id, record);
    else {
      id = `row-${this.nextId++}`;
      this.rows.push({ id, userId, payload: record, createdAt: new Date() });
    }
    return Promise.resolve({
      claimed: true,
      recordId: id,
      token: record.token,
    });
  }

  markSending(
    userId: string,
    day: string,
    token: string,
    now: Date,
  ): Promise<boolean> {
    const c = this.current(userId, day);
    if (
      c.kind !== 'one' ||
      c.record.token !== token ||
      c.record.status !== 'PENDING'
    )
      return Promise.resolve(false);
    this.write(c.id, {
      ...c.record,
      status: 'SENDING',
      updatedAt: now.toISOString(),
    });
    return Promise.resolve(true);
  }

  settle(
    userId: string,
    day: string,
    token: string,
    outcome: BriefOutcome,
    now: Date,
  ): Promise<void> {
    const c = this.current(userId, day);
    if (c.kind === 'one' && c.record.token === token) {
      this.write(c.id, {
        ...c.record,
        status: outcome,
        updatedAt: now.toISOString(),
      });
    }
    return Promise.resolve();
  }
}
