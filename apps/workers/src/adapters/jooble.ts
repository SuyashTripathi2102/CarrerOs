import { request } from 'node:https';
import type { BoardJob } from '@careeros/shared';
import { capDescription, workModeFromText } from './types';
import { FetchTally, SourceNotConfiguredError } from './fetch-failure';

/**
 * Jooble — a permitted job-aggregator API (free key at jooble.org/api/about,
 * ~500 requests/day). Complements Adzuna: another structured, India-covering
 * source that flows through the same BoardJob → ingest → embed → Opportunity
 * pipeline. The key goes in the URL path; the body is {keywords, location, page}.
 */

const QUERIES = [
  'node.js developer',
  'full stack developer',
  'react developer',
  'backend developer',
  'mern stack developer',
  'javascript developer',
];
const LOCATION = 'India';
const PAGES = 2;

interface JoobleJob {
  id?: number | string;
  title?: string;
  location?: string;
  snippet?: string;
  salary?: string;
  type?: string;
  link?: string;
  company?: string;
  updated?: string;
  /** The site Jooble took the listing from, e.g. "boards.greenhouse.io". */
  source?: string;
}
interface JoobleResponse {
  totalCount?: number;
  jobs?: JoobleJob[];
}

/** IPv4-forced JSON POST (this box's IPv6 egress is broken — see adzuna.ts). */
function postJson<T>(
  urlStr: string,
  bodyObj: unknown,
  timeoutMs = 12_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(bodyObj);
    const u = new URL(urlStr);
    const req = request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'POST',
        family: 4,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'user-agent': 'CareerOS/0.1 (personal job-search agent)',
          accept: 'application/json',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 400) {
          res.resume();
          reject(new Error(`POST -> ${status}`));
          return;
        }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data) as T);
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

const clean = (s: string): string =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

const ROLE_OK =
  /engineer|developer|programmer|\bsde\b|full.?stack|back.?end|front.?end|software|\bmern\b/i;

const validUrl = (u: string | undefined): string | null => {
  if (!u) return null;
  try {
    return new URL(u).toString();
  } catch {
    return null;
  }
};

/**
 * Sites whose listings Jooble passes on but CareerOS must not trust. Matched on the domain and its
 * subdomains, case-insensitively.
 *
 * fiondr.com: on 24 Nov 2026 it supplied 11 of the 26 results for "full stack developer", every one
 * a templated posting ("<Name>, a <industry> company in <City>, India, is hiring a <Role> (N
 * openings)...") for a generic, website-less employer (Aspen Software, Elm Systems, Fern Health
 * Tech...). Ten of them had been scored APPLY.
 */
export const UNTRUSTED_SOURCES: readonly string[] = ['fiondr.com'];

/**
 * The bare host of a Jooble `source` value ("https://www.x.com./a" -> "x.com"), or "". A trailing
 * DNS dot ("fiondr.com." is the same domain as "fiondr.com") is removed, so it cannot slip past
 * UNTRUSTED_SOURCES.
 */
export function sourceHost(source: string | undefined): string {
  return (source ?? '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/[/?#:].*$/, '')
    .replace(/\.+$/, '')
    .replace(/^www\./, '');
}

/** Whether a listing came from an untrusted source (see UNTRUSTED_SOURCES). */
export function isUntrustedSource(source: string | undefined): boolean {
  const host = sourceHost(source);
  return (
    host !== '' &&
    UNTRUSTED_SOURCES.some((d) => host === d || host.endsWith(`.${d}`))
  );
}

/** Pure: normalise Jooble results into BoardJobs (dev roles, real company+link, trusted source). */
export function mapJoobleJobs(jobs: JoobleJob[]): BoardJob[] {
  const seen = new Set<string>();
  const out: BoardJob[] = [];
  for (const j of jobs) {
    if (isUntrustedSource(j.source)) continue;
    const company = j.company?.trim();
    const title = j.title ? clean(j.title) : '';
    const url = validUrl(j.link);
    // Require a company and a real link — aggregator rows without them would
    // create "Unknown" ghost companies and dead links in the index.
    if (!company || !title || !url) continue;
    if (!ROLE_OK.test(title)) continue;
    const externalId = `jooble-${j.id ?? url}`;
    if (seen.has(externalId)) continue;
    seen.add(externalId);
    out.push({
      company: { name: company },
      job: {
        externalId,
        title,
        description: capDescription(clean(j.snippet ?? '')),
        url,
        location: j.location ?? null,
        country: 'IN',
        workMode: workModeFromText(`${title} ${j.location ?? ''}`),
        postedAt: j.updated ?? null,
      },
    });
  }
  return out;
}

/**
 * Fetch recent India dev jobs across the target roles. Without a key it throws
 * SourceNotConfiguredError (free key at jooble.org/api/about); it throws
 * SourceUnreachableError only when every request failed.
 */
export async function fetchJoobleJobs(): Promise<BoardJob[]> {
  const key = process.env.JOOBLE_API_KEY;
  if (!key) throw new SourceNotConfiguredError('jooble', 'JOOBLE_API_KEY');
  const url = `https://jooble.org/api/${key}`;
  const all: BoardJob[] = [];
  const seen = new Set<string>();
  const tally = new FetchTally();
  // Listings per source site, so a new content farm shows up in the log instead of in APPLY.
  const bySource = new Map<string, number>();
  for (const keywords of QUERIES) {
    for (let page = 1; page <= PAGES; page++) {
      let batch: BoardJob[] = [];
      try {
        const resp = await postJson<JoobleResponse>(url, {
          keywords,
          location: LOCATION,
          page: String(page),
        });
        tally.succeeded();
        for (const raw of resp.jobs ?? []) {
          const host = sourceHost(raw.source) || '(none)';
          bySource.set(host, (bySource.get(host) ?? 0) + 1);
        }
        batch = mapJoobleJobs(resp.jobs ?? []);
      } catch (err) {
        tally.failedWith(err);
        console.log(`[jooble] "${keywords}" p${page} failed: ${String(err)}`);
        break;
      }
      if (batch.length === 0) break;
      for (const job of batch) {
        if (seen.has(job.job.externalId)) continue;
        seen.add(job.job.externalId);
        all.push(job);
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
  tally.assertReachable('jooble');
  const untrusted = [...bySource].filter(([host]) => isUntrustedSource(host));
  console.log(
    `[jooble] fetched ${all.length} India dev jobs across ${QUERIES.length} role queries; ` +
      `sources: ${
        [...bySource]
          .sort((a, b) => b[1] - a[1])
          .map(([h, n]) => `${h}=${n}`)
          .join(', ') || 'none'
      }` +
      (untrusted.length
        ? `; dropped as untrusted: ${untrusted.map(([h, n]) => `${h}=${n}`).join(', ')}`
        : ''),
  );
  return all;
}
