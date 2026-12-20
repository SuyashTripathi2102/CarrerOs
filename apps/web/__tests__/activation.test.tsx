import { Suspense } from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import ReviewProfile from '@/app/resumes/[versionId]/page';
import Changes from '@/app/resumes/[versionId]/changes/page';

jest.mock('@/lib/api');
const mocked = jest.mocked(api);

const PAUSED =
  'AI calls paused: the credit period ended (2026-01-01) and the post-credit budget is 0';

const profile = {
  fullName: 'Fictional Person',
  email: null,
  phone: null,
  headline: 'Backend developer',
  totalYearsExperience: 2,
  targetRoles: ['Backend Engineer'],
  skills: ['Node.js'],
  experience: [],
  projects: [],
  education: [],
  summaryForMatching: 'Fictional summary.',
  suggestedSkills: [],
};

/** The pages read their route params with use(), so they render inside Suspense. */
async function show(page: React.ReactElement) {
  await act(async () => {
    render(<Suspense fallback={null}>{page}</Suspense>);
  });
}
const params = Promise.resolve({ versionId: 'v2' });

beforeEach(() => {
  jest.resetAllMocks();
});

describe('Activation: says re-scoring needs AI budget, never that it is under way', () => {
  it('the note under the button and the screen after activating', async () => {
    const user = userEvent.setup();
    mocked.apiGet.mockResolvedValue(profile);
    mocked.apiPut.mockResolvedValue({
      warnings: [],
      unsupportedSkills: [],
      rescoreRequired: false,
    });
    mocked.apiPost.mockResolvedValue({ activated: true, reconciliationQueued: true });
    await show(<ReviewProfile params={params} />);

    expect(
      await screen.findByText(
        'Activating re-scores every actionable job against this resume while AI budget is available, and keeps the old scores for comparison.',
      ),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save corrections' }));
    await user.click(screen.getByRole('button', { name: 'Confirm & activate' }));

    expect(await screen.findByRole('heading', { name: 'Resume activated' })).toBeInTheDocument();
    expect(mocked.apiPost).toHaveBeenCalledWith('/resumes/versions/v2/activate', {});
    expect(
      screen.getByText(
        'CareerOS re-scores every actionable job against this resume while AI budget is available. Jobs you were already told about will not be re-sent unless a job moved up to APPLY.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/being re-scored|a few minutes|around 300 jobs/)).toBeNull();
    expect(screen.getByRole('link', { name: 'See what changed' })).toHaveAttribute(
      'href',
      '/resumes/v2/changes',
    );
  });
});

describe('What changed: a run refused for want of AI budget is waiting, not failed', () => {
  it('names the reason, says no job was re-scored, and offers Try again', async () => {
    const user = userEvent.setup();
    const waiting = {
      status: 'waiting',
      reconciledAt: '2026-12-20T10:00:00.000Z',
      error: null,
      waiting: PAUSED,
      report: null,
    };
    mocked.apiGet.mockResolvedValue(waiting);
    mocked.apiPost.mockResolvedValue({ queued: true });
    await show(<Changes params={params} />);

    expect(
      await screen.findByRole('heading', { name: 'Re-scoring is waiting for AI budget' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Your resume is active, but no job has been re-scored against it yet.'),
    ).toBeInTheDocument();
    expect(screen.getByText(PAUSED)).toHaveClass('border-amber-900');
    expect(
      screen.getByText(
        'Once AI budget is available, CareerOS scores jobs against this resume on its regular schedule, and you can try this re-score again.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('Re-scoring failed')).toBeNull();
    expect(screen.queryByText(/some jobs simply were not re-scored/)).toBeNull();

    const asked = mocked.apiGet.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mocked.apiPost).toHaveBeenCalledWith('/resumes/versions/v2/reconcile', {});
    // Asked again, and still waiting while there is no budget.
    expect(
      await screen.findByRole('heading', { name: 'Re-scoring is waiting for AI budget' }),
    ).toBeInTheDocument();
    expect(mocked.apiGet.mock.calls.length).toBeGreaterThan(asked);
  });

  it('a real failure still shows the red failure screen, as before', async () => {
    mocked.apiGet.mockResolvedValue({
      status: 'failed',
      reconciledAt: '2026-12-20T10:00:00.000Z',
      error: 'fictional database error',
      waiting: null,
      report: null,
    });
    await show(<Changes params={params} />);

    expect(await screen.findByRole('heading', { name: 'Re-scoring failed' })).toBeInTheDocument();
    expect(screen.getByText('fictional database error')).toHaveClass('border-red-900');
    expect(screen.getByRole('button', { name: 'Retry re-scoring' })).toBeInTheDocument();
    expect(screen.queryByText('Re-scoring is waiting for AI budget')).toBeNull();
  });
});
