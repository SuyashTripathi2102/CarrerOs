import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { CrawlController } from './crawl.controller';
import {
  DISCOVERY_FANOUT_QUEUE,
  REFRESH_ALL_QUEUE,
  SEED_IMPORT_QUEUE,
} from './crawl.constants';
import { REDIS_PROTOCOLS, requireServiceUrl } from '@careeros/shared';

/**
 * BullMQ's root connection. No default: on this machine the old one
 * (redis://localhost:6379) was the LIVE Redis. A missing, empty or malformed
 * REDIS_URL throws here, before BullMQ creates any connection.
 */
export function bullRootOptions(config: ConfigService) {
  return {
    connection: {
      url: requireServiceUrl(
        'REDIS_URL',
        config.get<string>('REDIS_URL'),
        REDIS_PROTOCOLS,
      ),
    },
  };
}

@Module({
  imports: [
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: bullRootOptions,
    }),
    BullModule.registerQueue({ name: REFRESH_ALL_QUEUE }),
    BullModule.registerQueue({ name: SEED_IMPORT_QUEUE }),
    BullModule.registerQueue({ name: DISCOVERY_FANOUT_QUEUE }),
  ],
  controllers: [CrawlController],
})
export class CrawlModule {}
