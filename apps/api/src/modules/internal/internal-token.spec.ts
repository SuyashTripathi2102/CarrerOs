import { isValidInternalToken } from './internal-token';

describe('isValidInternalToken', () => {
  const expected = 'a'.repeat(32);

  it('accepts the exact token', () => {
    expect(isValidInternalToken(expected, expected)).toBe(true);
  });

  it.each([
    ['a wrong token of the same length', 'b'.repeat(32)],
    ['a shorter token', 'a'.repeat(31)],
    ['a longer token', 'a'.repeat(33)],
    ['an empty string', ''],
    ['an array of headers', [expected]],
    ['no header', undefined],
  ])('refuses %s', (_, provided) => {
    expect(isValidInternalToken(provided, expected)).toBe(false);
  });

  it('never matches when no token is configured, not even an empty header', () => {
    expect(isValidInternalToken('', '')).toBe(false);
    expect(isValidInternalToken('', undefined)).toBe(false);
    expect(isValidInternalToken('x', undefined)).toBe(false);
  });
});
