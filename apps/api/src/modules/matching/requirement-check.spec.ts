import { decide } from '../notifications/decision';
import { MatchingService } from './matching.service';
import {
  SCORE_JD_CHARS,
  SNIPPET_SOURCES,
  readRequirements,
  storedRequirementCheck,
} from './requirement-check';

/** Fictional throughout. A posting the scoring call reads in full. */
const SHORT = 2_000;
const answer = (over: Record<string, unknown> = {}) => ({
  readable: true,
  mandatoryStated: true,
  missingMandatory: [] as unknown,
  missingOptional: [] as unknown,
  ...over,
});

describe('readRequirements: what one scoring answer means', () => {
  it('read, with both lists: missingSkills is both, in lower case', () => {
    expect(
      readRequirements(
        answer({ missingMandatory: ['Java'], missingOptional: ['Docker'] }),
        SHORT,
      ),
    ).toEqual({
      check: {
        status: 'READ',
        missingMandatory: ['Java'],
        missingOptional: ['Docker'],
      },
      missingSkills: ['java', 'docker'],
    });
  });

  it('read, nothing missing', () => {
    expect(readRequirements(answer(), SHORT)).toEqual({
      check: { status: 'READ', missingMandatory: [], missingOptional: [] },
      missingSkills: [],
    });
  });

  it('a posting that names no required technology', () => {
    expect(
      readRequirements(
        answer({ mandatoryStated: false, missingOptional: ['Docker'] }),
        SHORT,
      ),
    ).toEqual({
      check: { status: 'NONE_STATED', missingOptional: ['Docker'] },
      missingSkills: ['docker'],
    });
  });

  it('a technology in both lists is required', () => {
    expect(
      readRequirements(
        answer({
          missingMandatory: ['Kafka'],
          missingOptional: ['kafka', 'Docker'],
        }),
        SHORT,
      ).check,
    ).toEqual({
      status: 'READ',
      missingMandatory: ['Kafka'],
      missingOptional: ['Docker'],
    });
  });

  it('one name per spelling, but Django and Python stay two', () => {
    expect(
      readRequirements(
        answer({
          missingMandatory: [
            'Node.js',
            ' NodeJS ',
            'node js',
            'Django',
            'Python',
            '  ',
            '',
          ],
        }),
        SHORT,
      ).check,
    ).toEqual({
      status: 'READ',
      missingMandatory: ['Node.js', 'Django', 'Python'],
      missingOptional: [],
    });
  });

  it.each([
    ['no field at all', undefined],
    ['null', null],
    ['a list', []],
    ['a sentence', 'Java is required'],
    ['an empty object', {}],
    ['readable is not a yes or no', answer({ readable: 'yes' })],
    ['mandatoryStated is missing', answer({ mandatoryStated: undefined })],
    ['a list is missing', answer({ missingOptional: undefined })],
    ['a list is not a list', answer({ missingMandatory: 'Java' })],
    ['a list holds a number', answer({ missingMandatory: ['Java', 3] })],
    [
      '"none required" with required skills listed',
      answer({ mandatoryStated: false, missingMandatory: ['Java'] }),
    ],
  ])('fields missing: %s', (_why, raw) => {
    expect(readRequirements(raw, SHORT)).toEqual({
      check: { status: 'FIELDS_MISSING' },
      missingSkills: null,
    });
  });

  it('requirements the AI could not read are unreadable', () => {
    expect(readRequirements(answer({ readable: false }), SHORT)).toEqual({
      check: { status: 'UNREADABLE' },
      missingSkills: null,
    });
  });

  it('a posting longer than the scoring call reads is unreadable, however good the answer', () => {
    expect(readRequirements(answer(), SCORE_JD_CHARS + 1).check).toEqual({
      status: 'UNREADABLE',
    });
    expect(readRequirements(answer(), SCORE_JD_CHARS).check.status).toBe(
      'READ',
    );
  });

  it('a malformed answer on a long posting is still fields missing', () => {
    expect(readRequirements({}, SCORE_JD_CHARS + 1).check).toEqual({
      status: 'FIELDS_MISSING',
    });
  });
});

describe('readRequirements: a source that sends only a snippet (B19)', () => {
  it('a Jooble snippet is unreadable, however good the answer', () => {
    expect(readRequirements(answer(), 270, 'jooble')).toEqual({
      check: { status: 'UNREADABLE' },
      missingSkills: null,
    });
  });

  it('its length does not matter', () => {
    expect(readRequirements(answer(), 2_000, 'jooble').check).toEqual({
      status: 'UNREADABLE',
    });
  });

  it.each([
    ['no answer at all', undefined],
    ['null', null],
    ['an empty object', {}],
    ['wrong types', answer({ readable: 'yes', missingMandatory: 'Java' })],
    [
      'a self-contradicting answer',
      answer({ mandatoryStated: false, missingMandatory: ['Java'] }),
    ],
  ])(
    'a malformed or absent answer from it is still unreadable: %s',
    (_why, raw) => {
      expect(readRequirements(raw, 270, 'jooble')).toEqual({
        check: { status: 'UNREADABLE' },
        missingSkills: null,
      });
      // The same answer from another source fails validation as before.
      expect(readRequirements(raw, 270, 'greenhouse').check).toEqual({
        status: 'FIELDS_MISSING',
      });
    },
  );

  it.each([
    'greenhouse',
    'lever',
    'freehire',
    'remoteok',
    'adzuna',
    null,
    undefined,
  ])('another source (%s) is read as before', (source) => {
    expect(readRequirements(answer(), 270, source)).toEqual(
      readRequirements(answer(), 270),
    );
  });

  it('the snippet sources are exactly Jooble', () => {
    expect([...SNIPPET_SOURCES]).toEqual(['jooble']);
  });

  it('no answer, length or score makes a Jooble job APPLY', () => {
    const answers = [
      answer(),
      answer({ mandatoryStated: false }),
      answer({ missingOptional: ['Docker'] }),
      answer({ missingMandatory: ['Java'] }),
      answer({ readable: false }),
      {},
      undefined,
    ];
    for (const raw of answers)
      for (const chars of [0, 200, 270, SCORE_JD_CHARS, SCORE_JD_CHARS + 1]) {
        const { check, missingSkills } = readRequirements(raw, chars, 'jooble');
        expect(check).toEqual({ status: 'UNREADABLE' });
        expect(missingSkills).toBeNull();
        for (const opportunityScore of [60, 75, 90, 100]) {
          const d = decide({
            opportunityScore,
            resumeMatch: 95,
            missingSkills: [],
            modules: [],
            requirements: check,
            candidateSkills: ['Node.js'],
          });
          expect(d.verdict).toBe('CONSIDER');
          expect(d.skillHold).toBe(true);
        }
      }
  });
});

describe('storedRequirementCheck: a stored check, read back', () => {
  it.each([null, undefined])(
    '%s (scored before C3a) keeps the old rule',
    (v) => {
      expect(storedRequirementCheck(v)).toBeUndefined();
    },
  );

  it.each([
    answer({ missingMandatory: ['Java'], missingOptional: ['Docker'] }),
    answer({ mandatoryStated: false, missingOptional: ['Docker'] }),
    answer({ readable: false }),
    {},
  ])('what readRequirements stores reads back the same: %j', (raw) => {
    const { check } = readRequirements(raw, SHORT);
    expect(storedRequirementCheck(JSON.parse(JSON.stringify(check)))).toEqual(
      check,
    );
  });

  it.each([
    ['a string', 'READ'],
    ['a list', []],
    ['an unknown status', { status: 'MAYBE' }],
    ['READ without its lists', { status: 'READ' }],
    [
      'READ with a number in a list',
      { status: 'READ', missingMandatory: [1], missingOptional: [] },
    ],
    ['NONE_STATED without its list', { status: 'NONE_STATED' }],
  ])('anything else is fields missing: %s', (_why, v) => {
    expect(storedRequirementCheck(v)).toEqual({ status: 'FIELDS_MISSING' });
  });
});

describe('the scoring request, with a fake AI', () => {
  const resume = {
    summaryForMatching: 'Fictional backend developer.',
    skills: ['Node.js', { name: 'React.js' }],
    totalYearsExperience: 2,
  };
  const head = 'Fictional posting. '.repeat(400).slice(0, SCORE_JD_CHARS);
  const jobs = [
    {
      id: 'job-long',
      title: 'Backend Engineer',
      description: `${head}TAIL-NOT-SENT`,
    },
  ];

  async function request(reply: unknown) {
    const prompts: string[] = [];
    const llm = {
      generateJson: (prompt: string) => {
        prompts.push(prompt);
        return Promise.resolve(reply);
      },
    };
    const scoreBatch = (
      MatchingService.prototype as unknown as {
        scoreBatch: (r: unknown, j: unknown) => Promise<unknown>;
      }
    ).scoreBatch;
    const scores: unknown = await scoreBatch.call({ llm }, resume, jobs);
    return { prompt: prompts[0], scores };
  }

  it('sends the first 6,000 characters of each posting and asks for the requirements', async () => {
    const { prompt } = await request({ scores: [] });
    expect(prompt).toContain(head);
    expect(prompt).not.toContain('TAIL-NOT-SENT');
    for (const field of [
      'readable',
      'mandatoryStated',
      'missingMandatory',
      'missingOptional',
    ])
      expect(prompt).toContain(`"${field}"`);
    expect(prompt).toContain(
      '"one of X, Y or Z" is met when the candidate has any one of them',
    );
  });

  it('passes the answer on untouched for readRequirements, and drops unknown job ids', async () => {
    const requirements = answer({ missingMandatory: ['Java'] });
    const { scores } = await request({
      scores: [
        { jobId: 'job-long', overallScore: 80, requirements },
        { jobId: 'someone-else', overallScore: 99 },
      ],
    });
    expect(scores).toEqual([
      { jobId: 'job-long', overallScore: 80, requirements },
    ]);
  });
});
