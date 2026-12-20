'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { apiGet, apiPost } from '../../../lib/api';
import { FreshnessBadge } from '../../../components/freshness-badge';

interface JobDetail {
  id: string;
  title: string;
  description: string;
  url: string;
  location: string | null;
  workMode: string | null;
  salaryMin: number | null;
  salaryMax: number | null;
  currency: string | null;
  postedAt: string | null;
  firstSeenAt: string;
  company: { name: string; website: string | null; careerPageUrl: string | null; atsProvider: string };
  skills: { skill: { name: string } }[];
  /** From the API (job-freshness.ts); absent from older responses. */
  freshness?: string | null;
  lastSeenLabel?: string | null;
}

interface Transferable {
  skill: string;
  via: string;
  note: string;
}

interface KeywordItem {
  keyword: string;
  status: 'PRESENT' | 'ACCEPTED_VARIANT' | 'ADD_EXACT' | 'MISSING';
  yourTerm?: string;
}

interface Detail {
  userYears: number | null;
  careerPath: { discipline: string; label: string; preference: 'YES' | 'NO' | 'SOMETIMES' | null } | null;
  whatIf: { skill: string; newFit: number | null; delta: number }[];
  atsKeywords: {
    required: KeywordItem[];
    preferred: KeywordItem[];
    addExact: string[];
    missingRequired: string[];
    requiredMatchPct: number | null;
  } | null;
  company: {
    name: string;
    confidence: number;
    atsProvider: string;
    activeJobs: number | null;
    hiringTrend: string | null;
    hiresJuniors: boolean | null;
  } | null;
  verdict: {
    verdict: string | null;
    code: string | null;
    reason: string | null;
    action: string | null;
    opportunityScore: number | null;
    developmentConfidence: number | null;
    targetRoleFit: number | null;
    specializationFit: number | null;
    resumeFit: number | null;
    missingSkills: string[];
  } | null;
  classification: {
    roleFamily: string;
    primaryFunction: string;
    codingIntensity: string;
    seniority: string;
    minimumYears: number | null;
    maximumYears: number | null;
    requiredSkills: string[];
    responsibilities: string[];
    developmentEvidence: string[];
  } | null;
  specialization: { fit: number | null; strong: string[]; transferable: Transferable[]; missing: string[] } | null;
}

/** One plain-language line per verdict — what the numbers mean, so nobody has to interpret them. */
const VERDICT_HEADLINE: Record<string, string> = {
  APPLY: 'Apply now — your role, your stack, and it clears the bar.',
  NEEDS_REVIEW: 'Needs a look — CareerOS could not call this one confidently.',
  SKIP: 'Not a match for your search.',
};

/**
 * A CONSIDER is worded by its stored action label (actionFor in the API), not by the verdict
 * alone: a job CareerOS held back (a missing required skill, requirements it could not read in
 * full) is REVIEW_FIRST, so only WORTH_APPLYING is called "genuinely yours".
 */
const CONSIDER_BY_ACTION: Record<string, { label: string; headline: string }> = {
  WORTH_APPLYING: {
    label: 'Worth applying',
    headline: 'Worth applying — genuinely yours, with one thing to weigh.',
  },
  REVIEW_FIRST: {
    label: 'Review first',
    headline: 'Review first — CareerOS held this back; check the flagged point before applying.',
  },
  LOW_PRIORITY: {
    label: 'Low priority',
    headline: 'Low priority — a weak fit for your stack; only if something else draws you to it.',
  },
};
/** A CONSIDER with no action label (decided before labels existed). */
const CONSIDER_UNLABELLED = {
  label: 'Worth a look',
  headline: 'Worth a look — check the reasons below before applying.',
};

const stars = (pct: number | null) => {
  if (pct == null) return '☆☆☆☆☆';
  const n = Math.max(0, Math.min(5, Math.round(pct / 20)));
  return '★★★★★'.slice(0, n) + '☆☆☆☆☆'.slice(0, 5 - n);
};

const humanize = (s: string | null) => (s ? s.replace(/_/g, ' ').toLowerCase() : '');

const VERDICT_STYLE: Record<string, { ring: string; text: string; dot: string; label: string }> = {
  APPLY: { ring: 'border-emerald-700', text: 'text-emerald-300', dot: 'bg-emerald-400', label: 'Apply now' },
  CONSIDER: { ring: 'border-amber-700', text: 'text-amber-300', dot: 'bg-amber-400', label: 'Worth applying' },
  NEEDS_REVIEW: { ring: 'border-sky-700', text: 'text-sky-300', dot: 'bg-sky-400', label: 'Needs review' },
  SKIP: { ring: 'border-neutral-700', text: 'text-neutral-400', dot: 'bg-neutral-500', label: 'Not a match' },
};

function Dim({ label, value, suffix = '%' }: { label: string; value: number | null; suffix?: string }) {
  return (
    <div className="rounded-lg border border-neutral-800 bg-neutral-950/60 p-3">
      <div className="text-[10px] uppercase tracking-wide text-neutral-500">{label}</div>
      <div className="mt-0.5 text-lg font-semibold tabular-nums text-neutral-100">
        {value == null ? '—' : `${value}${suffix}`}
      </div>
      <div className="text-[11px] leading-none text-amber-500/70">{stars(value)}</div>
    </div>
  );
}

/** One line of the resume-vs-job diff: the JD skill, and where you stand on it. */
function DiffRow({ skill, state, note }: { skill: string; state: 'have' | 'transfer' | 'missing'; note?: string }) {
  const mark = { have: '✓', transfer: '~', missing: '✕' }[state];
  const markColor = {
    have: 'text-emerald-400',
    transfer: 'text-amber-400',
    missing: 'text-neutral-600',
  }[state];
  const youLabel = { have: 'on your resume', transfer: note ?? 'transferable', missing: 'not on your resume' }[state];
  return (
    <div className="flex items-center justify-between gap-3 py-2 text-sm">
      <span className="font-medium text-neutral-200">{skill}</span>
      <span className={`flex items-center gap-2 text-xs ${markColor}`}>
        {youLabel}
        <span className="text-base leading-none">{mark}</span>
      </span>
    </div>
  );
}

export default function JobPage() {
  const { id } = useParams<{ id: string }>();
  const [job, setJob] = useState<JobDetail | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tracked, setTracked] = useState(false);
  const [pathPref, setPathPref] = useState<'YES' | 'NO' | 'SOMETIMES' | null>(null);

  useEffect(() => {
    if (!id) return;
    apiGet<JobDetail>(`/jobs/${id}`).then(setJob).catch((e) => setError(String(e)));
    apiGet<Detail>(`/matches/detail/${id}`)
      .then((d) => {
        setDetail(d);
        setPathPref(d.careerPath?.preference ?? null);
      })
      .catch(() => setDetail(null));
  }, [id]);

  async function saveCareerPref(discipline: string, preference: 'YES' | 'NO' | 'SOMETIMES') {
    setPathPref(preference);
    try {
      await apiPost('/matches/career-preference', { discipline, preference });
    } catch {
      /* keep the optimistic choice; retry on next visit */
    }
  }

  async function markApplied() {
    if (!id || tracked) return;
    try {
      await apiPost('/applications', { jobId: id });
      setTracked(true);
    } catch {
      /* retryable */
    }
  }

  if (error)
    return (
      <Shell>
        <p className="text-red-400">{error}</p>
      </Shell>
    );
  if (!job)
    return (
      <Shell>
        <p className="text-neutral-400">Loading…</p>
      </Shell>
    );

  const posted = job.postedAt ?? job.firstSeenAt;
  const ageDays = Math.floor((Date.now() - new Date(posted).getTime()) / 86_400_000);
  const salary =
    job.salaryMin == null && job.salaryMax == null
      ? 'Not listed'
      : `${job.currency ?? ''} ${[job.salaryMin, job.salaryMax]
          .filter((n) => n != null)
          .map((n) => Number(n).toLocaleString('en-IN'))
          .join('–')}`;

  const v = detail?.verdict;
  const c = detail?.classification;
  const spec = detail?.specialization;
  const co = detail?.company;
  const ats = detail?.atsKeywords;
  const vstyle = (v?.verdict && VERDICT_STYLE[v.verdict]) || VERDICT_STYLE.SKIP;
  const consider =
    v?.verdict === 'CONSIDER' ? (CONSIDER_BY_ACTION[v.action ?? ''] ?? CONSIDER_UNLABELLED) : null;
  const experience = c
    ? c.minimumYears == null
      ? 'No stated minimum'
      : c.maximumYears
        ? `${c.minimumYears}–${c.maximumYears} yrs`
        : `${c.minimumYears}+ yrs`
    : null;

  // Experience math, spelled out rather than buried.
  const userYears = detail?.userYears ?? null;
  const gap =
    c?.minimumYears != null && userYears != null ? c.minimumYears - userYears : null;
  const gapVerdict =
    gap == null
      ? null
      : gap <= 0
        ? 'You meet it'
        : gap === 1
          ? 'One-year stretch — apply anyway'
          : `${gap}-year gap — likely a reach`;

  // Good news first: what makes this a fit, then what might hurt.
  const strengths: string[] = [];
  const concerns: string[] = [];
  if (v) {
    if (v.targetRoleFit != null && v.targetRoleFit >= 80) strengths.push('Exactly the kind of role you search for');
    if (v.developmentConfidence != null && v.developmentConfidence >= 80)
      strengths.push('Hands-on software development is the core of the job');
    (spec?.strong ?? []).forEach((s) => strengths.push(`${s} — on your resume`));
    if (co?.hiringTrend === 'GROWING') strengths.push('Company is actively hiring');
    if (ageDays <= 2) strengths.push('Fresh posting');
    if (gap != null && gap <= 0) strengths.push('You meet the experience requirement');
    if (gap === 1) concerns.push('One year short of the stated experience');
    else if (gap != null && gap > 1) concerns.push(`${gap} years short of the stated experience`);
    (spec?.missing ?? []).forEach((s) => concerns.push(`${s} — not on your resume`));
    (spec?.transferable ?? []).forEach((t) => concerns.push(`${t.skill} — ${t.note}`));
  }
  const confidence =
    v?.opportunityScore == null
      ? null
      : v.opportunityScore >= 80
        ? 'High'
        : v.opportunityScore >= 65
          ? 'Good'
          : 'Moderate';

  // Qualitative expectation — never an invented percentage.
  const expectedOutcome =
    v?.verdict === 'APPLY'
      ? '🟢 Good chance of a recruiter review — worth 30 minutes.'
      : v?.verdict === 'CONSIDER'
        ? '🟡 A real shot if the gap does not scare the screener — worth a considered application.'
        : v?.verdict === 'NEEDS_REVIEW'
          ? '🔵 Judgement call — read the JD before spending time on it.'
          : null;

  // Why it is not green — for CONSIDER/NEEDS_REVIEW, name the blocker.
  const whyNotApply: string[] = [];
  if (v && v.verdict !== 'APPLY' && v.verdict !== 'SKIP') {
    if (gap === 1) whyNotApply.push('JD requests more experience — you are a one-year stretch');
    else if (gap != null && gap > 1) whyNotApply.push(`JD requests ${experience} — you have ${userYears}`);
    if (v.specializationFit != null && v.specializationFit < 70)
      whyNotApply.push('Some of the required stack is missing from your resume');
    if (v.code === 'AMBIGUOUS_NEEDS_REVIEW')
      whyNotApply.push('CareerOS could not confidently tell what this role is');
  }

  // GAP ANALYZER — the fastest ways to improve your odds, ranked by impact for
  // the least effort. Synthesised from real signals; impact is qualitative.
  type Action = { text: string; effort: string; impact: 'High' | 'Medium' | 'Low'; href?: string };
  const actions: Action[] = [];
  if (v && v.verdict !== 'SKIP') {
    if ((ats?.addExact.length ?? 0) > 0)
      actions.push({
        text: `Add ${ats!.addExact.length} exact ATS keyword${ats!.addExact.length === 1 ? '' : 's'} you already have (${ats!.addExact.slice(0, 3).join(', ')})`,
        effort: '2 min',
        impact: 'High',
        href: `/resumes/tailor/${id}`,
      });
    actions.push({
      text: 'Get a referral — a Postman/company engineer vouching for you',
      effort: 'a few messages',
      impact: 'High',
    });
    const topSkill = detail?.whatIf?.[0];
    if (topSkill)
      actions.push({
        text: `Learn ${topSkill.skill} — stack fit ${spec?.fit}% → ${topSkill.newFit}%`,
        effort: 'hours',
        impact: topSkill.delta >= 15 ? 'High' : 'Medium',
      });
    if (ageDays <= 2)
      actions.push({
        text: 'Apply now — the posting is fresh, so you are an early applicant',
        effort: '15 min',
        impact: 'Medium',
      });
    if ((ats?.missingRequired.length ?? 0) > 0)
      actions.push({
        text: `Name a project using ${ats!.missingRequired.slice(0, 2).join(' / ')} if you've used ${ats!.missingRequired.length === 1 ? 'it' : 'them'}`,
        effort: '10 min',
        impact: 'Medium',
      });
    actions.push({
      text: 'Tailor your resume to this JD (auto ATS keywords + 3-audience score)',
      effort: '1 click',
      impact: 'Medium',
      href: `/resumes/tailor/${id}`,
    });
  }
  const impactRank = { High: 0, Medium: 1, Low: 2 };
  actions.sort((a, b) => impactRank[a.impact] - impactRank[b.impact]);

  return (
    <Shell>
      <Link href="/" className="text-sm text-neutral-500 hover:text-neutral-300">
        ← Mission Control
      </Link>

      <header className="mt-4">
        <h1 className="text-2xl font-semibold tracking-tight">{job.title}</h1>
        <p className="mt-1 text-neutral-400">
          {job.company.name}
          {job.location ? ` · 📍 ${job.location}` : ''}
          {job.workMode ? ` · ${job.workMode.toLowerCase()}` : ''}
        </p>
        <p className="mt-1 text-sm text-neutral-500">
          {ageDays <= 0 ? '🔥 Posted today' : `Posted ${ageDays}d ago`} · 💰 {salary}
          {experience ? ` · 🧭 ${experience}` : ''}
        </p>
        <div className="mt-2">
          <FreshnessBadge freshness={job.freshness} lastSeenLabel={job.lastSeenLabel} />
        </div>
      </header>

      {/* CAREER DIRECTION — a foreign ecosystem, and the standing preference. */}
      {detail?.careerPath && (
        <section className="mt-4 rounded-xl border border-violet-900/60 bg-violet-950/20 p-4">
          <p className="text-sm text-violet-200">
            This is a <strong className="font-medium">{detail.careerPath.label}</strong> role —
            outside your Node.js / MERN / full-stack path. It may match some skills, but it&apos;s a
            different career direction.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-xs text-neutral-400">Want roles like this in future?</span>
            {(['YES', 'SOMETIMES', 'NO'] as const).map((opt) => (
              <button
                key={opt}
                onClick={() => saveCareerPref(detail.careerPath!.discipline, opt)}
                className={`rounded-full border px-3 py-1 text-xs ${
                  pathPref === opt
                    ? opt === 'NO'
                      ? 'border-red-700 bg-red-950 text-red-300'
                      : opt === 'YES'
                        ? 'border-emerald-700 bg-emerald-950 text-emerald-300'
                        : 'border-amber-700 bg-amber-950 text-amber-300'
                    : 'border-neutral-700 text-neutral-300 hover:border-neutral-500'
                }`}
              >
                {opt === 'YES' ? 'Yes' : opt === 'NO' ? 'No, never' : 'Sometimes'}
              </button>
            ))}
          </div>
          {pathPref === 'NO' && (
            <p className="mt-2 text-[11px] text-neutral-500">
              Got it — CareerOS will stop recommending {detail.careerPath.label} roles.
            </p>
          )}
          {pathPref === 'SOMETIMES' && (
            <p className="mt-2 text-[11px] text-neutral-500">
              CareerOS will keep these visible but never push them at you.
            </p>
          )}
        </section>
      )}

      {/* VERDICT HERO — plain language first, numbers as backup. */}
      {v && v.verdict && (
        <section className={`mt-5 rounded-2xl border ${vstyle.ring} bg-neutral-900 p-5`}>
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className={`flex items-center gap-2 text-lg font-semibold ${vstyle.text}`}>
                <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${vstyle.dot}`} />
                {consider?.label ?? vstyle.label}
              </div>
              <p className="mt-1 text-sm text-neutral-300">
                {consider?.headline ?? VERDICT_HEADLINE[v.verdict] ?? ''}
              </p>
              {confidence && (
                <p className="mt-1 text-xs text-neutral-500">Confidence: {confidence}</p>
              )}
              {expectedOutcome && (
                <p className="mt-2 text-sm text-neutral-300">{expectedOutcome}</p>
              )}
            </div>
            {v.opportunityScore != null && (
              <div className="shrink-0 text-right">
                <div className="text-3xl font-semibold tabular-nums text-neutral-100">
                  {v.opportunityScore}
                </div>
                <div className="text-[10px] uppercase tracking-wide text-neutral-500">/ 100</div>
              </div>
            )}
          </div>

          {/* Good news first. */}
          {(strengths.length > 0 || concerns.length > 0) && (
            <div className="mt-4 grid gap-3 border-t border-neutral-800 pt-4 sm:grid-cols-2">
              {strengths.length > 0 && (
                <div>
                  <div className="text-[11px] uppercase tracking-wide text-emerald-500">Why this fits</div>
                  <ul className="mt-1.5 space-y-1 text-sm text-neutral-200">
                    {strengths.slice(0, 6).map((s, i) => (
                      <li key={i}>✔ {s}</li>
                    ))}
                  </ul>
                </div>
              )}
              {concerns.length > 0 && (
                <div>
                  <div className="text-[11px] uppercase tracking-wide text-amber-500">What may hurt</div>
                  <ul className="mt-1.5 space-y-1 text-sm text-neutral-400">
                    {concerns.slice(0, 6).map((s, i) => (
                      <li key={i}>⚠ {s}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Dim label="Development" value={v.developmentConfidence} />
            <Dim label="Role fit" value={v.targetRoleFit} />
            <Dim label="Specialization" value={v.specializationFit} />
            <Dim label="Resume fit" value={v.resumeFit} />
          </div>

          {v.reason && (
            <p className="mt-4 whitespace-pre-line border-t border-neutral-800 pt-3 text-xs text-neutral-500">
              <span className="text-neutral-400">CareerOS reasoning: </span>
              {v.reason}
            </p>
          )}
        </section>
      )}

      {/* GAP ANALYZER — your fastest path to an interview, ranked. */}
      {actions.length > 0 && (
        <section className="mt-4 rounded-xl border border-neutral-800 bg-neutral-900 p-4">
          <h2 className="text-sm font-medium uppercase tracking-wide text-neutral-400">
            Fastest ways to improve your odds
          </h2>
          <ol className="mt-3 space-y-2">
            {actions.map((a, i) => {
              const dot =
                a.impact === 'High' ? 'bg-emerald-400' : a.impact === 'Medium' ? 'bg-amber-400' : 'bg-neutral-500';
              const inner = (
                <>
                  <span className="flex items-center gap-2">
                    <span className="text-xs tabular-nums text-neutral-600">{i + 1}</span>
                    <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
                    <span className="text-neutral-200">{a.text}</span>
                  </span>
                  <span className="shrink-0 text-[11px] text-neutral-500">
                    {a.impact} · {a.effort}
                    {a.href ? ' →' : ''}
                  </span>
                </>
              );
              return a.href ? (
                <li key={i}>
                  <Link
                    href={a.href}
                    className="flex items-center justify-between gap-3 rounded-lg border border-neutral-800 bg-neutral-950/40 px-3 py-2 text-sm hover:border-neutral-600"
                  >
                    {inner}
                  </Link>
                </li>
              ) : (
                <li key={i} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                  {inner}
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {/* EXPERIENCE — its own block, spelled out. */}
      {c && (c.minimumYears != null || userYears != null) && (
        <section className="mt-4 rounded-xl border border-neutral-800 bg-neutral-900 p-4">
          <h2 className="text-sm font-medium uppercase tracking-wide text-neutral-400">Experience</h2>
          <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
            <div>
              <span className="text-neutral-500">Required</span>{' '}
              <span className="font-medium text-neutral-200">{experience}</span>
            </div>
            {userYears != null && (
              <div>
                <span className="text-neutral-500">You</span>{' '}
                <span className="font-medium text-neutral-200">{userYears} yrs</span>
              </div>
            )}
            {gapVerdict && (
              <div
                className={`rounded-full px-2.5 py-0.5 text-xs ${
                  gap != null && gap <= 0
                    ? 'bg-emerald-950 text-emerald-300'
                    : gap === 1
                      ? 'bg-amber-950 text-amber-300'
                      : 'bg-red-950 text-red-300'
                }`}
              >
                {gapVerdict}
              </div>
            )}
          </div>
        </section>
      )}

      {/* WHY NOT APPLY — name the blocker for non-green verdicts. */}
      {whyNotApply.length > 0 && (
        <section className="mt-4 rounded-xl border border-amber-900/60 bg-amber-950/20 p-4">
          <h2 className="text-sm font-medium uppercase tracking-wide text-amber-400">
            Why not “Apply now”?
          </h2>
          <ul className="mt-2 space-y-1 text-sm text-neutral-300">
            {whyNotApply.map((r, i) => (
              <li key={i}>• {r}</li>
            ))}
          </ul>
        </section>
      )}

      {/* RESUME vs JOB — the diff. Left: what the JD asks. Right: you. */}
      {spec && (spec.strong.length > 0 || spec.transferable.length > 0 || spec.missing.length > 0) && (
        <section className="mt-4 rounded-xl border border-neutral-800 bg-neutral-900 p-4">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-medium uppercase tracking-wide text-neutral-400">
              Your resume vs this job
            </h2>
            {spec.fit != null && (
              <span className="text-sm font-semibold tabular-nums text-neutral-200">{spec.fit}% stack fit</span>
            )}
          </div>
          <div className="mt-3 divide-y divide-neutral-800/70">
            {spec.strong.map((s) => (
              <DiffRow key={s} skill={s} state="have" />
            ))}
            {spec.transferable.map((t) => (
              <DiffRow key={t.skill} skill={t.skill} state="transfer" note={`via ${t.via}`} />
            ))}
            {spec.missing.map((s) => (
              <DiffRow key={s} skill={s} state="missing" />
            ))}
          </div>
        </section>
      )}

      {/* WHAT-IF — deterministic: what closing each gap does to the score. */}
      {detail && detail.whatIf.length > 0 && (
        <section className="mt-4 rounded-xl border border-neutral-800 bg-neutral-900 p-4">
          <h2 className="text-sm font-medium uppercase tracking-wide text-neutral-400">
            Close the gap
          </h2>
          <p className="mt-1 text-[11px] text-neutral-500">
            What each missing skill would do to your stack fit — computed, not estimated.
          </p>
          <ul className="mt-3 space-y-2">
            {detail.whatIf.map((w) => (
              <li key={w.skill} className="flex items-center justify-between gap-3 text-sm">
                <span className="text-neutral-200">Learn {w.skill}</span>
                <span className="flex items-center gap-2 tabular-nums text-neutral-400">
                  {spec?.fit}% <span className="text-neutral-600">→</span>{' '}
                  <span className="font-medium text-emerald-300">{w.newFit}%</span>
                  <span className="text-emerald-500/70">+{w.delta}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* ATS KEYWORD OPTIMIZER — beat the literal keyword filter. */}
      {ats && (ats.required.length > 0 || ats.preferred.length > 0) && (() => {
        const all = [...ats.required, ...ats.preferred];
        const matches = all.filter((k) => k.status === 'PRESENT');
        const accepted = all.filter((k) => k.status === 'ACCEPTED_VARIANT');
        const rewordings = all.filter((k) => k.status === 'ADD_EXACT');
        const missing = all.filter((k) => k.status === 'MISSING');
        const Group = ({ label, items, tone }: { label: string; items: KeywordItem[]; tone: string }) =>
          items.length === 0 ? null : (
            <div>
              <div className={`text-[11px] uppercase tracking-wide ${tone}`}>{label}</div>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {items.map((k) => (
                  <span key={k.keyword} className="rounded-md border border-neutral-700 bg-neutral-950 px-2 py-0.5 font-mono text-xs text-neutral-200">
                    {k.keyword}
                    {k.yourTerm ? <span className="text-neutral-500"> ← {k.yourTerm}</span> : null}
                  </span>
                ))}
              </div>
            </div>
          );
        return (
        <section className="mt-4 rounded-xl border border-neutral-800 bg-neutral-900 p-4">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-medium uppercase tracking-wide text-neutral-400">
              ATS keyword check
            </h2>
            {ats.requiredMatchPct != null && (
              <span className="text-sm font-semibold tabular-nums text-neutral-200">
                {ats.requiredMatchPct}%
              </span>
            )}
          </div>
          <p className="mt-1 text-[11px] text-neutral-500">
            This is a <strong>keyword</strong> check, not a skill check. Recruiters&apos; ATS software
            scans for the JD&apos;s exact words —{' '}
            {ats.requiredMatchPct != null && (
              <>an ATS would match <strong className="text-neutral-300">{ats.requiredMatchPct}%</strong> of the required keywords in your resume as-is.</>
            )}
          </p>

          {ats.addExact.length > 0 && (
            <div className="mt-3 rounded-lg border border-amber-900/60 bg-amber-950/20 p-3">
              <p className="text-xs text-amber-300">
                <strong className="font-medium">Free wins</strong> — you already have these; just add
                the JD&apos;s exact spelling to your resume:
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {ats.addExact.map((k) => (
                  <span key={k} className="rounded-md border border-amber-800 bg-amber-950/60 px-2 py-0.5 font-mono text-xs text-amber-200">
                    {k}
                  </span>
                ))}
              </div>
            </div>
          )}

          {ats.addExact.length === 0 && ats.missingRequired.length === 0 && (
            <p className="mt-2 text-[11px] text-emerald-500/80">
              ✓ Your resume already matches every required keyword. Apply with confidence.
            </p>
          )}

          <div className="mt-4 space-y-3">
            <Group label="✓ Matches exactly" items={matches} tone="text-emerald-500" />
            <Group label="✓ Accepted wording (ATS treats as the same)" items={accepted} tone="text-emerald-500/70" />
            <Group label="~ Add exact wording (you have the skill)" items={rewordings} tone="text-amber-500" />
            <Group label="✕ Missing — name only if you've used it" items={missing} tone="text-neutral-500" />
          </div>
        </section>
        );
      })()}

      {/* COMPANY HEALTH — data we already have, surfaced. */}
      {co && (
        <section className="mt-4 rounded-xl border border-neutral-800 bg-neutral-900 p-4">
          <h2 className="text-sm font-medium uppercase tracking-wide text-neutral-400">
            {co.name}
          </h2>
          <div className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-4">
            <div>
              <div className="text-[11px] uppercase tracking-wide text-neutral-500">Confidence</div>
              <div className="font-medium text-neutral-200">{co.confidence}/100</div>
            </div>
            {co.hiringTrend && (
              <div>
                <div className="text-[11px] uppercase tracking-wide text-neutral-500">Hiring</div>
                <div className="font-medium text-neutral-200">{humanize(co.hiringTrend)}</div>
              </div>
            )}
            {co.activeJobs != null && (
              <div>
                <div className="text-[11px] uppercase tracking-wide text-neutral-500">Open roles</div>
                <div className="font-medium text-neutral-200">{co.activeJobs}</div>
              </div>
            )}
            <div>
              <div className="text-[11px] uppercase tracking-wide text-neutral-500">Source</div>
              <div className="font-medium capitalize text-neutral-200">
                {co.atsProvider ? co.atsProvider.toLowerCase() : 'career page'}
              </div>
            </div>
          </div>
          {co.hiresJuniors && (
            <p className="mt-2 text-[11px] text-emerald-500/80">✓ Has hired at ≤2 years before</p>
          )}
        </section>
      )}

      <div className="mt-5 flex flex-wrap gap-3">
        <a
          href={job.url}
          target="_blank"
          rel="noreferrer"
          className="rounded-lg bg-neutral-100 px-4 py-2 font-medium text-neutral-950 hover:bg-white"
        >
          🚀 Apply on company site
        </a>
        <button
          onClick={markApplied}
          disabled={tracked}
          className={`rounded-lg border px-4 py-2 font-medium ${
            tracked
              ? 'border-emerald-800 bg-emerald-950 text-emerald-300'
              : 'border-neutral-700 text-neutral-300 hover:border-neutral-500'
          }`}
        >
          {tracked ? '✓ Tracked' : 'I applied'}
        </button>
        <Link
          href={`/resumes/tailor/${id}`}
          className="rounded-lg border border-sky-800 bg-sky-950/40 px-4 py-2 font-medium text-sky-200 hover:bg-sky-900/40"
        >
          📄 Tailor my resume
        </Link>
        <Link
          href={`/referrals/${id}`}
          className="rounded-lg border border-violet-800 bg-violet-950/40 px-4 py-2 font-medium text-violet-200 hover:bg-violet-900/40"
        >
          🤝 Find a referral
        </Link>
      </div>

      {/* CLASSIFICATION FACTS */}
      {c && (
        <section className="mt-6 grid gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-neutral-800 bg-neutral-900 p-4 text-sm">
            <h2 className="text-sm font-medium uppercase tracking-wide text-neutral-400">What this role is</h2>
            <dl className="mt-3 space-y-1.5 text-neutral-300">
              <Row k="Family" val={humanize(c.roleFamily)} />
              <Row k="Function" val={humanize(c.primaryFunction)} />
              <Row k="Coding" val={humanize(c.codingIntensity)} />
              <Row k="Seniority" val={humanize(c.seniority)} />
              {experience && <Row k="Experience" val={experience} />}
            </dl>
          </div>
          {c.developmentEvidence.length > 0 && (
            <div className="rounded-xl border border-neutral-800 bg-neutral-900 p-4">
              <h2 className="text-sm font-medium uppercase tracking-wide text-neutral-400">Evidence it builds software</h2>
              <ul className="mt-3 space-y-1.5 text-sm text-neutral-300">
                {c.developmentEvidence.slice(0, 4).map((e, i) => (
                  <li key={i} className="text-emerald-400/80">“{e}”</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {/* RESPONSIBILITIES */}
      {c && c.responsibilities.length > 0 && (
        <section className="mt-6 rounded-xl border border-neutral-800 bg-neutral-900 p-4">
          <h2 className="text-sm font-medium uppercase tracking-wide text-neutral-400">Responsibilities</h2>
          <ul className="mt-3 list-inside list-disc space-y-1 text-sm text-neutral-300">
            {c.responsibilities.slice(0, 6).map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </section>
      )}

      {job.skills.length > 0 && (
        <section className="mt-4 flex flex-wrap gap-2">
          {job.skills.map((s) => (
            <span key={s.skill.name} className="rounded-full border border-neutral-700 bg-neutral-950 px-3 py-1 text-sm text-neutral-300">
              {s.skill.name}
            </span>
          ))}
        </section>
      )}

      <section className="mt-6">
        <h2 className="text-sm font-medium uppercase tracking-wide text-neutral-400">Full description</h2>
        <div className="mt-3 whitespace-pre-line rounded-xl border border-neutral-800 bg-neutral-900 p-5 text-[15px] leading-relaxed text-neutral-200">
          {job.description}
        </div>
      </section>

      <section className="mt-6 text-sm text-neutral-500">
        {job.company.careerPageUrl && (
          <a href={job.company.careerPageUrl} target="_blank" rel="noreferrer" className="hover:text-neutral-300">
            🏢 All openings at {job.company.name} →
          </a>
        )}
      </section>
    </Shell>
  );
}

function Row({ k, val }: { k: string; val: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-neutral-500">{k}</dt>
      <dd className="text-right capitalize text-neutral-200">{val}</dd>
    </div>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-neutral-950 px-4 py-8 text-neutral-100">
      <div className="mx-auto w-full max-w-3xl">{children}</div>
    </main>
  );
}
