import type { NormalizedJob } from '@careeros/shared';
import { htmlToText } from './html';
import { AtsAdapter, BoardFetch, capDescription, fetchJson } from './types';

interface SrPosting {
  id: string;
  name: string;
  releasedDate?: string;
  location?: {
    city?: string;
    country?: string;
    remote?: boolean;
    hybrid?: boolean;
  };
  company?: { identifier?: string };
}

interface SrPostingDetail {
  jobAd?: {
    sections?: Record<string, { title?: string; text?: string }>;
  };
  applyUrl?: string;
}

/** SmartRecruiters' listing API returns at most 100 postings per request. */
export const SR_PAGE_SIZE = 100;
const DETAIL_FETCH_CAP = 100; // descriptions need one call per posting — stay polite
const DETAIL_DELAY_MS = 300;

interface SrListPage {
  content?: SrPosting[];
  totalFound?: number;
}

/**
 * Did one listing request see the company's WHOLE board?
 *
 * The adapter reads a single page (`limit=100`). Until 2026-11-23 it had no
 * `fetchBoard`, so the pipeline treated that page as the whole board and
 * reconciliation retired every other open posting: in 72 h, 740 crawls found
 * exactly 100 jobs and retired 22,895, and one company reported
 * `totalFound: 532`. A page is the whole board only when it holds everything
 * `totalFound` counts. Without `totalFound`, a short page is the end of the
 * listing; a full one may not be.
 *
 * Paging further is deliberately NOT done here: postings past the first 100
 * would arrive without a description (details are fetched for the first 100
 * only), and ingest overwrites a stored body with the new one, so a naive walk
 * would wipe descriptions and re-embed them on every crawl. Incomplete means
 * "retire nothing", the safe failure.
 */
export function smartRecruitersCompleteness(
  totalFound: number | undefined,
  listed: number,
): { complete: true } | { complete: false; reason: string } {
  if (typeof totalFound !== 'number' || !Number.isFinite(totalFound)) {
    return listed < SR_PAGE_SIZE
      ? { complete: true }
      : {
          complete: false,
          reason: `a full page of ${listed} without totalFound`,
        };
  }
  if (listed >= totalFound) return { complete: true };
  return {
    complete: false,
    reason: `listed ${listed} of totalFound ${totalFound} (one page of ${SR_PAGE_SIZE})`,
  };
}

async function fetchSmartRecruitersBoard(
  companyId: string,
): Promise<BoardFetch> {
  const base = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(companyId)}/postings`;
  const list = await fetchJson<SrListPage>(`${base}?limit=${SR_PAGE_SIZE}`);
  const postings = list.content ?? [];

  const jobs: NormalizedJob[] = [];
  for (const [i, p] of postings.entries()) {
    let description = '';
    let applyUrl: string | undefined;
    if (i < DETAIL_FETCH_CAP) {
      try {
        const detail = await fetchJson<SrPostingDetail>(`${base}/${p.id}`);
        description = Object.values(detail.jobAd?.sections ?? {})
          .map((s) => `${s.title ?? ''}\n${htmlToText(s.text ?? '')}`)
          .join('\n\n')
          .trim();
        applyUrl = detail.applyUrl;
        await new Promise((r) => setTimeout(r, DETAIL_DELAY_MS));
      } catch {
        // keep the listing; description arrives on a future crawl
      }
    }
    jobs.push({
      externalId: p.id,
      title: p.name,
      description: capDescription(description),
      url:
        applyUrl ??
        `https://jobs.smartrecruiters.com/${encodeURIComponent(companyId)}/${p.id}`,
      location: p.location?.city ?? null,
      country: p.location?.country?.toUpperCase() ?? null,
      workMode: p.location?.remote
        ? ('REMOTE' as const)
        : p.location?.hybrid
          ? ('HYBRID' as const)
          : null,
      postedAt: p.releasedDate ?? null,
    });
  }
  const completeness = smartRecruitersCompleteness(
    list.totalFound,
    postings.length,
  );
  return { jobs, ...completeness };
}

export const smartrecruitersAdapter: AtsAdapter = {
  source: 'smartrecruiters',
  fetchBoard: fetchSmartRecruitersBoard,
  async fetchJobs(companyId: string): Promise<NormalizedJob[]> {
    return (await fetchSmartRecruitersBoard(companyId)).jobs;
  },
};
