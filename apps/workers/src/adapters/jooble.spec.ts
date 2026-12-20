import { isUntrustedSource, mapJoobleJobs, sourceHost } from './jooble';

describe('mapJoobleJobs', () => {
  const base = {
    id: 987,
    title: 'Node.js Developer',
    company: 'Acme Tech',
    location: 'Bengaluru',
    snippet: 'Build <b>APIs</b> with Node &amp; React',
    link: 'https://jooble.org/desc/123',
    updated: '2026-07-25T00:00:00Z',
  };

  it('normalises a dev role into a BoardJob (India, cleaned snippet)', () => {
    const [j] = mapJoobleJobs([base]);
    expect(j.company.name).toBe('Acme Tech');
    expect(j.job.externalId).toBe('jooble-987');
    expect(j.job.country).toBe('IN');
    expect(j.job.description).toBe('Build APIs with Node & React');
    expect(j.job.url).toBe('https://jooble.org/desc/123');
  });

  it('drops rows missing a company or a valid link (no ghost companies)', () => {
    const jobs = mapJoobleJobs([
      base,
      { ...base, id: 2, company: undefined },
      { ...base, id: 3, link: 'not-a-url' },
    ]);
    expect(jobs).toHaveLength(1);
  });

  it('drops non-dev roles and dedupes by id', () => {
    const jobs = mapJoobleJobs([
      base,
      base,
      { ...base, id: 5, title: 'Sales Manager' },
    ]);
    expect(jobs.map((j) => j.job.externalId)).toEqual(['jooble-987']);
  });

  it('drops listings from an untrusted source, and keeps the same listing from a real one', () => {
    const jobs = mapJoobleJobs([
      { ...base, id: 10, source: 'fiondr.com' },
      { ...base, id: 11, source: 'https://www.FIONDR.com/jobs/1' },
      { ...base, id: 12, source: 'jobs.fiondr.com' },
      { ...base, id: 13, source: 'boards.greenhouse.io' },
      { ...base, id: 14 },
      { ...base, id: 15, source: 'https://www.FIONDR.com./jobs/2' },
      { ...base, id: 16, source: 'notfiondr.com.' },
    ]);
    expect(jobs.map((j) => j.job.externalId)).toEqual([
      'jooble-13',
      'jooble-14',
      'jooble-16',
    ]);
  });
});

describe('untrusted Jooble sources', () => {
  it.each([
    ['fiondr.com', true],
    ['FIONDR.COM', true],
    ['www.fiondr.com', true],
    ['https://fiondr.com/x?y=1', true],
    ['careers.fiondr.com', true],
    ['notfiondr.com', false],
    ['fiondr.com.example.org', false],
    ['boards.greenhouse.io', false],
    ['', false],
    [undefined, false],
    // A trailing DNS dot names the same domain, so it must not bypass the filter.
    ['fiondr.com.', true],
    ['www.fiondr.com.', true],
    ['FIONDR.COM.', true],
    ['WWW.FIONDR.COM.', true],
    ['careers.fiondr.com.', true],
    ['https://fiondr.com./x?y=1', true],
    ['https://WWW.Fiondr.Com.:443/jobs/1', true],
    ['fiondr.com..', true],
    ['notfiondr.com.', false],
    ['fiondr.com.example.org.', false],
    ['boards.greenhouse.io.', false],
    ['.', false],
  ])('%s -> %s', (source, untrusted) => {
    expect(isUntrustedSource(source)).toBe(untrusted);
  });

  it('reduces a source to its bare host', () => {
    expect(sourceHost('https://www.Example.com:443/a/b?c')).toBe('example.com');
    expect(sourceHost(undefined)).toBe('');
  });

  it('drops a trailing DNS dot from the host', () => {
    expect(sourceHost('fiondr.com.')).toBe('fiondr.com');
    expect(sourceHost('https://www.Example.com.:443/a')).toBe('example.com');
    expect(sourceHost('notfiondr.com.')).toBe('notfiondr.com');
  });
});
