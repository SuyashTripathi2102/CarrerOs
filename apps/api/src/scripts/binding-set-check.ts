/**
 * Deploy check for migration 20261125120000_profile_revision_guard (design R11a, steps 3 and 5).
 * Read-only: it runs SELECTs and writes its evidence to local files.
 *
 *   node dist/scripts/binding-set-check.js before <before.json>
 *       with every service stopped, BEFORE the migration: the ids binding under the old time rule.
 *   node dist/scripts/binding-set-check.js after <before.json> <after.json>
 *       AFTER the migration: the ids binding under the revision rule, compared with the before list
 *       as complete sets. Exit 1 on any difference: do not start the new code; roll back.
 *
 * Uses DATABASE_URL. Prints counts and sha256 values as evidence; the set comparison is the check.
 * Keep before.json (and after.json) until the deploy is complete and accepted: it is the only record
 * of the pre-migration binding set, and a rollback decision is checked against it.
 */
import { PrismaClient } from '@prisma/client';
import { readFileSync, writeFileSync } from 'fs';
import {
  bindingIdsUnderRevisionRule,
  bindingIdsUnderTimeRule,
  compareBindingSets,
  sha256OfIds,
} from '../modules/matching/binding-set';

async function main(): Promise<number> {
  const [mode, a, b] = process.argv.slice(2);
  const db = new PrismaClient();
  try {
    if (mode === 'before' && a) {
      const ids = await bindingIdsUnderTimeRule(db);
      writeFileSync(a, JSON.stringify(ids, null, 0) + '\n', { mode: 0o600 });
      console.log(
        `before: ${ids.length} binding rows, sha256 ${sha256OfIds(ids)} -> ${a}`,
      );
      return 0;
    }
    if (mode === 'after' && a && b) {
      const before = JSON.parse(readFileSync(a, 'utf8')) as string[];
      const after = await bindingIdsUnderRevisionRule(db);
      writeFileSync(b, JSON.stringify(after, null, 0) + '\n', { mode: 0o600 });
      const c = compareBindingSets(before, after);
      console.log(
        `before: ${c.beforeCount} rows, sha256 ${c.beforeSha256}\n` +
          `after:  ${c.afterCount} rows, sha256 ${c.afterSha256}\n` +
          `missing after the migration: ${c.missing.length}; new after the migration: ${c.added.length}`,
      );
      if (!c.equal) {
        console.error(
          `BINDING SETS DIFFER — do not start the new code; roll back.\n` +
            `missing: ${c.missing.slice(0, 50).join(', ')}${c.missing.length > 50 ? ' …' : ''}\n` +
            `added: ${c.added.slice(0, 50).join(', ')}${c.added.length > 50 ? ' …' : ''}`,
        );
        return 1;
      }
      console.log('binding sets are identical');
      return 0;
    }
    console.error(
      'usage: binding-set-check before <before.json> | after <before.json> <after.json>',
    );
    return 2;
  } finally {
    await db.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  },
);
