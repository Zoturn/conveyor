import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** What a failed attempt is recorded as. */
export interface FailureRecord {
  batchRecordId: string;
  attempt: number;
  message: string;
  retriable: boolean;
  /** Whether this was the last attempt this job will get. */
  terminal: boolean;
}

/**
 * Every write a record's lifecycle needs, in one place.
 *
 * Separate from the processor because the processor's job is to interpret the
 * queue and this one's is to tell the truth about a row. Keeping them apart
 * means the status transitions can be read in one file instead of being
 * scattered through error handling.
 */
@Injectable()
export class RecordState {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * A worker now holds this record, on its nth attempt.
   *
   * The attempt count is written before the work rather than after, so a
   * process that dies mid-call still leaves evidence that the call was made.
   * Counting afterwards would under-report exactly the attempts that matter -
   * the ones that killed the worker.
   */
  async markInFlight(batchRecordId: string, attempt: number): Promise<void> {
    await this.prisma.batchRecord.update({
      where: { id: batchRecordId },
      data: { status: 'in_flight', attempts: attempt },
    });
  }

  async markEnriched(batchRecordId: string): Promise<void> {
    await this.prisma.batchRecord.update({
      where: { id: batchRecordId },
      data: { status: 'enriched' },
    });
  }

  /**
   * Record a failed attempt, terminal or not.
   *
   * A non-terminal failure returns the record to `pending`, not `in_flight`.
   * The record genuinely is waiting to run again - the job is sitting in the
   * delayed set - and `pending` is what that means. It also keeps the record
   * eligible for a recovery fan-out, which matters if the job itself is ever
   * lost: a record parked in `in_flight` with nothing running would be
   * invisible to both the queue and the recovery path.
   *
   * The classification is stored alongside the message because it is a
   * decision this code made, and a record that failed permanently on an error
   * that should have been retried is the bug worth being able to find.
   */
  async recordFailure(failure: FailureRecord): Promise<void> {
    await this.prisma.batchRecord.update({
      where: { id: failure.batchRecordId },
      data: {
        status: failure.terminal ? 'failed' : 'pending',
        attempts: failure.attempt,
        lastError: failure.message,
        lastErrorRetriable: failure.retriable,
      },
    });
  }
}
