import { Controller, Get, INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { GLOBAL_THROTTLE, throttlerOptions } from './throttle';

/**
 * The real ThrottlerModule with the app's options, over HTTP: calls with the valid internal token
 * are never throttled (B1: the workers' job syncs were refused with 429 during a crawl), and every
 * other call keeps the global limit. All values are fictional.
 */
@Controller('t')
class ProbeController {
  @Get()
  ok() {
    return { ok: true };
  }
}

const TOKEN = 'fictional-internal-token-0123456789';

async function appWith(token: string | undefined): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        ignoreEnvFile: true,
        load: [
          () => (token === undefined ? {} : { INTERNAL_API_TOKEN: token }),
        ],
      }),
      ThrottlerModule.forRootAsync({
        imports: [ConfigModule],
        inject: [ConfigService],
        useFactory: throttlerOptions,
      }),
    ],
    controllers: [ProbeController],
    providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
  }).compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  return app;
}

/** Sends `n` requests; returns the status codes. */
async function burst(
  app: INestApplication,
  n: number,
  header?: string,
): Promise<number[]> {
  const codes: number[] = [];
  for (let i = 0; i < n; i++) {
    const req = request(app.getHttpServer()).get('/t');
    if (header !== undefined) req.set('x-internal-token', header);
    codes.push((await req).status);
  }
  return codes;
}

describe('global throttle with the internal-token exemption (B1)', () => {
  let app: INestApplication;
  afterEach(async () => app?.close());

  it('the global limit is 100 a minute', () => {
    expect(GLOBAL_THROTTLE).toEqual({ ttl: 60_000, limit: 100 });
  });

  it('calls with the valid internal token are never throttled: 150 in a row all succeed', async () => {
    app = await appWith(TOKEN);
    const codes = await burst(app, 150, TOKEN);
    expect(codes.every((c) => c === 200)).toBe(true);
  }, 30_000);

  it('calls without a token keep the limit: the 101st is refused with 429', async () => {
    app = await appWith(TOKEN);
    const codes = await burst(app, 101);
    expect(codes.slice(0, 100).every((c) => c === 200)).toBe(true);
    expect(codes[100]).toBe(429);
  }, 30_000);

  it('a wrong token is throttled like no token', async () => {
    app = await appWith(TOKEN);
    const codes = await burst(app, 101, 'x'.repeat(TOKEN.length));
    expect(codes[100]).toBe(429);
  }, 30_000);

  it('with no token configured, nothing is exempt, not even an empty header', async () => {
    app = await appWith(undefined);
    const codes = await burst(app, 101, '');
    expect(codes[100]).toBe(429);
  }, 30_000);

  it('a non-ASCII header with the token’s character count is throttled like a wrong token, never a 500', async () => {
    app = await appWith(TOKEN);
    const codes = await burst(app, 101, 'é' + 'x'.repeat(TOKEN.length - 1));
    expect(codes.slice(0, 100).every((c) => c === 200)).toBe(true);
    expect(codes[100]).toBe(429);
  }, 30_000);

  it('a non-ASCII header of another length is throttled the same way', async () => {
    app = await appWith(TOKEN);
    const codes = await burst(app, 101, 'é'.repeat(5));
    expect(codes.slice(0, 100).every((c) => c === 200)).toBe(true);
    expect(codes[100]).toBe(429);
  }, 30_000);
});
