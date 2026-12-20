-- Down migration for 20261126120000_alert_correction_coverage (Option 2, slice S1).
--
-- Apply ONLY with every service stopped, then start the code from before Option 2.
-- What a rollback leaves behind: correction rows themselves are notifications
-- (kind 'alert-correction'). They stay, and the older code never reads them as alerts
-- (they carry no payload.matchId), but the in-app list would show them. Delete them
-- explicitly if that matters; this file does not touch notifications.

DROP TABLE IF EXISTS "alert_correction_coverage";

-- So that `prisma migrate deploy` applies the forward migration again.
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261126120000_alert_correction_coverage';
