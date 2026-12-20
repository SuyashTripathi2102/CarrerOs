-- Write-time guard for match decisions (B18 follow-up, design revision 6).
--
-- A decision used to be binding while decidedAt >= resume_versions.profileUpdatedAt.
-- Both sides came from application clocks, so a profile save could compute its
-- timestamp before a decision write and commit after it, leaving an old-profile
-- decision binding against the new profile. A revision counter, raised in SQL
-- and checked under a row lock, orders the two without any clock.
--
-- Rollback: prisma/rollback/20261125120000_profile_revision_guard.down.sql, applied
-- only with every service stopped. Old code must never run on this schema.

ALTER TABLE "resume_versions" ADD COLUMN "profileRevision" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "job_matches"
  ADD COLUMN "decidedOnRevision" INTEGER,
  ADD COLUMN "scoredOnRevision" INTEGER;

-- Keep exactly today's binding set: a decision binding under the old time rule
-- belongs to revision 1, which every existing version now has. The other
-- clauses of the rule (decisionVersion, evidence) are unchanged and still apply.
-- "scoredOnRevision" stays NULL on every existing row: nothing recorded today can
-- show that a stored score was computed from the current profile.
UPDATE "job_matches" m
SET "decidedOnRevision" = 1
FROM "resume_versions" rv
WHERE rv.id = m."resumeVersionId"
  AND m."decidedAt" IS NOT NULL
  AND m."decidedAt" >= COALESCE(rv."profileUpdatedAt", 'epoch'::timestamp);

-- Fail closed, both ways. The revision moves only together with a profile change,
-- and then by exactly +1:
--   - a profile change that does not raise the revision by exactly 1 is refused
--     (this catches old code saving against this schema);
--   - a revision change without a profile change is refused: a decrease, a jump,
--     or a bare +1. A decrease could make decisions made on an older profile
--     binding again.
-- It never changes data; it only refuses.
CREATE FUNCTION careeros_profile_revision_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  profile_changed boolean :=
    NEW."confirmedProfile" IS DISTINCT FROM OLD."confirmedProfile"
    OR NEW."profileUpdatedAt" IS DISTINCT FROM OLD."profileUpdatedAt";
BEGIN
  IF profile_changed
     AND NEW."profileRevision" IS DISTINCT FROM OLD."profileRevision" + 1 THEN
    RAISE EXCEPTION 'resume version %: profile changed without raising profileRevision by exactly 1 (was %, now %)',
      OLD.id, OLD."profileRevision", NEW."profileRevision"
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT profile_changed
     AND NEW."profileRevision" IS DISTINCT FROM OLD."profileRevision" THEN
    RAISE EXCEPTION 'resume version %: profileRevision changed without a profile change (was %, now %)',
      OLD.id, OLD."profileRevision", NEW."profileRevision"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "resume_versions_profile_revision_guard"
BEFORE UPDATE ON "resume_versions"
FOR EACH ROW EXECUTE FUNCTION careeros_profile_revision_guard();
