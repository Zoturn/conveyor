import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { ENRICHMENT_QUEUE, QUEUE_PREFIX } from '@conveyor/contracts';
import type { Env } from '@conveyor/contracts';

/**
 * The queue connection, shared by everything that produces or consumes work.
 *
 * `forRootAsync` rather than `forRoot` because the connection comes from the
 * validated environment, which means it has to be read through `ConfigService`
 * after that validation has run - not from `process.env` at module-definition
 * time.
 *
 * The retry policy lives here, as the queue's default job options, rather than
 * at each `add` call. A job's attempt limit is a property of this kind of work,
 * not of the code that happens to enqueue it, and a second producer added
 * later would otherwise get to invent its own.
 */
@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        connection: { url: config.get('REDIS_URL', { infer: true }) },
        prefix: QUEUE_PREFIX,
        defaultJobOptions: {
          attempts: config.get('QUEUE_MAX_ATTEMPTS', { infer: true }),
          backoff: {
            type: 'exponential',
            delay: config.get('QUEUE_BACKOFF_BASE_MS', { infer: true }),
          },

          // Completed jobs are trimmed, failed jobs are not.
          //
          // The failed set is this service's dead-letter queue - the design's
          // choice, because BullMQ already keeps a failed job's payload, its
          // attempt count and its last error, which is exactly what a
          // dead-letter record has to carry. Trimming it would throw away the
          // thing it exists to hold.
          //
          // Completed jobs are trimmed to a window instead, because keeping
          // every one of them would grow Redis without bound. That has a
          // consequence worth knowing: once a completed job is trimmed its id
          // is free again, so the deterministic id alone does not stop a
          // replayed fan-out re-enqueueing finished work. What stops that is
          // the record status filter in `BatchFanOut`.
          removeOnComplete: { count: 1_000 },
          removeOnFail: false,
        },
      }),
    }),
    BullModule.registerQueue({ name: ENRICHMENT_QUEUE }),
  ],
  exports: [BullModule],
})
export class QueueModule {}
