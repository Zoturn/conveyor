import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { ENRICHMENT_QUEUE, QUEUE_PREFIX } from '@conveyor/contracts';
import type { Env } from '@conveyor/contracts';

/**
 * The worker's end of the same queue.
 *
 * Deliberately narrower than the API's version of this module: it declares the
 * connection and the key prefix and nothing else. The attempt limit and the
 * backoff are *job* options, written onto each job when it is added, so they
 * travel with the work rather than being configured again here. A worker that
 * restated them could disagree with the producer, and the job would silently
 * follow whichever one BullMQ read last.
 *
 * The two modules cannot be one shared module, because a Nest module cannot be
 * exported from a workspace package without that package depending on Nest -
 * the same reason `PrismaModule` is declared in each app.
 */
@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        connection: { url: config.get('REDIS_URL', { infer: true }) },
        prefix: QUEUE_PREFIX,
      }),
    }),

    // Registered on the consuming side too, even though this process adds no
    // jobs. @nestjs/bullmq resolves a processor's worker options *through* the
    // queue's provider token, so a `@Processor` for a queue that was never
    // registered is discovered and then quietly skipped - the symptom being
    // "Worker has not yet been initialized" from the host's own getter, which
    // points at the lifecycle hook rather than at the missing registration.
    BullModule.registerQueue({ name: ENRICHMENT_QUEUE }),
  ],
  exports: [BullModule],
})
export class QueueModule {}
