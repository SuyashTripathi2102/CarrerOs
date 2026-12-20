import { render, screen } from '@testing-library/react';
import * as api from '@/lib/api';
import JobPage from '@/app/jobs/[id]/page';
import BrowsePage from '@/app/browse/page';

jest.mock('@/lib/api');
jest.mock('next/navigation', () => ({ useParams: () => ({ id: 'job-1' }) }));
const mocked = jest.mocked(api);

/**
 * The badge on the two pages that show jobs. Freshness comes from the API
 * response; no job is hidden or reordered because of it. All data is fictional.
 */
const now = new Date().toISOString();
const job = (extra: Record<string, unknown> = {}) => ({
  id: 'job-1',
  title: 'Fictional Engineer',
  description: 'Build fictional services.',
  url: 'https://careers.example.invalid/jobs/1',
  location: 'Exampleville',
  workMode: 'REMOTE',
  salaryMin: null,
  salaryMax: null,
  currency: null,
  postedAt: now,
  firstSeenAt: now,
  company: { name: 'Example Co', website: null, careerPageUrl: null, atsProvider: 'GREENHOUSE' },
  skills: [],
  ...extra,
});

const detail = {
  userYears: 2,
  careerPath: null,
  whatIf: [],
  atsKeywords: null,
  company: null,
  verdict: null,
  classification: null,
  specialization: null,
};

beforeEach(() => {
  jest.resetAllMocks();
  mocked.apiPost.mockResolvedValue(undefined);
});

describe('job details', () => {
  function serve(jobResult: unknown) {
    mocked.apiGet.mockImplementation((path: string) => {
      if (path === '/jobs/job-1') return Promise.resolve(jobResult);
      if (path === '/matches/detail/job-1') return Promise.resolve(detail);
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
  }

  it('shows the API freshness and its last-seen text under the title', async () => {
    serve(job({ freshness: 'UNVERIFIED', lastSeenLabel: 'last seen 4 days ago' }));
    render(<JobPage />);

    expect(await screen.findByRole('heading', { name: 'Fictional Engineer' })).toBeInTheDocument();
    const badge = screen.getByTestId('freshness-badge');
    expect(badge).toHaveTextContent('Not recently verified');
    expect(badge).toHaveTextContent('last seen 4 days ago');
  });

  it('still shows a removed job, labelled', async () => {
    serve(job({ freshness: 'CLOSED', lastSeenLabel: 'last seen 9 days ago' }));
    render(<JobPage />);

    expect(await screen.findByRole('heading', { name: 'Fictional Engineer' })).toBeInTheDocument();
    expect(screen.getByTestId('freshness-badge')).toHaveTextContent('Removed from source');
  });

  it('renders the page with no badge when the API sends no freshness', async () => {
    serve(job());
    render(<JobPage />);

    expect(await screen.findByRole('heading', { name: 'Fictional Engineer' })).toBeInTheDocument();
    expect(screen.queryByTestId('freshness-badge')).not.toBeInTheDocument();
  });
});

describe('browse', () => {
  const item = (jobId: string, title: string, freshness?: string) => ({
    jobId,
    title,
    company: 'Example Co',
    location: 'Exampleville',
    workMode: 'REMOTE',
    url: `https://careers.example.invalid/${jobId}`,
    country: 'IN',
    postedAt: now,
    ageDays: 1,
    fit: 80,
    applied: false,
    verdict: 'APPLY',
    state: 'APPLY',
    opportunity: 85,
    matchSignal: 80,
    competition: 'LOW',
    factors: [],
    watched: false,
    referral: 'NONE',
    ...(freshness === undefined ? {} : { freshness }),
  });

  it('labels each row from the API and keeps every row, in order, whatever its freshness', async () => {
    mocked.apiGet.mockResolvedValue({
      resumeReady: true,
      items: [
        item('a', 'Seen Role', 'RECENTLY_SEEN'),
        item('b', 'Stale Role', 'UNVERIFIED'),
        item('c', 'Older API Role'),
      ],
    });
    render(<BrowsePage />);

    // Every row is rendered: none is hidden because of its freshness.
    const titles = await screen.findAllByText(/^(Seen Role|Stale Role|Older API Role)$/);
    expect(titles.map((t) => t.textContent)).toEqual(['Seen Role', 'Stale Role', 'Older API Role']);

    // One badge per row that has a state, in row order; the older-API row has none.
    const badges = screen.getAllByTestId('freshness-badge');
    expect(badges.map((b) => b.getAttribute('data-freshness'))).toEqual(['RECENTLY_SEEN', 'UNVERIFIED']);
    expect(badges.map((b) => b.textContent)).toEqual(['Recently seen', 'Not recently verified']);
  });
});
