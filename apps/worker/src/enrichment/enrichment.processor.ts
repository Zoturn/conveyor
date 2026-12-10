import { Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { UnrecoverableError } from 'bullmq';
import type { Job } from 'bullmq';
import { ENRICHMENT_QUEUE, enrichmentJobSchema } from '@conveyor/contracts';
import type { EnrichmentJob, Env } from '@conveyor/contracts';
import { RecordState } from './record-state.service';
import { isEnrichmentFailure, RecordWork } from './record-work';

/**
 * Run one record's work, and account for what happened.
 *
 * This class owns the queue's half of the contract - which attempt this is,
 * whether a failure gets another one, and when a record is finally failed - and
 * delegates the record's half to `RecordWork`. The division is what makes retry
 * and dead-lettering testable without a provider.
 */
@Processor(ENRICHMENT_QUEUE)
export class EnrichmentProcessor
  extends WorkerHost
  implements OnApplicationBootstrap
{
  private readonly log = new Logger(EnrichmentProcessor.name);

  constructor(
    private readonly work: RecordWork,
    private readonly state: RecordState,
    private readonly config: ConfigService<Env, true>,
  ) {
    super();
  }

  /**
   * Concurrency comes from the environment, so it is set here rather than in
   * the decorator: a decorator argument is evaluated when the class is defined,
   * which is before `ConfigService` exists.
   *
   * `onApplicationBootstrap` and not `onModuleInit`, which is one phase too
   * early - @nestjs/bullmq creates the underlying worker in an `onModuleInit`
   * of its own, and reading `this.worker` before that has run throws "Worker
   * has not yet been initialized". Module init order made this a coin toss
   * rather than a guarantee; this hook runs after every module's init, so it is
   * not one.
   */
  onApplicationBootstrap(): void {
    this.worker.concurrency = this.config.get('WORKER_CONCURRENCY', {
      infer: true,
    });
  }

  async process(job: Job<EnrichmentJob>): Promise<void> {
    // Validated on receipt, because this is a process boundary. The payload
    // was written by the API against the same schema, but "was" is doing a lot
    // of work in that sentence: a job may have been enqueued by an older
    // version of the producer, or by hand. The alternative is a worker that
    // hands malformed data to a provider.
    const data = enrichmentJobSchema.parse(job.data);

    // `attemptsMade` is 0 while the first attempt is running and 1 while the
    // second is, so the human-facing count is one more than it. Verified
    // against a real queue rather than assumed - the off-by-one here would
    // mean a record reporting one fewer attempt than it had.
    const attempt = job.attemptsMade + 1;
    const permitted = job.opts.attempts ?? 1;

    await this.state.markInFlight(data.batchRecordId, attempt);

    try {
      await this.work.run(data);
      await this.state.markEnriched(data.batchRecordId);
    } catch (error) {
      const retriable = isEnrichmentFailure(error) ? error.retriable : true;
      const message = error instanceof Error ? error.message : String(error);

      // An unclassified error is treated as retriable. Most of what goes wrong
      // unexpectedly is infrastructure - a dropped socket, a restarting
      // dependency - and those are worth another go. The cost of being wrong
      // this way is a few wasted attempts; the cost of the other way is a
      // record permanently failed by a transient blip.
      const terminal = !retriable || attempt >= permitted;

      await this.state.recordFailure({
        batchRecordId: data.batchRecordId,
        attempt,
        message,
        retriable,
        terminal,
      });

      this.log.warn(
        `Record ${data.batchRecordId} failed on attempt ${String(attempt)}/${String(permitted)}` +
          ` (${retriable ? 'retriable' : 'not retriable'}): ${message}`,
      );

      if (!retriable) {
        // Tells BullMQ to stop here rather than serve the remaining attempts.
        // Without this the job would sit through its whole backoff schedule to
        // be told the same thing five times, and the batch could not reach a
        // terminal state until it had.
        throw new UnrecoverableError(message);
      }

      // Rethrown so BullMQ schedules the next attempt, or moves the job to the
      // failed set if this was the last one. The failed set is the dead-letter
      // queue, and it keeps the payload, the attempt count and this message.
      throw error;
    }
  }
}
