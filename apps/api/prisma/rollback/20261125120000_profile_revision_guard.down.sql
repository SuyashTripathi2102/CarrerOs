-- Down migration for 20261125120000_profile_revision_guard.
--
-- Apply ONLY with every service stopped (web, workers, API) and no application
-- connection open, then start the OLD code. Never run old code on the migrated
-- schema. Going forward again repeats the full deploy sequence: the forward
-- migration re-derives decidedOnRevision from decidedAt and profileUpdatedAt,
-- which old code keeps writing.

DROP TRIGGER IF EXISTS "resume_versions_profile_revision_guard" ON "resume_versions";
DROP FUNCTION IF EXISTS careeros_profile_revision_guard();

ALTER TABLE "job_matches"
  DROP COLUMN IF EXISTS "decidedOnRevision",
  DROP COLUMN IF EXISTS "scoredOnRevision";

ALTER TABLE "resume_versions" DROP COLUMN IF EXISTS "profileRevision";

-- So that `prisma migrate deploy` applies the forward migration again.
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261125120000_profile_revision_guard';
