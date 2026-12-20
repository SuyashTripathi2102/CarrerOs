/**
 * How recently a crawl listed a job, exactly as the API reports it
 * (apps/api/src/common/job-freshness.ts). The web app never computes freshness
 * itself: it renders the API's state, in plain words, and the API's own
 * "last seen" text when the response carries one.
 *
 * A missing or unrecognised state renders nothing, so a response without the
 * field (an older API, a failed field) simply shows no badge. The badge never
 * hides a job, filters a list, or changes a score, a recommendation or an
 * action; it only says what is known about the listing.
 */
export type Freshness = 'RECENTLY_SEEN' | 'UNVERIFIED' | 'CLOSED' | 'EXPIRED';

interface FreshnessCopy {
  label: string;
  /** One sentence on what the state means and does not mean. */
  explanation: string;
  className: string;
}

export const FRESHNESS_COPY: Readonly<Record<Freshness, FreshnessCopy>> = {
  RECENTLY_SEEN: {
    label: 'Recently seen',
    explanation:
      'A crawl listed this job in the last 48 hours. That shows a recent sighting, not that the employer is still accepting applications.',
    className: 'border-emerald-800 bg-emerald-950/40 text-emerald-300',
  },
  UNVERIFIED: {
    label: 'Not recently verified',
    explanation:
      'No crawl has listed this job in the last 48 hours. It may still be open: check the posting before you apply.',
    className: 'border-amber-800 bg-amber-950/40 text-amber-300',
  },
  CLOSED: {
    label: 'Removed from source',
    explanation: 'A complete crawl of its source no longer lists this job.',
    className: 'border-neutral-700 bg-neutral-900 text-neutral-400',
  },
  EXPIRED: {
    label: 'Marked expired by source',
    explanation: 'The source itself marked this job as closed.',
    className: 'border-neutral-700 bg-neutral-900 text-neutral-400',
  },
};

function isFreshness(value: unknown): value is Freshness {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(FRESHNESS_COPY, value);
}

export function FreshnessBadge({
  freshness,
  lastSeenLabel,
}: {
  freshness?: string | null;
  lastSeenLabel?: string | null;
}) {
  if (!isFreshness(freshness)) return null;
  const copy = FRESHNESS_COPY[freshness];
  const lastSeen = lastSeenLabel?.trim() ? lastSeenLabel.trim() : null;
  return (
    <span
      data-testid="freshness-badge"
      data-freshness={freshness}
      title={copy.explanation}
      aria-label={`${copy.label}${lastSeen ? `, ${lastSeen}` : ''}. ${copy.explanation}`}
      className={`inline-flex flex-none items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${copy.className}`}
    >
      <span>{copy.label}</span>
      {lastSeen && <span className="opacity-75">· {lastSeen}</span>}
    </span>
  );
}
