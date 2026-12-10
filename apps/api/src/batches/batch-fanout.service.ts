import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  ENRICHMENT_JOB_NAME,
  ENRICHMENT_QUEUE,
  enrichmentJobId,
} from '@conveyor/contracts';
import type { EnrichmentJob, UploadedRecord } from '@conveyor/contracts';
import { PrismaService } from '../prisma/prisma.service';

/**
 * How many jobs are handed to Redis at once.
 *
 * One `addBulk` per record would be 50,000 round trips; one call for all 50,000
 * would build a single enormous pipeline and hold every payload in memory at
 * once. The same reasoning, and the same number, as the insert chunk in
 * `BatchIntakeService`.
 */
const FANOUT_CHUNK = 1_000;

/**
 * Turn a persisted batch into one job per record.
 *
 * Reads the records back from the database rather than taking them from the
 * caller, and that is the whole design rather than an inefficiency. Fan-out has
 * to be runnable from nothing but a batch id, because the case it must survive
 * is a process that committed the batch and then died before enqueueing - at
 * which point the in-memory array is gone and the database is all there is. One
 * code path serves both the first run and the recovery; a version that took the
 * records as an argument would need a second implementation for the case that
 * actually matters.
 *
 * Re-running it is safe, and safe twice over:
 *
 * 1. The job id is derived from the work, so re-adding a job that is still in
 *    the queue is a no-op.
 * 2. Only records still `pending` are enqueued, so a record whose job already
 *    ran is not enqueued again - which matters because a completed job's id is
 *    eventually trimmed and therefore reclaimable. Layer 1 alone would let a
 *    replayed fan-out call a paid provider a second time.
 */
@Injectable()
export class BatchFanOut {
  private readonly log = new Logger(BatchFanOut.name);

  constructor(
    @InjectQueue(ENRICHMENT_QUEUE) private readonly queue: Queue<EnrichmentJob>,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Returns how many records were handed to the queue - which is not the same
   * as how many jobs were created. An id that already exists is ignored by
   * Redis without telling anyone, so on a replay this counts the records it
   * offered, not the ones that were new. Distinguishing the two would mean
   * reading every job back, and nothing needs the distinction.
   */
  async fanOut(batchId: string): Promise<number> {
    let enqueued = 0;
    let after: string | undefined;

    for (;;) {
      const records = await this.prisma.batchRecord.findMany({
        where: { batchId, status: 'pending' },
        orderBy: { id: 'asc' },
        take: FANOUT_CHUNK,
        ...(after === undefined
          ? {}
          : { cursor: { id: after }, skip: 1 }),
        select: { id: true, position: true, payload: true },
      });

      if (records.length === 0) {
        break;
      }

      await this.queue.addBulk(
        records.map((record) => ({
          name: ENRICHMENT_JOB_NAME,
          data: {
            batchId,
            batchRecordId: record.id,
            position: record.position,
            // Asserted rather than re-parsed. The column is written only by the
            // intake path, and only after `uploadedRecordSchema` accepted the
            // value, inside the transaction that created the batch - so a
            // second validation here would spend CPU on 50,000 rows to
            // re-prove what the write path already guarantees. The worker
            // validates on receipt, which is the boundary where a payload that
            // somehow is wrong has to be caught anyway.
            record: record.payload as UploadedRecord,
          },
          opts: { jobId: enrichmentJobId(batchId, record.position) },
        })),
      );

      enqueued += records.length;
      after = records.at(-1)?.id;
    }

    if (enqueued > 0) {
      this.log.log(
        `Fanned out batch ${batchId}: ${String(enqueued)} jobs enqueued`,
      );
    }

    return enqueued;
  }
}
