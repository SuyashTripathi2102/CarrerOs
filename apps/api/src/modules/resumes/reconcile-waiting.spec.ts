import { AiSpendBlockedError } from '../ai/spend-policy';
import { ReconcileNotStartedError } from '../matching/matching.service';
import { ResumesProcessor } from './resumes.processor';
import { ResumesService } from './resumes.service';

/**
 * A reconcile run refused before it started, for want of AI budget, is waiting, not failed. Only
 * that refusal: any other error, an AI refusal included, is recorded as a failure, as before. No
 * database: Prisma is a fake that records its writes.
 */
const PAUSED =
  'AI calls paused: the credit period ended (2026-01-01) and the post-credit budget is 0';

function processorWith(outcome: () => Promise<unknown>) {
  const writes: { where: unknown; data: Record<string, unknown> }[] = [];
  const prisma = {
    resumeVersion: {
      update: (args: { where: unknown; data: Record<string, unknown> }) => {
        writes.push(args);
        return Promise.resolve({});
      },
    },
  };
  const processor = new ResumesProcessor(
    {} as never,
    prisma as never,
    { reconcileForUser: outcome } as never,
  );
  const run = () =>
    processor.process({
      name: 'reconcile',
      data: { resumeVersionId: 'v1', userId: 'u1' },
    } as never);
  return { run, writes };
}

describe('the reconcile job', () => {
  it('records a run refused before it started as waiting, and ends normally', async () => {
    const { run, writes } = processorWith(() =>
      Promise.reject(new ReconcileNotStartedError(PAUSED)),
    );
    await expect(run()).resolves.toEqual({ waiting: PAUSED });
    const at = writes[0]?.data.reconciledAt;
    expect(at).toBeInstanceOf(Date);
    expect(writes).toEqual([
      {
        where: { id: 'v1' },
        data: { reconciledAt: at, reconcileReport: { waiting: PAUSED } },
      },
    ]);
  });

  it.each([
    ['any other AI refusal', new AiSpendBlockedError(PAUSED), PAUSED],
    ['any other error', new Error('fictional failure'), 'fictional failure'],
  ])('records %s as a failure, as before', async (_what, err, message) => {
    const { run, writes } = processorWith(() => Promise.reject(err));
    await expect(run()).rejects.toBe(err);
    const at = writes[0]?.data.reconciledAt;
    expect(at).toBeInstanceOf(Date);
    expect(writes).toEqual([
      {
        where: { id: 'v1' },
        data: { reconciledAt: at, reconcileReport: { error: message } },
      },
    ]);
  });

  it('stores a completed run’s report, as before', async () => {
    const report = { inspected: 2, created: 2, failures: 0 };
    const { run, writes } = processorWith(() => Promise.resolve(report));
    await expect(run()).resolves.toBe(report);
    const at = writes[0]?.data.reconciledAt;
    expect(at).toBeInstanceOf(Date);
    expect(writes).toEqual([
      {
        where: { id: 'v1' },
        data: { reconciledAt: at, reconcileReport: report },
      },
    ]);
  });

  it('the refusal is still an AI refusal everywhere else: an HTTP 503 with the reason', () => {
    const err = new ReconcileNotStartedError(PAUSED);
    expect(err).toBeInstanceOf(AiSpendBlockedError);
    expect(err.getStatus()).toBe(503);
    expect(err.message).toBe(PAUSED);
  });
});

describe('reconcileReport', () => {
  const at = new Date('2026-12-20T10:00:00.000Z');
  const reportFor = (version: Record<string, unknown>) => {
    const prisma = {
      resumeVersion: {
        findFirst: () => Promise.resolve({ id: 'v1', ...version }),
      },
    };
    const service = new ResumesService(
      {} as never,
      {} as never,
      prisma as never,
      {} as never,
      {} as never,
    );
    return service.reconcileReport('u1', 'v1');
  };

  it('a run refused before it started is waiting, with the reason', async () => {
    await expect(
      reportFor({
        activatedAt: at,
        reconciledAt: at,
        reconcileReport: { waiting: PAUSED },
      }),
    ).resolves.toEqual({
      status: 'waiting',
      reconciledAt: at,
      error: null,
      waiting: PAUSED,
      report: null,
    });
  });

  it('a stored failure is failed, as before, including one written before this change', async () => {
    await expect(
      reportFor({
        activatedAt: at,
        reconciledAt: at,
        reconcileReport: { error: PAUSED },
      }),
    ).resolves.toEqual({
      status: 'failed',
      reconciledAt: at,
      error: PAUSED,
      waiting: null,
      report: null,
    });
  });

  it('complete, running and not activated read as before', async () => {
    const report = { inspected: 2, created: 2, failures: 1 };
    await expect(
      reportFor({ activatedAt: at, reconciledAt: at, reconcileReport: report }),
    ).resolves.toEqual({
      status: 'complete',
      reconciledAt: at,
      error: null,
      waiting: null,
      report,
    });
    await expect(
      reportFor({ activatedAt: at, reconciledAt: null, reconcileReport: null }),
    ).resolves.toMatchObject({
      status: 'running',
      waiting: null,
      report: null,
    });
    await expect(
      reportFor({
        activatedAt: null,
        reconciledAt: null,
        reconcileReport: null,
      }),
    ).resolves.toMatchObject({
      status: 'not-activated',
      waiting: null,
      report: null,
    });
  });
});
