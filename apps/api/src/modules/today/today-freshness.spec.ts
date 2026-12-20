import { TodayService } from './today.service';

/**
 * Stale-job suppression, phase A, wired through TodayService: of two evaluated
 * APPLYs in the feed, only the recently seen one becomes an "Apply to X" action.
 * Prisma and the matching feed are fakes; all data is fictional.
 */
const feedItem = (
  jobId: string,
  company: string,
  freshness: 'RECENTLY_SEEN' | 'UNVERIFIED',
) => ({
  jobId,
  title: 'Fictional Engineer',
  company,
  location: 'Exampleville',
  workMode: 'REMOTE',
  url: `https://jobs.example.invalid/${jobId}`,
  country: 'IN',
  postedAt: new Date(),
  lastSeenAt: new Date(),
  freshness,
  ageDays: 2,
  fit: 80,
  applied: false,
  verdict: 'APPLY',
  state: 'APPLY',
  opportunity: 85,
  matchSignal: 80,
  competition: 'LOW',
  factors: [{ label: 'strong fit', delta: 5 }],
  watched: false,
  referral: 'NONE',
});

function fakePrisma() {
  const model = new Proxy(
    {},
    {
      get: (_t, method: string) => () =>
        Promise.resolve(
          method === 'findMany' ? [] : method === 'count' ? 0 : null,
        ),
    },
  );
  return new Proxy({}, { get: () => model });
}

describe('TodayService: apply actions only for recently seen jobs', () => {
  it('turns the recently seen APPLY into an action and leaves the unverified one out', async () => {
    const matching = {
      browseByFit: () =>
        Promise.resolve({
          resumeReady: true,
          items: [
            feedItem('job-stale', 'Stale Co', 'UNVERIFIED'),
            feedItem('job-fresh', 'Fresh Co', 'RECENTLY_SEEN'),
          ],
        }),
    };
    const service = new TodayService(fakePrisma() as never, matching as never);

    const today = await service.today('user-1');
    const applyTitles = today.actions
      .filter((a) => a.kind === 'APPLY')
      .map((a) => a.title);

    expect(applyTitles).toContain('Apply to Fresh Co');
    expect(applyTitles).not.toContain('Apply to Stale Co');
  });
});
