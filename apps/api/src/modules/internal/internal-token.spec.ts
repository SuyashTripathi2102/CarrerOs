import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isValidInternalToken } from './internal-token';
import { InternalTokenGuard } from './internal-token.guard';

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

  // Character count and UTF-8 byte length differ for non-ASCII text; timingSafeEqual throws on
  // buffers of different lengths, so these must be refused without an exception.
  it.each([
    ['the same character count, one more byte (é)', 'é' + 'a'.repeat(31)],
    [
      'the same UTF-16 length, two more bytes (an emoji)',
      '😀' + 'a'.repeat(30),
    ],
    ['one character fewer, the same byte count (é)', 'é' + 'a'.repeat(30)],
    ['half the characters, the same byte count', 'é'.repeat(16)],
    ['another character count and byte count', 'é'.repeat(5)],
  ])('refuses a non-ASCII header with %s, without throwing', (_, provided) => {
    let result: boolean | undefined;
    expect(() => {
      result = isValidInternalToken(provided, expected);
    }).not.toThrow();
    expect(result).toBe(false);
  });

  it('accepts an exact non-ASCII token', () => {
    expect(isValidInternalToken('tökén-ü', 'tökén-ü')).toBe(true);
  });
});

describe('InternalTokenGuard', () => {
  const expected = 'a'.repeat(32);
  const guard = new InternalTokenGuard(
    new ConfigService({ INTERNAL_API_TOKEN: expected }),
  );
  const withHeader = (token: string) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ headers: { 'x-internal-token': token } }),
      }),
    }) as unknown as ExecutionContext;

  it('lets the valid token through', () => {
    expect(guard.canActivate(withHeader(expected))).toBe(true);
  });

  it('answers 401, not 500, for a non-ASCII header with the token’s character count', () => {
    expect(() => guard.canActivate(withHeader('é' + 'a'.repeat(31)))).toThrow(
      UnauthorizedException,
    );
  });
});
