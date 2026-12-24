import { z } from 'zod';

import { WorkModeSchema } from './enums';

/**
 * Below this many characters a posting carries too little evidence to judge.
 *
 * Lives in shared because BOTH sides depend on it and they must not drift: the
 * API's eligibility gate refuses at this threshold, and the worker's detail
 * hydration decides whether a fetched page is worth writing by the same number.
 * Two copies would mean the hydrator could 'fix' a job the gate still refuses,
 * or skip one it would now accept -- silently, and only visible as a count.
 */
export const MIN_DESCRIPTION_CHARS = 200;

/**
 * The contract every crawler adapter (Node ATS fetchers, Python scraper)
 * normalizes into before POSTing to the API's internal ingest endpoints.
 * Adapters own source quirks; everything downstream speaks only this shape.
 */
export const NormalizedJobSchema = z.object({
  externalId: z.string().min(1), // stable id from the source (ATS job id or canonical URL)
  title: z.string().min(1),
  description: z.string().default(''),
  url: z.string().url(), // the direct apply link
  location: z.string().nullish(),
  country: z.string().nullish(),
  workMode: WorkModeSchema.nullish(),
  salaryMin: z.number().int().nullish(),
  salaryMax: z.number().int().nullish(),
  currency: z.string().nullish(),
  // offset/local allowed: Greenhouse sends "2026-07-01T10:23:45-04:00"
  postedAt: z.iso.datetime({ offset: true, local: true }).nullish(),
  /**
   * Where `description` came from. Optional so the eight adapters that always
   * receive a body with the listing need no change.
   *
   * MISSING is load-bearing: it means the body was SOUGHT and is genuinely
   * unavailable, and such a job must never enter normal judging. Measured
   * 2026-08-23, 6,907 ACTIVE jobs had no description (lever 73%, breezy 100%)
   * because both adapters defaulted to '' — and the gate then refused them as
   * NOT_DEVELOPMENT, a confident claim about a posting nobody read.
   */
  descriptionSource: z.enum(['LIST', 'DETAIL', 'MISSING']).optional(),
  /**
   * True when this crawl did NOT read the posting's body (SmartRecruiters reads details through a
   * rotating window; a detail request can fail). Ingest then keeps the stored description, its
   * provenance and the stored link instead of overwriting them with nothing; a new posting is
   * stored with an empty body and no provenance. Absent for every other adapter: unchanged.
   * Not MISSING, which means the body was sought and is genuinely unavailable.
   */
  descriptionUnread: z.literal(true).optional(),
  raw: z.unknown().optional(), // original payload, stored for reprocessing
});
export type NormalizedJob = z.infer<typeof NormalizedJobSchema>;

/** Board jobs (RemoteOK, HN...) also carry the company they belong to — flywheel input. */
export const BoardJobSchema = z.object({
  company: z.object({
    name: z.string().min(1),
    website: z.string().url().nullish(),
    /** Apply URL — the API detects the company's ATS from this and starts direct crawls. */
    atsHintUrl: z.string().url().nullish(),
    /**
     * Source-provided company key (e.g. FreeHire `company_slug`). Identity
     * evidence under ADR-11, kept even though it fragments like a name
     * (`zensar` vs `zensar-technologies`) — it is corroboration, never a
     * canonical id.
     */
    sourceSlug: z.string().nullish(),
  }),
  job: NormalizedJobSchema,
});
export type BoardJob = z.infer<typeof BoardJobSchema>;

/**
 * The job boards CareerOS crawls: one name per `crawl_runs.source`. The workers' crawl-board queue and
 * the API's `POST /internal/boards/failed` both take their names from here, so a typo cannot record a
 * run for a source that does not exist.
 */
export const BOARD_SOURCES = [
  'remoteok',
  'hn-hiring',
  'adzuna',
  'jooble',
  'freehire',
] as const;
export const BoardSourceSchema = z.enum(BOARD_SOURCES);
export type BoardSource = z.infer<typeof BoardSourceSchema>;
