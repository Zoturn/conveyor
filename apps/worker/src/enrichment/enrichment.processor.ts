import {
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { UnrecoverableError } from 'bullmq';
import type { Job } from 'bullmq';
import { ENRICHMENT_QUEUE, enrichmentJobSchema } from '@conveyor/contracts';
import type { EnrichmentJob, Env } from '@conveyor/contracts';
import { BatchProgress } from './batch-progress.service';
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
/**
 * What the queue still needs to know once a record has been accounted for.
 *
 * Returned rather than thrown so that the batch's projection can be updated
 * between the record's accounting and the error reaching BullMQ. Those were one
 * `try` until they had to be separated; see `runOne`.
 */
interface AttemptFailure {
  /** Whether this was the record's last attempt, so the batch may be finishable. */
  terminal: boolean;
  /** The error to hand back to BullMQ, already classified. */
  error: unknown;
}

@Processor(ENRICHMENT_QUEUE)
export class EnrichmentProcessor
  extends WorkerHost
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly log = new Logger(EnrichmentProcessor.name);

  /**
   * How many jobs are in `process` right now.
   *
   * Counted here rather than asked of BullMQ because the only method that
   * answers it - `whenCurrentJobsFinished` - is private, and the queue-level
   * active count includes jobs held by other workers. A number this process
   * owns is also the one a shutdown can trust: it cannot disagree with Redis
   * about what *this* worker is holding.
   */
  private inFlight = 0;

  constructor(
    private readonly work: RecordWork,
    private readonly state: RecordState,
    private readonly batch: BatchProgress,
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

  /**
   * Drain on the way out: stop claiming, finish what is held, release the rest.
   *
   * The three steps are in this order for a reason:
   *
   * 1. `pause(true)` stops the fetch loop at once, so no further job is
   *    claimed. The `true` is "do not wait for active jobs" - waiting is step
   *    2's job, and doing it here would be an unbounded wait with no timer on
   *    it.
   * 2. Wait for the jobs already held, but only up to the grace period. The
   *    orchestrator kills the pod when *its* grace period runs out, so a drain
   *    that waits longer than ours is a drain that gets killed mid-write.
   * 3. Close. `close(false)` on a drained worker returns immediately;
   *    `close(true)` abandons whatever is left.
   *
   * The force flag has to be decided before `close` is called rather than
   * escalated afterwards, because BullMQ's `close` begins with
   * `if (this.closing) return this.closing` - a second call returns the first
   * call's promise and silently ignores its own argument. Calling `close()` and
   * then `close(true)` on timeout would wait for ever on the first promise.
   *
   * An abandoned job is not lost. Its lock stops being renewed, so it expires
   * within `lockDuration`, and the next worker's stalled-job check moves it
   * back to the wait list. That is why the record is written before the work
   * and why enrichment has to be idempotent: a job interrupted this way runs
   * again somewhere else.
   */
  async onModuleDestroy(): Promise<void> {
    const grace = this.config.get('SHUTDOWN_GRACE_MS', { infer: true });

    await this.worker.pause(true);

    const drained = await this.drained(grace);
    if (!drained) {
      this.log.warn(
        `${String(this.inFlight)} job(s) did not finish within the ${String(grace)}ms` +
          ' grace period; releasing them for another worker',
      );
    }

    await this.worker.close(!drained);
  }

  /** Poll until nothing is in flight, or the grace period runs out. */
  private async drained(graceMs: number): Promise<boolean> {
    const deadline = Date.now() + graceMs;

    while (this.inFlight > 0) {
      if (Date.now() >= deadline) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    return true;
  }

  async process(job: Job<EnrichmentJob>): Promise<void> {
    this.inFlight += 1;
    try {
      await this.runOne(job);
    } finally {
      this.inFlight -= 1;
    }
  }

  private async runOne(job: Job<EnrichmentJob>): Promise<void> {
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

    // Already enriched, so there is no work to do - but there may still be a
    // batch to finish. A job can arrive for a record that is already enriched
    // (a replayed fan-out, a manual retry, a redelivery after a lost
    // acknowledgement) and the correct response is to acknowledge it and call
    // no provider. Without this branch the record would go back to
    // `in_flight`, the provider would be called again for money, and the
    // result row's timestamp would move, all to end where it started.
    //
    // This is a saving, not a guarantee. Two jobs for one record can both read
    // `false` here; the unique constraint under `storeResult` is what makes
    // that case safe. Checking first never makes check-then-act atomic, and
    // this does not pretend to.
    if (await this.state.isEnriched(data.batchRecordId)) {
      this.log.log(
        `Record ${data.batchRecordId} is already enriched; settling its batch`,
      );

      // Settling from here is not belt-and-braces. Marking the record and
      // settling the batch are two writes, so a worker that dies between them
      // leaves a batch with nothing outstanding and a state of `processing`.
      // Nothing else would ever correct that: a batch is only settled when a
      // record finishes, this record has finished, and there is no sweeper.
      // Returning early stranded such a batch for good - the redelivery that
      // reaches this branch is the only thing that can repair it.
      await this.batch.settleIfComplete(data.batchId);

      return;
    }

    await this.state.markInFlight(data.batchRecordId, attempt);
    await this.batch.markProcessing(data.batchId);

    const failure = await this.enrichRecord(data, attempt, permitted);

    // Settlement sits outside the record's accounting, which is the only place
    // it can safely sit. While it shared a `try` with the work, a database
    // blip *during settlement* was recorded as a failed enrichment: the record
    // had its result stored and was marked `enriched`, and the catch then
    // overwrote that status with `pending`, or with `failed` on the last
    // attempt. The record reported a failure that never happened.
    //
    // Only a terminal failure can finish a batch. A record going back to
    // `pending` for another attempt leaves the batch outstanding, and asking
    // anyway would be two counting queries that can only answer "not yet".
    if (failure === undefined || failure.terminal) {
      // Deliberately not caught. If this throws, the job fails and comes back,
      // and the already-enriched branch above settles the batch on the next
      // attempt. Letting the error reach BullMQ buys that second chance; a
      // swallowed one would leave the batch unfinished with nothing to notice.
      // The cost is that a settlement error replaces the enrichment's own
      // error on the way out, so a non-retriable failure can be served another
      // attempt it would otherwise have been spared. A wasted attempt is the
      // cheaper of the two.
      await this.batch.settleIfComplete(data.batchId);
    }

    if (failure !== undefined) {
      throw failure.error;
    }
  }

  /**
   * Do one record's work and write down what happened to it.
   *
   * Returns `undefined` once the record is enriched, or what the queue still
   * needs to know when it is not. The batch is deliberately untouched here:
   * this method owns the *record*, and keeping the batch's projection out of
   * its `try` is what stops a settlement error being charged to the record.
   */
  private async enrichRecord(
    data: EnrichmentJob,
    attempt: number,
    permitted: number,
  ): Promise<AttemptFailure | undefined> {
    try {
      await this.work.run(data);
      await this.state.markEnriched(data.batchRecordId);

      return undefined;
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

      return {
        terminal,
        // A retriable error goes back as it arrived, so BullMQ schedules the
        // next attempt or moves the job to the failed set if this was the last
        // one. The failed set is the dead-letter queue, and it keeps the
        // payload, the attempt count and this message.
        //
        // A non-retriable one is handed back as `UnrecoverableError`, which
        // tells BullMQ to stop here rather than serve the remaining attempts.
        // Without it the job would sit through its whole backoff schedule to
        // be told the same thing five times, and the batch could not reach a
        // terminal state until it had.
        error: retriable ? error : new UnrecoverableError(message),
      };
    }
  }
}
