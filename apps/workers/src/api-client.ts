import type {
  BoardJob,
  BoardSource,
  CompanyCandidate,
  DiscoveryResult,
  NormalizedJob,
} from '@careeros/shared';
import { HTTP_PROTOCOLS, requireServiceUrl } from '@careeros/shared';

/**
 * The workers' only write path — everything goes through the API's internal
 * endpoints (shared-secret header). Workers never touch Postgres directly.
 *
 * API_URL has no default: on this machine the old one
 * (http://localhost:3001/api) was the LIVE API, so a worker started with an
 * incomplete environment wrote to production. A missing, empty or malformed
 * API_URL now throws before any request.
 */
export class ApiClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor() {
    this.baseUrl = requireServiceUrl(
      'API_URL',
      process.env.API_URL,
      HTTP_PROTOCOLS,
    );
    const token = process.env.INTERNAL_API_TOKEN;
    if (!token) throw new Error('INTERNAL_API_TOKEN is not set');
    this.token = token;
  }

  getCompaniesDue(): Promise<CompanyDue[]> {
    return this.request('GET', '/internal/companies/due');
  }

  /**
   * One turn of the evaluation conveyor belt. `cap` is the per-user batch size
   * for this tick, so the schedule controls LLM spend directly.
   */
  reconcileMatches(cap: number): Promise<{
    users: number;
    scored: number;
    apply: number;
    skipped?: string;
  }> {
    return this.request('POST', `/internal/matches/reconcile?cap=${cap}`);
  }

  triggerDailyBrief(): Promise<{ sent: number; skipped?: number }> {
    return this.request('POST', '/internal/daily-brief');
  }

  triggerConsiderDigest(): Promise<{ sent: number }> {
    return this.request('POST', '/internal/daily-brief/consider-digest');
  }

  recomputeSourceTrust(): Promise<{ sources: number }> {
    return this.request('POST', '/internal/source-trust/recompute');
  }

  /** Re-enqueue jobs whose embed enqueue was lost. Returns 0/0 when healthy. */
  reconcileEmbeddings(): Promise<{ stranded: number; enqueued: number }> {
    return this.request('POST', '/internal/embeddings/reconcile');
  }

  deriveCompanySignals(): Promise<{ companies: number }> {
    return this.request('POST', '/internal/intelligence/derive-signals');
  }

  syncCompanyJobs(
    companyId: string,
    source: string,
    jobs: NormalizedJob[],
    boardComplete = true,
  ): Promise<SyncResult> {
    return this.request('POST', `/internal/companies/${companyId}/jobs/sync`, {
      source,
      jobs,
      boardComplete,
    });
  }

  /**
   * ACTIVE jobs whose body is too thin to judge but which carry their own
   * absolute URL — the evidence exists and was never fetched.
   */
  hydrationDue(limit: number): Promise<
    {
      id: string;
      externalId: string;
      source: string;
      url: string;
      description: string;
    }[]
  > {
    return this.request('GET', `/internal/jobs/hydration-due?limit=${limit}`);
  }

  /**
   * Update description + provenance on jobs that already exist. Cannot insert,
   * cannot retire — see IngestService.repairDescriptions.
   */
  repairDescriptions(
    source: string,
    updates: {
      externalId: string;
      description: string;
      descriptionSource: string;
    }[],
  ): Promise<{
    matched: number;
    changed: number;
    unchanged: number;
    notFound: number;
  }> {
    return this.request('POST', '/internal/jobs/repair-descriptions', {
      source,
      updates,
    });
  }

  /**
   * @param source          where the JOB came from (acquiredFrom)
   * @param discoverySource what introduced the COMPANY (discoveredBy), when it
   *                        differs from the board. Omit when the board is both.
   */
  ingestBoardJobs(
    source: string,
    entries: BoardJob[],
    discoverySource?: string,
  ): Promise<SyncResult> {
    return this.request('POST', '/internal/boards/ingest', {
      source,
      entries,
      ...(discoverySource ? { discoverySource } : {}),
    });
  }

  /** A company crawl that failed in the worker, recorded as a FAILED crawl run. */
  recordCompanyFailure(
    companyId: string,
    source: string,
    reason: string,
  ): Promise<{ crawlRunId: string }> {
    return this.request(
      'POST',
      `/internal/companies/${companyId}/crawl-failed`,
      {
        source,
        reason: reason.slice(0, 300),
      },
    );
  }

  /** `reason` must hold codes and counts only, never a request URL (keys live in some). */
  recordBoardFailure(
    source: BoardSource,
    reason: string,
  ): Promise<{ crawlRunId: string }> {
    return this.request('POST', '/internal/boards/failed', {
      source,
      reason: reason.slice(0, 300),
    });
  }

  // ── Company Discovery Engine ──

  getDiscoveryDue(limit: number): Promise<DiscoveryDueCompany[]> {
    return this.request('GET', `/internal/discovery/due?limit=${limit}`);
  }

  getCareerPagesDue(limit: number): Promise<CareerPageDue[]> {
    return this.request(
      'GET',
      `/internal/discovery/career-pages/due?limit=${limit}`,
    );
  }

  storeSnapshot(snapshot: SnapshotInput): Promise<{ ok: boolean }> {
    return this.request('POST', '/internal/discovery/snapshot', snapshot);
  }

  getReplayDue(version: string, limit: number): Promise<ReplaySnapshot[]> {
    return this.request(
      'GET',
      `/internal/discovery/snapshots/replay-due?version=${encodeURIComponent(version)}&limit=${limit}`,
    );
  }

  recordExtractionRun(metrics: ExtractionRunMetrics): Promise<{ ok: boolean }> {
    return this.request('POST', '/internal/discovery/extraction-run', metrics);
  }

  flagForRender(companyIds: string[]): Promise<{ flagged: number }> {
    return this.request('POST', '/internal/discovery/flag-render', {
      companyIds,
    });
  }

  getRenderDue(limit: number): Promise<CareerPageDue[]> {
    return this.request('GET', `/internal/discovery/render/due?limit=${limit}`);
  }

  applyDiscoveryResult(
    companyId: string,
    result: DiscoveryResult,
  ): Promise<{ stage: string }> {
    return this.request(
      'POST',
      `/internal/discovery/${companyId}/result`,
      result,
    );
  }

  async bulkDiscover(
    source: string,
    candidates: CompanyCandidate[],
  ): Promise<{ created: number; merged: number }> {
    // The endpoint validates <=5000 items per request. A 24-city Places sweep
    // sends ~6,000, so one POST 400s and the whole sweep inserts nothing
    // (2026-07-11). Chunk it — smaller batches also keep each request fast and
    // let a partial failure lose one chunk, not the run.
    const CHUNK = 500;
    let created = 0;
    let merged = 0;
    for (let i = 0; i < candidates.length; i += CHUNK) {
      const batch = candidates.slice(i, i + CHUNK);
      const res = await this.request<{ created: number; merged: number }>(
        'POST',
        '/internal/discovery/bulk',
        { source, candidates: batch },
      );
      created += res.created;
      merged += res.merged;
    }
    return { created, merged };
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-internal-token': this.token,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `API ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`,
      );
    }
    return (await res.json()) as T;
  }
}

export interface DiscoveryDueCompany {
  id: string;
  name: string;
  website: string | null;
  careerPageUrl: string | null;
  discoveryStage: string;
}

export interface CareerPageDue {
  id: string;
  name: string;
  careerPageUrl: string;
}

export interface SnapshotInput {
  companyId: string;
  url: string;
  html: string;
  extractorVersion: string;
  confidence: number;
  jobsAccepted: number;
  candidateCount: number;
}

export interface ReplaySnapshot {
  companyId: string;
  name: string;
  url: string;
  html: string;
}

export interface ExtractionRunMetrics {
  kind: 'live' | 'replay' | 'render';
  extractorVersion: string;
  companiesQueued: number;
  fetched: number;
  fetchFailed: number;
  pagesWithJobs: number;
  jobsExtracted: number;
  jobsIngested: number;
  duplicates: number;
  snapshotted: number;
  avgConfidence: number;
  avgFetchMs: number;
  avgParseMs: number;
  totalMs: number;
  rejections: Record<string, number>;
}

export interface CompanyDue {
  id: string;
  name: string;
  atsProvider: string; // e.g. 'GREENHOUSE', 'LEVER', 'ASHBY'
  atsIdentifier: string;
}

export interface SyncResult {
  crawlRunId: string;
  found: number;
  created: number;
  updated: number;
  removed: number;
  duplicates?: number;
}
