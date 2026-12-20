import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import * as ts from 'typescript';

/**
 * Source-level guards for the write-time guard's migration (design T16f, source half, and T16g).
 * They read the TypeScript syntax tree rather than raw text, so formatting and the usual client
 * names (`tx.resumeVersion`, `this.prisma.resumeVersion`) cannot hide a write.
 *
 * T16f (source half) DETECTS:
 *   - direct delegate writes:         <anything>.resumeVersion.<create|createMany|update|updateMany|upsert>(…)
 *   - computed delegate writes:       <anything>['resumeVersion'].<same>(…)
 *   - any captured delegate alias:    const { resumeVersion } = …   /   const v = <anything>.resumeVersion
 *                                     (an alias would let later writes escape the patterns above, so
 *                                     the alias itself fails the test)
 *   - nested relation writes:         versions: { create | createMany | update | updateMany | upsert |
 *                                     connectOrCreate: … } inside any object literal
 *   - literal raw SQL writes:         INSERT INTO / UPDATE resume_versions in any string or template
 * It does NOT detect: SQL built at run time from non-literal parts, writes through a helper that
 * receives the delegate from elsewhere, or code outside apps/api/src, apps/workers/src and
 * packages. Those stay with manual review, and with the DATABASE half of T16f
 * (revision-paths.int.spec.ts), which records what the database actually changed — for the paths
 * a test exercises.
 */
const REPO = join(__dirname, '..', '..', '..', '..', '..');

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e === 'node_modules' || e === 'dist' || e.startsWith('.')) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (
      /\.tsx?$/.test(e) &&
      !/\.spec\.tsx?$/.test(e) &&
      !e.endsWith('.d.ts')
    )
      out.push(p);
  }
  return out;
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((c) => walk(c, visit));
}

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
}

/** Every string a file contains: literals and the text parts of template literals (raw SQL too). */
function stringTexts(n: ts.Node): string | null {
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
    return n.text;
  if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n))
    return n.text;
  return null;
}

const WRITE_METHODS = new Set([
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
]);
const NESTED_WRITE_KEYS = new Set([...WRITE_METHODS, 'connectOrCreate']);
const RAW_WRITE =
  /\b(INSERT\s+INTO|UPDATE)\s+("?public"?\s*\.\s*)?"?resume_versions"?/i;

/** `<anything>.resumeVersion` or `<anything>['resumeVersion']`. */
function isDelegate(n: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(n)) return n.name.text === 'resumeVersion';
  if (ts.isElementAccessExpression(n))
    return (
      ts.isStringLiteralLike(n.argumentExpression) &&
      n.argumentExpression.text === 'resumeVersion'
    );
  return false;
}

function propName(n: ts.PropertyName | ts.BindingName | undefined): string {
  if (!n) return '';
  if (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) return n.text;
  return '';
}

/** Every write-shaped finding in one file. */
export function findResumeVersionWrites(file: string, rel: string): string[] {
  const found: string[] = [];
  walk(parse(file), (n) => {
    // Direct or computed delegate write: <delegate>.<write method>(…)
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const method = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isElementAccessExpression(callee) &&
            ts.isStringLiteralLike(callee.argumentExpression)
          ? callee.argumentExpression.text
          : '';
      if (
        WRITE_METHODS.has(method) &&
        (ts.isPropertyAccessExpression(callee) ||
          ts.isElementAccessExpression(callee)) &&
        isDelegate(callee.expression)
      )
        found.push(
          `${rel} ${method}${ts.isElementAccessExpression(callee.expression) ? ' (computed)' : ''}`,
        );
    }
    // A captured alias of the delegate.
    if (ts.isVariableDeclaration(n)) {
      if (n.initializer && isDelegate(n.initializer))
        found.push(`${rel} delegate alias`);
      if (ts.isObjectBindingPattern(n.name))
        for (const el of n.name.elements)
          if (propName(el.propertyName ?? el.name) === 'resumeVersion')
            found.push(`${rel} delegate alias (destructured)`);
    }
    // A nested relation write: versions: { create | update | … }
    if (
      ts.isPropertyAssignment(n) &&
      propName(n.name) === 'versions' &&
      ts.isObjectLiteralExpression(n.initializer) &&
      n.initializer.properties.some(
        (p) =>
          (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
          NESTED_WRITE_KEYS.has(propName(p.name)),
      )
    )
      found.push(`${rel} nested relation write`);
    const text = stringTexts(n);
    if (text && RAW_WRITE.test(text)) found.push(`${rel} raw SQL write`);
  });
  return found;
}

/** R11b, by file and method. Line numbers move; the set of call sites must not. */
const INVENTORY = [
  'apps/api/src/modules/resumes/resume-intelligence.service.ts update',
  'apps/api/src/modules/resumes/resumes.processor.ts update',
  'apps/api/src/modules/resumes/resumes.processor.ts update',
  'apps/api/src/modules/resumes/resumes.repository.ts create',
  'apps/api/src/modules/resumes/resumes.service.ts update',
  'apps/api/src/modules/resumes/resumes.service.ts update',
  'apps/api/src/modules/resumes/resumes.service.ts update',
  'apps/api/src/modules/resumes/resumes.service.ts update',
  'apps/api/src/modules/resumes/resumes.service.ts updateMany',
];

describe('T16f (source half): every application write to resume_versions is in the R11b inventory', () => {
  it('finds exactly the nine inventoried call sites; no alias, computed, nested or raw SQL write', () => {
    const roots = ['apps/api/src', 'apps/workers/src', 'packages'].map((r) =>
      join(REPO, r),
    );
    const found = roots
      .flatMap(tsFiles)
      .flatMap((file) => findResumeVersionWrites(file, relative(REPO, file)));
    expect(found.sort()).toEqual([...INVENTORY].sort());
  });
});

describe('T16g: decision code never reads skillProvenance or manuallyAddedSkills', () => {
  /**
   * A STRUCTURAL guard, not a semantic proof: it fails on any identifier, property, key or string
   * naming either column in the decision modules. It cannot see the same information reaching them
   * another way (a helper elsewhere that reads it and passes on a derived value), which stays with
   * review.
   */
  it('no identifier, property, key or string in matching, opportunity or notifications names them', () => {
    const mods = ['matching', 'opportunity', 'notifications'].map((m) =>
      join(REPO, 'apps/api/src/modules', m),
    );
    const hits: string[] = [];
    for (const file of mods.flatMap(tsFiles)) {
      const src = parse(file);
      walk(src, (n) => {
        const name =
          ts.isIdentifier(n) || ts.isPrivateIdentifier(n)
            ? n.text
            : stringTexts(n);
        if (name && /skillProvenance|manuallyAddedSkills/.test(name)) {
          const { line } = src.getLineAndCharacterOfPosition(n.getStart());
          hits.push(`${relative(REPO, file)}:${line + 1}`);
        }
      });
    }
    // If this ever fires, the column is becoming a decision input: extend the fail-closed check in
    // the same reviewed change (design R11b), then update this test.
    expect(hits).toEqual([]);
  });
});
