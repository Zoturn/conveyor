import { Injectable } from '@nestjs/common';
import { batchIdSchema } from '@conveyor/contracts';
import type {
  BatchRecordCounts,
  BatchStatusResponse,
  JobListQuery,
  JobPageResponse,
  RecordStatus,
} from '@conveyor/contracts';
import { PrismaService } from '../prisma/prisma.service';

/** Every status, with nothing in it. The shape a client can always rely on. */
const NO_RECORDS: BatchRecordCounts = {
  pending: 0,
  inFlight: 0,
  enriched: 0,
  failed: 0,
};

/** The response field each database status maps to. */
const COUNT_FIELD: Record<RecordStatus, keyof BatchRecordCounts> = {
  pending: 'pending',
  in_flight: 'inFlight',
  enriched: 'enriched',
  failed: 'failed',
};

/**
 * Reading a batch back: its progress, and its jobs one page at a time.
 *
 * Separate from `BatchIntakeService` because the two have nothing in common
 * beyond the table. Intake owns a write path with a transaction, a hash and an
 * idempotency key; this owns two read paths, and mixing them would make one
 * file that nobody can hold in their head.
 */
@Injectable()
export class BatchQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * A batch's state and its per-status counts.
   *
   * `undefined` for a batch that does not exist, rather than a thrown error:
   * whether an absent batch is a 404 or something else is the controller's
   * decision, and a service that throws HTTP exceptions cannot be reused by
   * anything that is not an HTTP handler.
   *
   * The counts come from one `groupBy` rather than four counts, and are folded
   * onto a zero-filled object so a status with no records reports 0 instead of
   * being missing - a client should not have to treat "absent" and "none" as
   * the same thing.
   */
  async status(id: string): Promise<BatchStatusResponse | undefined> {
    if (!batchIdSchema.safeParse(id).success) {
      return undefined;
    }

    const batch = await this.prisma.batch.findUnique({ where: { id } });

    this.prisma.batchRecord.count({ where: { batchId: id } });

    if (batch === null) {
      return undefined;
    }

    const grouped = await this.prisma.batchRecord.groupBy({
      by: ['status'],
      where: { batchId: id },
      _count: { _all: true },
    });

    const counts = grouped.reduce<BatchRecordCounts>(
      (totals, row) => ({
        ...totals,
        [COUNT_FIELD[row.status]]: row._count._all,
      }),
      NO_RECORDS,
    );

    return {
      id: batch.id,
      state: batch.state,
      totalRecords: batch.totalRecords,
      counts,
      createdAt: batch.createdAt.toISOString(),
      updatedAt: batch.updatedAt.toISOString(),
    };
  }

  /** Whether a batch exists at all, for the listing endpoint's 404. */
  async exists(id: string): Promise<boolean> {
    if (!batchIdSchema.safeParse(id).success) {
      return false;
    }

    const found = await this.prisma.batch.findUnique({
      where: { id },
      select: { id: true },
    });

    return found !== null;
  }

  /**
   * One page of a batch's jobs.
   *
   * Keyed on `position`, which is immutable for the life of a batch, so a page
   * boundary cannot move while a client is reading. An offset would: a record
   * completing between two requests reorders nothing here, but under
   * `ORDER BY status, OFFSET 50` it would push an unseen row from page 2 to
   * page 3 and the client would never see it.
   *
   * One row more than the page is fetched, and the extra is dropped. That is
   * what distinguishes "this page is full" from "there is more", without a
   * second `count(*)` over a table that is being written to - and the count
   * could disagree with the page it describes anyway.
   */
  async jobs(id: string, query: JobListQuery): Promise<JobPageResponse> {
    const records = await this.prisma.batchRecord.findMany({
      where: {
        batchId: id,
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.after === undefined ? {} : { position: { gt: query.after } }),
      },
      orderBy: { position: 'asc' },
      take: query.limit + 1,
      select: {
        position: true,
        status: true,
        attempts: true,
        lastError: true,
        lastErrorRetriable: true,
      },
    });

    const items = records.slice(0, query.limit);
    const hasMore = records.length > query.limit;

    return {
      items,
      // A string, because a cursor is an opaque token to a client even when it
      // happens to be a number here. Making it look opaque is what lets the
      // next change key pages on something else without breaking anyone.
      nextCursor: hasMore ? String(items.at(-1)?.position ?? '') : null,
    };
  }
}
