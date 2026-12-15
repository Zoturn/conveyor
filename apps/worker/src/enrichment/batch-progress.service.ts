import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** The two states a finished batch can be in. */
export type SettledState = 'completed' | 'completed_with_failures';

/**
 * A batch's state, derived from its records rather than tracked alongside them.
 *
 * Nothing increments a counter here. Every answer is a count over
 * `batch_records`, because a counter is a second copy of the truth and the two
 * copies disagree the first time a worker dies between "finish the record" and
 * "increment the batch". The records are the system of record; this is a
 * projection of them.
 *
 * Both writes are `updateMany` with the current state in the `where`, which is
 * what makes them monotonic: a batch moves pending -> processing -> terminal and
 * never back, whatever order concurrent workers happen to call these in.
 */
@Injectable()
export class BatchProgress {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The batch has started, because one of its records has.
   *
   * Conditional on the batch still being `pending`, so this is one write for
   * the first record and a no-op matching zero rows for the other 4 999.
   */
  async markProcessing(batchId: string): Promise<void> {
    await this.prisma.batch.updateMany({
      where: { id: batchId, state: 'pending' },
      data: { state: 'processing' },
    });
  }

  /**
   * Finish the batch if its last record just became terminal.
   *
   * Two queries, and only when the batch is actually finished - the second one
   * does not run while anything is outstanding. That is the whole cost of
   * deriving the state: one count per record completion, plus one more for the
   * record that happens to be last.
   *
   * The two reads are not in a transaction and do not need to be. If the first
   * sees nothing outstanding then every record is already terminal, and a
   * terminal record stays terminal - so the second read cannot see fewer
   * failures than existed when the first ran. The only thing two workers
   * racing here can achieve is writing the same state twice.
   *
   * Returns the state it settled on, or `undefined` if the batch is still
   * running, so a caller can log the transition without asking again.
   */
  async settleIfComplete(batchId: string): Promise<SettledState | undefined> {
    const outstanding = await this.prisma.batchRecord.count({
      where: { batchId, status: { in: ['pending', 'in_flight'] } },
    });

    if (outstanding > 0) {
      return undefined;
    }

    const failed = await this.prisma.batchRecord.count({
      where: { batchId, status: 'failed' },
    });

    // One permanent failure does not stop the batch finishing - it changes
    // which terminal state it finishes in. A batch that could not complete
    // because of one bad row would make a 5 000-row upload hostage to its worst
    // record.
    const state: SettledState =
      failed > 0 ? 'completed_with_failures' : 'completed';

    await this.prisma.batch.updateMany({
      where: { id: batchId, state: { in: ['pending', 'processing'] } },
      data: { state },
    });

    return state;
  }
}
