/** The real crawl-company worker attaches the failure recorder (B2). BullMQ and Redis are mocked. */
const listeners: string[] = [];
jest.mock('bullmq', () => ({
  Worker: jest.fn().mockImplementation(() => ({
    on: (event: string) => {
      listeners.push(event);
    },
  })),
}));
jest.mock('../queues/connection', () => ({
  createRedisConnection: () => ({}),
}));

import { startCrawlCompanyWorker } from './crawl-company.processor';

it('startCrawlCompanyWorker listens for failed jobs', () => {
  startCrawlCompanyWorker({} as never);
  expect(listeners).toContain('failed');
});
