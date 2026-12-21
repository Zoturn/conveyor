import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@conveyor/db';
import type { Batch } from '@conveyor/db';
import type { Env, UploadedRecord } from '@conveyor/contracts';
import { PrismaService } from '../prisma/prisma.service';
import { BatchFanOut } from './batch-fanout.service';
import {
  emptyUpload,
  idempotencyKeyConflict,
  invalidRows,
} from './intake-errors';
import { validateUpload } from './record-stream';
import type { UploadFile } from './upload-stream';

/** The header a client sends to say which submission this is. */
export const IDEMPOTENCY_HEADER = 'Idempotency-Key';

/**
 * How many record rows go into one `createMany`.
 *
 * One statement for 50,000 rows builds a single enormous parameter list; one
 * statement per row is 50,000 round trips inside a transaction that is holding
 * a connection. A thousand is well inside Postgres' parameter ceiling and turns
 * the worst case into fifty statements.
 */
const INSERT_CHUNK = 1_000;

/** Whether the client is being told about a batch it already created. */
export interface IntakeResult {
  batch: Batch;
  duplicate: boolean;
}

@Injectable()
export class BatchIntakeService {
  private readonly log = new Logger(BatchIntakeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly fanOut: BatchFanOut,
  ) {}

  /**
   * Turn one upload into one persisted batch.
   *
   * The order matters and is the whole design: validate everything before
   * writing anything, then write the batch and all of its records in one
   * transaction, and only then enqueue. A crash between the commit and the
   * enqueue leaves a batch whose records are all `pending`, which fan-out can
   * finish later; enqueueing first would risk jobs pointing at records that do
   * not exist, which nothing can repair.
   *
   * Fan-out is awaited rather than left to run on its own, so a `202` means
   * the work is both persisted and queued. It also runs for a duplicate
   * submission, which is not redundant: it makes the client's own retry the
   * trigger that finishes an interrupted fan-out, and it costs one indexed
   * query returning no rows when there is nothing left to do.
   */
  async accept(
    idempotencyKey: string,
    file: UploadFile,
  ): Promise<IntakeResult> {
    const {
      records,
      invalidRowCount,
      invalidRows: reported,
    } = await validateUpload(file, {
      maxRecords: this.config.get('UPLOAD_MAX_RECORDS', { infer: true }),
      maxRowErrors: this.config.get('UPLOAD_MAX_ROW_ERRORS', { infer: true }),
    });

    // The hash covers the bytes that were actually read, so it is only final
    // once the stream has ended - which it has, because validation consumed it.
    const payloadHash = file.digest();

    if (invalidRowCount > 0) {
      throw invalidRows(
        invalidRowCount,
        reported,
        file.format === 'csv'
          ? 'Positions are zero-based and exclude the header row, so position 0 is line 2 of the file.'
          : 'Positions are zero-based indexes into the JSON array.',
      );
    }

    if (records.length === 0) {
      throw emptyUpload();
    }

    const result = await this.persist(idempotencyKey, payloadHash, records);
    await this.fanOut.fanOut(result.batch.id);

    return result;
  }

  /**
   * Persist, or recognise that this upload already exists.
   *
   * The read-then-write here cannot be made atomic by checking first, so it
   * does not try: the insert goes ahead and the unique constraint on
   * `idempotency_key` is what settles a race between two identical submissions
   * arriving at once. `P2002` means the other one won, and the loser then reads
   * the winner's row and answers from it. That is the pattern this whole
   * service leans on - let Postgres decide, catch the violation.
   */
  private async persist(
    idempotencyKey: string,
    payloadHash: string,
    records: readonly UploadedRecord[],
  ): Promise<IntakeResult> {
    const existing = await this.prisma.batch.findUnique({
      where: { idempotencyKey },
    });
    if (existing) {
      return {
        batch: this.sameBytesOrConflict(existing, payloadHash),
        duplicate: true,
      };
    }

    try {
      const batch = await this.prisma.$transaction(async (tx) => {
        const created = await tx.batch.create({
          data: {
            idempotencyKey,
            payloadHash,
            totalRecords: records.length,
          },
        });

        for (let from = 0; from < records.length; from += INSERT_CHUNK) {
          const chunk = records.slice(from, from + INSERT_CHUNK);
          await tx.batchRecord.createMany({
            data: chunk.map((record, offset) => ({
              batchId: created.id,
              // The position is the row's index in the file, carried through
              // parsing and preserved here, so a failure reported later points
              // at a line the client can look at.
              position: from + offset,
              payload: record,
            })),
          });
        }

        return created;
      });

      this.log.log(
        `Accepted batch ${batch.id} with ${String(records.length)} records`,
      );
      return { batch, duplicate: false };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        // Another request committed this key between the read above and this
        // insert. Its batch is the one that exists, so answer from it.
        const winner = await this.prisma.batch.findUnique({
          where: { idempotencyKey },
        });
        if (winner) {
          return {
            batch: this.sameBytesOrConflict(winner, payloadHash),
            duplicate: true,
          };
        }
      }

      throw error;
    }
  }

  /**
   * The same key with the same bytes is a retry; with different bytes it is a
   * mistake. Returning the original batch for different content would silently
   * discard the file the client just sent.
   */
  private sameBytesOrConflict(batch: Batch, payloadHash: string): Batch {
    if (batch.payloadHash !== payloadHash) {
      throw idempotencyKeyConflict(IDEMPOTENCY_HEADER);
    }

    return batch;
  }
}
