import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { ThrottlerModuleOptions } from '@nestjs/throttler';
import { isValidInternalToken } from '../modules/internal/internal-token';

/** Global default: 100 requests a minute per IP. Auth routes override it with stricter limits. */
export const GLOBAL_THROTTLE = { ttl: 60_000, limit: 100 };

/**
 * The throttler's options. Calls that carry the valid internal token (the workers syncing crawled
 * jobs) are not throttled: they all come from one IP, so during a full crawl the global limit
 * refused them with 429 and the crawled jobs were dropped (24 Nov 2026: 22 companies in one tick).
 * A request with a missing or wrong token is throttled as before.
 */
export function throttlerOptions(
  config: ConfigService,
): ThrottlerModuleOptions {
  return {
    throttlers: [GLOBAL_THROTTLE],
    skipIf: (context: ExecutionContext) =>
      isValidInternalToken(
        context
          .switchToHttp()
          .getRequest<{ headers?: Record<string, unknown> }>()?.headers?.[
          'x-internal-token'
        ],
        config.get<string>('INTERNAL_API_TOKEN'),
      ),
  };
}
