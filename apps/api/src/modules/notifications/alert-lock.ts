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
