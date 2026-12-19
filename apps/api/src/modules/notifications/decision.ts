import {
  canonicalTech,
  offPathDiscipline,
  specializationBreakdown,
} from '../matching/role-classification';
import type {
  Eligibility,
  EligibilityCode,
  JobClassification,
} from '../matching/role-classification';
import type { ScoreModule } from '../opportunity/opportunity.service';

/**
 * The decision layer (ROADMAP Phase D-1): turn scores into a verdict a human
 * can act on in under 10 seconds. Rule-based v1 — no LLM call, no invented
 * probabilities; every reason traces to a stored score. Honest bands until
 * the applications tracker provides real outcome data (Phase F).
 */

/**
 * What is known about the skills this posting requires. Each way of not knowing has its
 * own status, so missing data can never read as "nothing is missing".
 */
export type RequirementCheck =
  /** The requirements were read. "Any one of" counts as met by one of the skills. */
  | { status: 'READ'; missingMandatory: string[]; missingOptional: string[] }
  /** Read, and the posting names no mandatory technology. */
  | { status: 'NONE_STATED'; missingOptional: string[] }
  /** Cut off or unreadable. */
  | { status: 'UNREADABLE' }
  /** The AI answered without the fields this needs. */
  | { status: 'FIELDS_MISSING' };

export interface DecisionInput {
  opportunityScore: number;
  /** LLM resume-match percentage (JobMatch.overallScore). */
  resumeMatch: number;
  missingSkills: string[];
  modules: ScoreModule[];
  /**
   * Role eligibility, decided from the full JD before any scoring happened.
   * Replaces the old title regex, which never matched "Analytics and Tag
   * Manager Implementation Specialist" and so let it reach APPLY at 77.
   */
  eligibility?: Eligibility;
  /** Days since posted (or first seen). Staleness caps the verdict. */
  ageDays?: number;
  /** Big-tech/evergreen employers keep strategic roles open for months. */
  evergreen?: boolean;
  /** Company added ≥3 jobs in the last 14 days — observably still hiring. */
  activelyHiring?: boolean;
  /** Absent for a match scored before this existed: the missingSkills rule applies. */
  requirements?: RequirementCheck;
  /** The candidate's skills. Read only with `requirements`, to spot a close technology. */
  candidateSkills?: string[];
}

export interface Decision {
  verdict: 'APPLY' | 'CONSIDER' | 'SKIP' | 'NEEDS_REVIEW';
  code: EligibilityCode | 'STALE' | 'CORE_STACK_MISMATCH' | 'SCORE_BELOW_BAR';
  /** e.g. "🟢 82/100 · HIGH PRIORITY" */
  banner: string;
  /** e.g. "✅ APPLY" */
  action: string;
  reasons: string[];
  /** Only with a skill check: true when the check kept the job from APPLY. */
  skillHold?: boolean;
}

const LEARNABLE_GAP = 3; // ≤ this many missing skills reads as "learnable"

// The lowest Opportunity Score for each verdict. The decision and the reason that
// explains it use the same two numbers, so the text cannot drift from the rule.
const APPLY_MIN_SCORE = 75;
const CONSIDER_MIN_SCORE = 60;

/**
 * Pairs the closeness table keeps for the role gate's half credit, but that are too far apart to
 * excuse a missing required skill: a relational database does not prepare you for MongoDB.
 */
const NOT_CLOSE_FOR_DECISIONS: Record<string, string[]> = {
  mongodb: ['mysql'],
};

/**
 * The candidate's skill that the existing tables tie to a missing one, or null. No new
 * equivalences here, and a whole discipline (React Native for a React developer) is never
 * close.
 */
function closeSkill(missing: string, candidateSkills: string[]): string | null {
  const job = {
    requiredSkills: [missing],
    specialization: [] as string[],
  } as JobClassification;
  if (offPathDiscipline(job, candidateSkills)) return null;
  const { strong, transferable } = specializationBreakdown(
    job,
    candidateSkills,
  );
  if (strong.length === 0) {
    const via = transferable[0]?.via;
    if (!via) return null;
    const far = NOT_CLOSE_FOR_DECISIONS[canonicalTech(missing) ?? ''] ?? [];
    return far.includes(canonicalTech(via) ?? '') ? null : via;
  }
  // One token for both names, e.g. Django and Python: close, not the same skill.
  return (
    candidateSkills.find((s) => canonicalTech(s) === canonicalTech(missing)) ??
    null
  );
}

/** The reasons and blockers the skill check gives. A missing mandatory skill blocks APPLY. */
function skillFindings(
  check: RequirementCheck,
  candidateSkills: string[],
): { reasons: string[]; blockers: string[] } {
  const reasons: string[] = [];
  const blockers: string[] = [];
  const plural = (n: number) => (n === 1 ? 'skill' : 'skills');

  if (check.status !== 'READ' && check.status !== 'NONE_STATED') {
    blockers.push(
      check.status === 'UNREADABLE'
        ? 'the skill requirements could not be read in full'
        : 'required skills are unknown: the skill check came back incomplete',
    );
    return { reasons, blockers };
  }

  const mandatory = check.status === 'READ' ? check.missingMandatory : [];
  const optional = check.missingOptional;
  if (check.status === 'NONE_STATED') {
    reasons.push('the posting names no required technology');
  } else if (mandatory.length === 0 && optional.length === 0) {
    reasons.push('no skill gaps detected');
  }
  if (optional.length > 0) {
    reasons.push(
      `optional ${plural(optional.length)} missing: ${optional.slice(0, 4).join(', ')}${optional.length > 4 ? '…' : ''}`,
    );
  }
  if (mandatory.length > 0) {
    const gaps = mandatory.map((skill) => ({
      skill,
      close: closeSkill(skill, candidateSkills),
    }));
    const names = gaps.map((g) =>
      g.close ? `${g.skill} (close to your ${g.close})` : g.skill,
    );
    const line = `required ${plural(gaps.length)} missing: ${names.join(', ')}`;
    // A close technology does not block by itself, but it is always named.
    const oneCloseGap =
      gaps.every((g) => g.close) &&
      new Set(gaps.map((g) => canonicalTech(g.skill))).size === 1;
    (oneCloseGap ? reasons : blockers).push(line);
  }
  return { reasons, blockers };
}

export function decide(input: DecisionInput): Decision {
  const score = Math.round(input.opportunityScore);
  const mod = (name: string) => input.modules.find((m) => m.module === name);

  // Role eligibility is decided from the JD before scoring, and nothing
  // downstream may overturn it. A high score cannot make an ineligible role
  // eligible — that inversion is what recommended a Google Tag Manager job.
  const elig = input.eligibility;
  if (elig && !elig.eligible) {
    const verdict = elig.needsReview ? 'NEEDS_REVIEW' : 'SKIP';
    return {
      verdict,
      code: elig.code,
      banner: `${verdict === 'NEEDS_REVIEW' ? '🔎' : '🔴'} ${score}/100`,
      action: verdict === 'NEEDS_REVIEW' ? '🔎 NEEDS REVIEW' : '❌ SKIP',
      reasons: [elig.reason],
    };
  }

  const experience = mod('experienceFit');
  const freshness = mod('freshness');
  const company = mod('companyQuality');

  const reasons: string[] = [];
  const blockers: string[] = [];

  if (experience && experience.score >= 70) reasons.push('experience level fits');
  if (experience && experience.score < 35) blockers.push('seniority mismatch');
  if (input.resumeMatch >= 70) reasons.push(`strong resume match (${Math.round(input.resumeMatch)}%)`);
  if (freshness && freshness.score >= 80) reasons.push('freshly posted — early applicant advantage');
  if (company && company.score >= 70) reasons.push('solid company signals');

  const check = input.requirements;
  let skillHold: boolean | undefined;
  if (check) {
    const skills = skillFindings(check, input.candidateSkills ?? []);
    reasons.push(...skills.reasons);
    blockers.push(...skills.blockers);
    skillHold = skills.blockers.length > 0;
  } else if (input.missingSkills.length === 0) {
    reasons.push('no skill gaps detected');
  } else if (input.missingSkills.length <= LEARNABLE_GAP) {
    reasons.push(`missing only ${input.missingSkills.join(', ')} — learnable`);
  } else {
    blockers.push(`${input.missingSkills.length} skill gaps (${input.missingSkills.slice(0, 4).join(', ')}…)`);
  }

  // Core-stack mismatch: below-half resume match AND a wall of missing skills
  // is a different profession, not a stretch (2026-07-08 review: a React
  // Native role at 45% match with 7 gaps must not cost the user ten seconds).
  // With a skill check, only mandatory gaps it verified count: the old list mixes in
  // optional skills, so unread or incomplete requirements prove no mismatch.
  const coreGaps = !check
    ? input.missingSkills.length
    : check.status === 'READ'
      ? check.missingMandatory.length
      : 0;
  const coreMismatch = input.resumeMatch < 50 && coreGaps >= 5;
  if (coreMismatch) {
    blockers.push(`core stack mismatch — ${Math.round(input.resumeMatch)}% match, different specialization`);
  }

  // An experience stretch (JD asks one year more than you have) may be worth a
  // look, but never an automatic APPLY.
  if (elig?.capsAtConsider) blockers.push(elig.reason);

  // Staleness interprets the age instead of just displaying it (2026-07-08
  // feedback: a 70d-old posting must never read as high priority) — but a
  // recruiter reads age in CONTEXT: Google leaves strategic roles open for
  // months; a 20-person startup's 70d posting is a zombie.
  const age = input.ageDays ?? 0;
  const stillHiring = input.evergreen || input.activelyHiring;
  if (age > 60) {
    if (stillHiring) {
      reasons.push(
        `open ${Math.round(age)}d — long, but this company hires continuously; likely still active`,
      );
    } else {
      blockers.push(`posted ${Math.round(age)}d ago — likely stale; hiring probability is low`);
    }
  } else if (age > 30) {
    if (stillHiring) {
      reasons.push(`open ${Math.round(age)}d — company is actively hiring, role likely live`);
    } else {
      blockers.push(`posted ${Math.round(age)}d ago — role may be in late hiring stages`);
    }
  } else if (age > 14) {
    reasons.push(`posted ${Math.round(age)}d ago — not fresh, apply soon if interested`);
  }

  let verdict: Decision['verdict'];
  let code: Decision['code'];
  if (score >= APPLY_MIN_SCORE && blockers.length === 0) {
    verdict = 'APPLY';
    code = 'TARGET_ROLE_ELIGIBLE';
  } else if (score >= CONSIDER_MIN_SCORE) {
    verdict = 'CONSIDER';
    code = elig?.capsAtConsider ? 'TARGET_ROLE_EXPERIENCE_STRETCH' : 'TARGET_ROLE_ELIGIBLE';
  } else {
    verdict = 'SKIP';
    code = 'SCORE_BELOW_BAR';
  }

  // A strong score with a hard blocker is still worth a human look — downgrade,
  // never silently drop.
  if (verdict === 'APPLY' && blockers.length > 0) {
    verdict = 'CONSIDER';
    code = elig?.capsAtConsider ? 'TARGET_ROLE_EXPERIENCE_STRETCH' : 'TARGET_ROLE_WEAK_STACK';
  }
  if (age > 60 && !stillHiring) {
    verdict = 'SKIP';
    code = 'STALE';
  }
  if (coreMismatch) {
    verdict = 'SKIP';
    code = 'CORE_STACK_MISMATCH';
  }

  // When the score held the verdict back, say so. Decided only once the verdict is
  // final, and kept out of `blockers`, because the verdict depends on those. It goes
  // first because the hold log shows only the first line.
  const scoreReasons: string[] = [];
  if (code === 'SCORE_BELOW_BAR') {
    scoreReasons.push(
      `⚠ Opportunity Score ${score} is below the ${CONSIDER_MIN_SCORE} needed for CONSIDER`,
    );
  } else if (verdict === 'CONSIDER' && score < APPLY_MIN_SCORE) {
    scoreReasons.push(
      `⚠ Opportunity Score ${score} is below the ${APPLY_MIN_SCORE} needed for APPLY`,
    );
  }

  // Emoji follows the VERDICT, not the score — a green badge over "CONSIDER"
  // was contradictory (2026-07-09). Green = apply, yellow = consider, red = skip.
  const tierEmoji = verdict === 'APPLY' ? '🟢' : verdict === 'CONSIDER' ? '🟡' : '🔴';
  const action =
    verdict === 'APPLY' ? '✅ APPLY' : verdict === 'CONSIDER' ? '🤔 CONSIDER' : '❌ SKIP';

  return {
    verdict,
    code,
    // Decision first, evidence second — the score justifies, it doesn't lead.
    banner: `${tierEmoji} ${score}/100`,
    action,
    reasons: [...scoreReasons, ...reasons, ...blockers.map((b) => `⚠ ${b}`)],
    ...(skillHold === undefined ? {} : { skillHold }),
  };
}

/** 🔥 today · 🟡 this week · ⚪ older — humans parse symbols faster than dates. */
export function freshnessLine(postedAt: Date | null, firstSeenAt: Date): string {
  const since = postedAt ?? firstSeenAt;
  const days = Math.floor((Date.now() - since.getTime()) / 86_400_000);
  if (days <= 0) return '🔥 Posted today';
  if (days === 1) return '🔥 Posted yesterday';
  if (days <= 7) return `🟡 Posted ${days} days ago`;
  return `⚪ Posted ${days} days ago`;
}

/** Listed salary or an honest "Not listed" — never estimated (ROADMAP principle). */
export function salaryLine(
  min: number | null,
  max: number | null,
  currency: string | null,
): string {
  if (min == null && max == null) return '💰 Salary not listed';
  const cur = currency ?? '';
  const fmt = (n: number) => n.toLocaleString('en-IN');
  if (min != null && max != null) return `💰 ${cur} ${fmt(min)}–${fmt(max)}`.trim();
  return `💰 ${cur} ${fmt((min ?? max) as number)}${min != null ? '+' : ''}`.trim();
}
