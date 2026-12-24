/** The real crawl-company worker attaches the failure recorder (B2). BullMQ and Redis are mocked. */
const listeners: string[] = [];
jest.mock('bullmq', () => ({
  Worker: jest.fn().mockImplementation(() => ({
    on: (event: string) => {
      listeners.push(event);
    },
  })),
}));
// S1 (2026-12-22): the SmartRecruiters cursor has its own command connection; a fake here.
const mockCursorConnection = {
  quit: jest.fn(() => Promise.resolve('OK')),
  disconnect: jest.fn(),
};
const mockCreateCommand = jest.fn((_ms: number) => mockCursorConnection);
jest.mock('../queues/connection', () => ({
  createRedisConnection: () => ({}),
  createCommandRedisConnection: (ms: number) => mockCreateCommand(ms),
}));

import {
  closeCrawlCompanyCursor,
  startCrawlCompanyWorker,
} from './crawl-company.processor';
import { CURSOR_COMMAND_TIMEOUT_MS } from '../adapters/sr-detail-cursor';

it('startCrawlCompanyWorker listens for failed jobs', () => {
  startCrawlCompanyWorker({} as never);
  expect(listeners).toContain('failed');
});

describe('S1: the cursor connection, from worker start to shutdown', () => {
  beforeEach(async () => {
    await closeCrawlCompanyCursor(); // whatever an earlier test opened
    mockCursorConnection.quit.mockClear();
    mockCursorConnection.disconnect.mockClear();
    mockCreateCommand.mockClear();
  });

  it('is opened at worker start, with the bounded command timeout', () => {
    startCrawlCompanyWorker({} as never);
    expect(mockCreateCommand).toHaveBeenCalledWith(CURSOR_COMMAND_TIMEOUT_MS);
  });

  it('is closed once by closeCrawlCompanyCursor; a second call does nothing', async () => {
    startCrawlCompanyWorker({} as never);
    await closeCrawlCompanyCursor();
    await closeCrawlCompanyCursor();
    expect(mockCursorConnection.quit).toHaveBeenCalledTimes(1);
    expect(mockCursorConnection.disconnect).not.toHaveBeenCalled();
  });

  it('is disconnected if quitting fails (Redis already gone)', async () => {
    startCrawlCompanyWorker({} as never);
    mockCursorConnection.quit.mockImplementationOnce(() =>
      Promise.reject(new Error('Connection is closed.')),
    );
    await closeCrawlCompanyCursor();
    expect(mockCursorConnection.disconnect).toHaveBeenCalledTimes(1);
  });
});
