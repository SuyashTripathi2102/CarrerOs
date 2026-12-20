-- TEST ONLY (throwaway databases). For every INSERT and UPDATE on resume_versions, records the
-- row and which columns the write left with a CHANGED value: for an INSERT, every column stored
-- non-NULL; for an UPDATE, every column whose stored value differs from before. T16f compares
-- each recorded shape with the R11b inventory, so a write path the source-text inventory misses
-- (another query, an alias, raw SQL) still shows up — if a test exercises it.
--
-- What it cannot see:
--   - an UPDATE that sets a column to the value it already holds (an AFTER ROW trigger receives
--     the old and new rows, not the statement's SET list);
--   - writes rolled back with their transaction (the audit row rolls back too);
--   - DELETE (outside the R11b inventory, which is about writes that can change a profile).
-- Statements are separated by lines reading `-- next`, so a test can run them one at a time.
CREATE TABLE IF NOT EXISTS zz_rv_write_audit (
  op text NOT NULL,
  rid text NOT NULL,
  cols text[] NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
)
-- next
CREATE OR REPLACE FUNCTION zz_rv_write_audit() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE changed text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(key ORDER BY key) INTO changed
    FROM jsonb_each(to_jsonb(NEW)) WHERE value <> 'null'::jsonb;
  ELSE
    SELECT array_agg(n.key ORDER BY n.key) INTO changed
    FROM jsonb_each(to_jsonb(NEW)) n JOIN jsonb_each(to_jsonb(OLD)) o USING (key)
    WHERE n.value IS DISTINCT FROM o.value;
  END IF;
  INSERT INTO zz_rv_write_audit (op, rid, cols) VALUES (TG_OP, NEW.id, COALESCE(changed, '{}'));
  RETURN NEW;
END;
$$
-- next
DROP TRIGGER IF EXISTS zz_rv_write_audit ON resume_versions
-- next
CREATE TRIGGER zz_rv_write_audit AFTER INSERT OR UPDATE ON resume_versions
FOR EACH ROW EXECUTE FUNCTION zz_rv_write_audit()
