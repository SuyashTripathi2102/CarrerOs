import { Prisma, PrismaClient } from '@prisma/client';
import { createHash } from 'crypto';
import { MIN_DESCRIPTION_CHARS } from '@careeros/shared';
import { bindingRule } from './binding-decision.sql';
import { PIPELINE_DECISION_VERSION } from './pipeline-version';

/**
 * The deploy check for migration 20261125120000_profile_revision_guard (design R11a, steps 3 and
 * 5): the ids of every binding match row, before and after the migration, compared as COMPLETE
 * SETS. Counts and sha256 values are evidence only; the check is that no id is missing and no id
 * is new. A difference stops the deploy: the backfill must keep exactly today's binding set, or the
 * belt would re-score (and pay for) decisions the migration reopened.
 */

type Db = Pick<PrismaClient, '$queryRaw'>;

/**
 * The binding rule as it was before the migration (decidedAt >= profileUpdatedAt), frozen here so
 * the "before" list can be taken on the old schema. Not used by the application: the live rule is
 * binding-decision.sql.ts.
 */
export async function bindingIdsUnderTimeRule(db: Db): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT m.id
    FROM job_matches m
    JOIN jobs j ON j.id = m."jobId"
    JOIN resume_versions rv ON rv.id = m."resumeVersionId"
    WHERE m."decidedAt" IS NOT NULL
      AND m."decidedAt" >= COALESCE(rv."profileUpdatedAt", 'epoch'::timestamp)
      AND (m."decisionVersion" IS NULL OR m."decisionVersion" >= ${PIPELINE_DECISION_VERSION})
      AND NOT (
        m."verdictCode" = 'INSUFFICIENT_EVIDENCE'
        AND length(COALESCE(j.description, '')) >= ${MIN_DESCRIPTION_CHARS}
      )
    ORDER BY m.id`;
  return rows.map((r) => r.id);
}

/** The binding rule the application uses after the migration, against each row's own version. */
export async function bindingIdsUnderRevisionRule(db: Db): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT m.id
    FROM job_matches m
    JOIN jobs j ON j.id = m."jobId"
    JOIN resume_versions rv ON rv.id = m."resumeVersionId"
    WHERE ${bindingRule(Prisma.sql`rv."profileRevision"`)}
    ORDER BY m.id`;
  return rows.map((r) => r.id);
}

export interface BindingSetComparison {
  equal: boolean;
  beforeCount: number;
  afterCount: number;
  /** Binding before the migration, not after: decisions the migration would reopen. */
  missing: string[];
  /** Binding after the migration, not before. */
  added: string[];
  beforeSha256: string;
  afterSha256: string;
}

export function sha256OfIds(ids: string[]): string {
  return createHash('sha256')
    .update([...ids].sort().join('\n'))
    .digest('hex');
}

export function compareBindingSets(
  before: string[],
  after: string[],
): BindingSetComparison {
  const b = new Set(before);
  const a = new Set(after);
  const missing = [...b].filter((id) => !a.has(id)).sort();
  const added = [...a].filter((id) => !b.has(id)).sort();
  return {
    equal: missing.length === 0 && added.length === 0,
    beforeCount: b.size,
    afterCount: a.size,
    missing,
    added,
    beforeSha256: sha256OfIds([...b]),
    afterSha256: sha256OfIds([...a]),
  };
}
