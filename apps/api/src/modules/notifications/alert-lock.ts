import type { Prisma } from '@prisma/client';

/**
 * The per-alert lock: `pg_advisory_xact_lock('careeros-alert:<matchId>')`, held until the
 * transaction ends. It is defined once, for every path that takes it, so the key cannot drift:
 *   - the alert claim and settle (notifications.service);
 *   - the correction hook (alert-corrections, Option 2).
 *
 * Lock order everywhere (Option 2, design revision 6, 5.1): resume_versions (FOR SHARE), then
 * the match row (FOR UPDATE), then this lock. A path holding this lock never waits for a
 * match row lock.
 */
export function lockAlert(
  tx: Prisma.TransactionClient,
  matchId: string,
): Promise<number> {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`careeros-alert:${matchId}`}, 0))`;
}

/**
 * The per-user lock of Option 2's summaries (design revision 7.2, 5.5):
 * `pg_advisory_xact_lock('careeros-corrections:<userId>')`, held until the transaction ends.
 *
 * Every summary path takes it first, then per-alert locks in ascending match-id order. No path
 * that holds a per-alert lock ever waits for it: the decision paths and the single-correction
 * pass take one per-alert lock and never this one. So no cycle can form.
 */
export function lockUserCorrections(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<number> {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`careeros-corrections:${userId}`}, 0))`;
}
