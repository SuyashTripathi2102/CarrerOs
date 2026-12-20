import type { RequirementCheck } from '../notifications/decision';

/**
 * C3a: the skill check one scoring answer gives decide().
 *
 * Besides its scores, the scoring call returns `requirements`: whether the posting's requirements
 * could be read, whether it names any required technology, and the required and the optional
 * technologies the candidate lacks. This turns that answer into a RequirementCheck.
 *
 * It fails closed. An answer without those fields, or with the wrong types, is FIELDS_MISSING. A
 * posting longer than the scoring call reads, or one whose requirements the AI could not read, is
 * UNREADABLE. Both keep a job from APPLY. Only a row scored before C3a has no check at all (NULL).
 */

/** Characters of each posting the scoring call reads. A longer posting counts as cut off. */
export const SCORE_JD_CHARS = 6_000;

/**
 * Sources whose description is only the listing's snippet, never the posting: Jooble's API returns
 * about 270 characters (B19). Their requirements cannot be read in full, whatever the answer says.
 */
export const SNIPPET_SOURCES: ReadonlySet<string> = new Set(['jooble']);

export interface RequirementAnswer {
  check: RequirementCheck;
  /**
   * The missingSkills to store: both lists, in lower case like the answer's own missingSkills, when
   * the requirements were read (READ, NONE_STATED). null otherwise: the answer's own list is stored,
   * as before C3a.
   */
  missingSkills: string[] | null;
}

export function readRequirements(
  raw: unknown,
  descriptionChars: number,
  /** The job's source: a snippet source is always UNREADABLE. */
  source?: string | null,
): RequirementAnswer {
  // B19: a snippet source can never be read in full, whatever the answer says, or if none came.
  if (source != null && SNIPPET_SOURCES.has(source))
    return { check: { status: 'UNREADABLE' }, missingSkills: null };
  const notGiven: RequirementAnswer = {
    check: { status: 'FIELDS_MISSING' },
    missingSkills: null,
  };
  if (!isObject(raw)) return notGiven;
  const mandatory = names(raw.missingMandatory);
  const optional = names(raw.missingOptional);
  if (
    typeof raw.readable !== 'boolean' ||
    typeof raw.mandatoryStated !== 'boolean' ||
    !mandatory ||
    !optional
  )
    return notGiven;
  // "Names no required technology" with required technologies listed: the answer contradicts itself.
  if (!raw.mandatoryStated && mandatory.length > 0) return notGiven;
  if (descriptionChars > SCORE_JD_CHARS || !raw.readable)
    return { check: { status: 'UNREADABLE' }, missingSkills: null };

  // A technology in both lists is required.
  const required = new Set(mandatory.map(spelling));
  const missingOptional = optional.filter((s) => !required.has(spelling(s)));
  const missingSkills = [...mandatory, ...missingOptional].map((s) =>
    s.toLowerCase(),
  );
  return raw.mandatoryStated
    ? {
        check: { status: 'READ', missingMandatory: mandatory, missingOptional },
        missingSkills,
      }
    : { check: { status: 'NONE_STATED', missingOptional }, missingSkills };
}

/**
 * A stored check, read back for a decision. NULL (scored before C3a) gives undefined, so decide()
 * keeps the old rule; anything that is not a check this understands is FIELDS_MISSING.
 */
export function storedRequirementCheck(
  value: unknown,
): RequirementCheck | undefined {
  if (value === null || value === undefined) return undefined;
  const fieldsMissing: RequirementCheck = { status: 'FIELDS_MISSING' };
  if (!isObject(value)) return fieldsMissing;
  const missingOptional = names(value.missingOptional);
  switch (value.status) {
    case 'READ': {
      const missingMandatory = names(value.missingMandatory);
      return missingMandatory && missingOptional
        ? { status: 'READ', missingMandatory, missingOptional }
        : fieldsMissing;
    }
    case 'NONE_STATED':
      return missingOptional
        ? { status: 'NONE_STATED', missingOptional }
        : fieldsMissing;
    case 'UNREADABLE':
      return { status: 'UNREADABLE' };
    default:
      return fieldsMissing;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Trimmed names, one per spelling; null unless an array of strings. */
function names(v: unknown): string[] | null {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of v) {
    const name = raw.trim();
    const key = spelling(name);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/**
 * The same name written differently ("Node.js", "NodeJS", "node js") counts once. Not the
 * closeness table: it reads Django as Python and Spring Boot as Java, which would drop a real gap.
 */
function spelling(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9+#]/g, '');
}
