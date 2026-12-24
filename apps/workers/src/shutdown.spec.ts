import { closeWorkersThenResources, shutdownWorkers } from './shutdown';

/**
 * S1 (2026-12-22): the cursor connection is closed only after every worker has closed (BullMQ's
 * close waits for in-flight jobs, a crawl's afterSync included). Fake workers; no Redis.
 */
describe('closeWorkersThenResources', () => {
  it('closes every worker first, then each resource in order', async () => {
    const events: string[] = [];
    const worker = (name: string, ms: number) => ({
      close: () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            events.push(`${name} closed`);
            resolve();
          }, ms),
        ),
    });
    await closeWorkersThenResources(
      [worker('slow worker', 30), worker('fast worker', 1)],
      [
        () => {
          events.push('cursor connection closed');
          return Promise.resolve();
        },
        () => {
          events.push('second resource closed');
          return Promise.resolve();
        },
      ],
    );
    expect(events).toEqual([
      'fast worker closed',
      'slow worker closed',
      'cursor connection closed',
      'second resource closed',
    ]);
  });

  it('does not close the resources if a worker fails to close', async () => {
    const closed: string[] = [];
    await expect(
      closeWorkersThenResources(
        [{ close: () => Promise.reject(new Error('stuck')) }],
        [
          () => {
            closed.push('cursor');
            return Promise.resolve();
          },
        ],
      ),
    ).rejects.toThrow('stuck');
    expect(closed).toEqual([]);
  });
});

describe('shutdownWorkers: the signal handler never leaves the process running', () => {
  it('exits 0 after every worker and resource has closed', async () => {
    const events: string[] = [];
    await shutdownWorkers(
      [{ close: () => (events.push('worker closed'), Promise.resolve()) }],
      [() => (events.push('cursor closed'), Promise.resolve())],
      (code) => events.push(`exit ${code}`),
      { error: () => undefined },
    );
    expect(events).toEqual(['worker closed', 'cursor closed', 'exit 0']);
  });

  it('exits 1 at once if a worker fails to close, even with a network error the process guard would survive', async () => {
    const events: string[] = [];
    const refused = Object.assign(
      new Error('connect ECONNREFUSED 127.0.0.1:6379'),
      {
        code: 'ECONNREFUSED',
      },
    );
    const errors: unknown[] = [];
    await shutdownWorkers(
      [{ close: () => Promise.reject(refused) }],
      [() => (events.push('cursor closed'), Promise.resolve())],
      (code) => events.push(`exit ${code}`),
      { error: (...args: unknown[]) => errors.push(...args) },
    );
    expect(events).toEqual(['exit 1']); // the cursor connection is left open, the process ends
    expect(errors).toContain(refused);
  });
});
