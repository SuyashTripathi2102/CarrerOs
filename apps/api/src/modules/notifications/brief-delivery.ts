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
  'claim' | 'already-sent' | 'possibly-sent' | 'in-progress';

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
  | { claimed: false; reason: Exclude<ClaimDecision, 'claim'> };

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

function asRecord(payload: unknown): BriefRecord | null {
  const p = payload as Partial<BriefRecord> | null;
  if (!p || p.kind !== BRIEF_KIND || typeof p.day !== 'string') return null;
  return p as BriefRecord;
}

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
    fn: (tx: Tx, row: { id: string; record: BriefRecord } | null) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      const key = `careeros-brief:${userId}:${day}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      const found = await tx.notification.findFirst({
        where: {
          userId,
          type: NotificationType.DAILY_DIGEST,
          AND: [
            { payload: { path: ['kind'], equals: BRIEF_KIND } },
            { payload: { path: ['day'], equals: day } },
          ],
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true, payload: true },
      });
      const record = found ? asRecord(found.payload) : null;
      return fn(tx, found && record ? { id: found.id, record } : null);
    });
  }

  async claim(userId: string, day: string, now: Date): Promise<BriefClaim> {
    return this.locked(userId, day, async (tx, row) => {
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
      if (!row || row.record.token !== token || row.record.status !== 'PENDING')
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
      if (!row || row.record.token !== token) return;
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

/** In-memory store with the same rules, for unit tests ("a restart" = a new service, same store). */
export class MemoryBriefDeliveryStore implements BriefDeliveryStore {
  readonly records = new Map<string, BriefRecord>();
  private key = (userId: string, day: string) => `${userId}|${day}`;

  claim(userId: string, day: string, now: Date): Promise<BriefClaim> {
    const existing = this.records.get(this.key(userId, day)) ?? null;
    const decision = claimDecision(existing, now);
    if (decision !== 'claim')
      return Promise.resolve({ claimed: false, reason: decision });
    const record = claimedRecord(day, now, (existing?.attempts ?? 0) + 1);
    this.records.set(this.key(userId, day), record);
    return Promise.resolve({
      claimed: true,
      recordId: this.key(userId, day),
      token: record.token,
    });
  }

  markSending(
    userId: string,
    day: string,
    token: string,
    now: Date,
  ): Promise<boolean> {
    const r = this.records.get(this.key(userId, day));
    if (!r || r.token !== token || r.status !== 'PENDING')
      return Promise.resolve(false);
    this.records.set(this.key(userId, day), {
      ...r,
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
    const r = this.records.get(this.key(userId, day));
    if (r && r.token === token) {
      this.records.set(this.key(userId, day), {
        ...r,
        status: outcome,
        updatedAt: now.toISOString(),
      });
    }
    return Promise.resolve();
  }
}
