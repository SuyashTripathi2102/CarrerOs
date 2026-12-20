-- Down migration for 20261219120000_c3a_requirement_check (C3a).
--
-- Apply ONLY with every service stopped, then start the code from before C3a. The column holds
-- only the skill check of scores written after C3a; the older code never reads it, and every
-- other column of job_matches is left as it is.

ALTER TABLE "job_matches" DROP COLUMN IF EXISTS "requirementCheck";

-- So that `prisma migrate deploy` applies the forward migration again.
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261219120000_c3a_requirement_check';
