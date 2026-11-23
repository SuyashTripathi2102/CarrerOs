import { JobsService } from './jobs.service';

/**
 * Stale-job suppression, phase A: job details stay reachable for every job, and
 * say how fresh the last sighting is instead of implying the job is open.
 */
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

function serviceReturning(job: Record<string, unknown> | null) {
  return new JobsService({ findById: () => Promise.resolve(job) } as never);
}

describe('JobsService.get freshness', () => {
  it('returns an unverified job, labelled, with all its fields', async () => {
    const job = {
      id: 'j1',
      title: 'Fictional Role',
      status: 'ACTIVE',
      lastSeenAt: hoursAgo(24 * 4),
    };
    await expect(serviceReturning(job).get('j1')).resolves.toMatchObject({
      id: 'j1',
      title: 'Fictional Role',
      freshness: 'UNVERIFIED',
      lastSeenLabel: 'last seen 4 days ago',
      lastSeenClockSkew: false,
    });
  });

  it('returns a recently seen job as RECENTLY_SEEN', async () => {
    const job = { id: 'j2', status: 'ACTIVE', lastSeenAt: hoursAgo(3) };
    await expect(serviceReturning(job).get('j2')).resolves.toMatchObject({
      freshness: 'RECENTLY_SEEN',
      lastSeenLabel: 'last seen 3 h ago',
    });
  });

  it('returns an EXPIRED job as EXPIRED, still reachable', async () => {
    const job = { id: 'j5', status: 'EXPIRED', lastSeenAt: hoursAgo(1) };
    await expect(serviceReturning(job).get('j5')).resolves.toMatchObject({
      freshness: 'EXPIRED',
    });
  });

  it('returns a REMOVED job as CLOSED, still reachable', async () => {
    const job = { id: 'j3', status: 'REMOVED', lastSeenAt: hoursAgo(1) };
    await expect(serviceReturning(job).get('j3')).resolves.toMatchObject({
      freshness: 'CLOSED',
    });
  });

  it('flags a future lastSeenAt instead of showing a negative age', async () => {
    const job = {
      id: 'j4',
      status: 'ACTIVE',
      lastSeenAt: new Date(Date.now() + 7_200_000),
    };
    await expect(serviceReturning(job).get('j4')).resolves.toMatchObject({
      freshness: 'RECENTLY_SEEN',
      lastSeenLabel: 'last seen within the hour',
      lastSeenClockSkew: true,
    });
  });

  it('still 404s for a missing job', async () => {
    await expect(serviceReturning(null).get('nope')).rejects.toThrow(
      'Job not found',
    );
  });
});
