-- C3a: the skill check from the scoring answer, stored with the scores.
--
-- One nullable column. Additive only: no existing row is changed and nothing is backfilled, so
-- every row scored before this migration keeps NULL, and decide() keeps the old missing-skills
-- rule for it.
--
-- Rollback: prisma/rollback/20261219120000_c3a_requirement_check.down.sql, applied with the
-- services stopped.

-- AlterTable
ALTER TABLE "job_matches" ADD COLUMN "requirementCheck" JSONB;
