import { ApiClient } from './api-client';

/**
 * The workers must refuse a missing, empty or invalid API_URL instead of
 * falling back to http://localhost:3001/api, the LIVE API on this machine.
 * Values are fictional; fetch is replaced, so no request leaves the test.
 */
describe('ApiClient configuration', () => {
  const saved = {
    url: process.env.API_URL,
    token: process.env.INTERNAL_API_TOKEN,
  };
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn(() =>
      Promise.resolve(new Response('[]', { status: 200 })),
    );
    global.fetch = fetchMock;
    process.env.INTERNAL_API_TOKEN = 'fictional-token';
  });

  afterEach(() => {
    global.fetch = realFetch;
    for (const [key, value] of [
      ['API_URL', saved.url],
      ['INTERNAL_API_TOKEN', saved.token],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it.each([
    ['missing', undefined, 'API_URL is not set'],
    ['empty', '', 'API_URL is empty'],
    ['whitespace', '   ', 'API_URL is empty'],
    ['invalid', 'not a url', 'API_URL is not a valid URL'],
    [
      'wrong scheme',
      'redis://127.0.0.1:3101/api',
      'API_URL must use http: or https:',
    ],
  ])(
    '%s: refuses to construct, and no request is made',
    (_label, value, message) => {
      if (value === undefined) delete process.env.API_URL;
      else process.env.API_URL = value;
      expect(() => new ApiClient()).toThrow(message);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('uses exactly the API_URL given', async () => {
    process.env.API_URL = 'http://127.0.0.1:3101/api';
    await new ApiClient().getCompaniesDue();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:3101/api/internal/companies/due',
      expect.anything(),
    );
  });

  it('still requires INTERNAL_API_TOKEN', () => {
    process.env.API_URL = 'http://127.0.0.1:3101/api';
    delete process.env.INTERNAL_API_TOKEN;
    expect(() => new ApiClient()).toThrow('INTERNAL_API_TOKEN is not set');
  });
});
