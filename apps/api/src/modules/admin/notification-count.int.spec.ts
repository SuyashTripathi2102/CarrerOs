import { NotificationType, PrismaClient } from '@prisma/client';
import {
  DB_URL,
  openDb,
  quietLogs,
  reset,
  seedUser,
} from '../../../test/guard-fixtures';
import {
  CORRECTION_KIND,
  CORRECTION_SUMMARY_KIND,
  countOrdinaryNotificationsSince,
} from '../notifications/alert-corrections';
import { BRIEF_KIND } from '../notifications/brief-delivery';
import { countNotificationsSince } from './admin.controller';

/**
 * X1 (C2 plan): the admin dashboard's "notifications in the last 24 h" leaves out BOTH the alert
 * corrections and their summaries (Option 2, G4) AND the daily brief's delivery records (U8), in one
 * count. Either exclusion alone would count the other kind again. On a real Postgres; every row is
 * fictional. Needs BRIEF_INT_DATABASE_URL (a throwaway database marked careeros.throwaway = 'brief').
 */
const describeDb = DB_URL ? describe : describe.skip;

describeDb('X1: the admin notification count (real Postgres)', () => {
  let db: PrismaClient;

  beforeAll(async () => {
    quietLogs();
    db = await openDb();
  });
  afterAll(async () => db?.$disconnect());
  beforeEach(async () => {
    await reset(db);
  });

  it('counts ordinary notifications only: no corrections, summaries or brief records', async () => {
    const { userId } = await seedUser(db);
    const hour = 3_600_000;
    const at = (ago: number) => new Date(Date.now() - ago);
    const rows: [NotificationType, object, Date][] = [
      // counted: an ordinary job alert, and a DAILY_DIGEST that is not a brief record
      [NotificationType.NEW_MATCHES, { matchIds: ['fictional-1'] }, at(hour)],
      [NotificationType.DAILY_DIGEST, { text: 'fictional digest' }, at(hour)],
      // not counted: corrections, summaries and brief records
      [NotificationType.NEW_MATCHES, { kind: CORRECTION_KIND }, at(hour)],
      [
        NotificationType.NEW_MATCHES,
        { kind: CORRECTION_SUMMARY_KIND },
        at(hour),
      ],
      [NotificationType.DAILY_DIGEST, { kind: BRIEF_KIND }, at(hour)],
      // not counted: older than the window
      [
        NotificationType.NEW_MATCHES,
        { matchIds: ['fictional-2'] },
        at(48 * hour),
      ],
    ];
    for (const [type, payload, createdAt] of rows) {
      await db.notification.create({
        data: { userId, type, payload, createdAt },
      });
    }

    const dayAgo = at(24 * hour);
    expect(await countNotificationsSince(db, dayAgo)).toBe(2);
    expect(await countOrdinaryNotificationsSince(db, dayAgo)).toBe(2);
    expect(await db.notification.count()).toBe(6);
  });
});
