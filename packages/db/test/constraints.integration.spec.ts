import { Prisma } from '../src/generated/prisma/client';
import {
  isDockerAvailable,
  refuseOrWarnAboutMissingDocker,
  startDatabase,
} from './postgres-harness';
import type { Harness } from './postgres-harness';

/**
 * The three unique constraints, against real Postgres.
 *
 * These are not tests of Prisma. Each one is a guarantee the service makes that
 * nothing in the application code can keep on its own, because at-least-once
 * delivery means the duplicate *will* arrive: an upload retried by a client, a
 * fan-out replayed after a crash, a job executed twice by two workers. The
 * database is the only place where "exactly one" can be stated and held, so
 * these tests put the duplicate in front of it and watch it refuse.
 *
 * Each constraint gets two tests: one proving the duplicate is rejected, and
 * one proving the constraint is no wider than it should be - a `UNIQUE` on the
 * wrong columns would pass the first test and quietly break a legitimate case.
 */

const dockerUp = isDockerAvailable();
if (!dockerUp) {
  refuseOrWarnAboutMissingDocker('constraint integration suite');
}
const describeWithPostgres = dockerUp ? describe : describe.skip;

/** Postgres's unique-violation error, as Prisma reports it. */
const UNIQUE_VIOLATION = 'P2002';

describeWithPostgres('storage-level uniqueness', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await startDatabase();
    // Pulling the image and starting a container dominates this; the queries
    // themselves are milliseconds.
  }, 180_000);

  afterAll(async () => {
    await harness?.stop();
  }, 60_000);

  beforeEach(async () => {
    await harness.truncate();
  });

  /** A batch, with everything the schema requires and nothing more. */
  const createBatch = async (
    idempotencyKey: string,
    payloadHash = 'a'.repeat(64),
  ): Promise<string> => {
    const batch = await harness.prisma.batch.create({
      data: { idempotencyKey, payloadHash, totalRecords: 1 },
      select: { id: true },
    });

    return batch.id;
  };

  const createRecord = async (
    batchId: string,
    position: number,
  ): Promise<string> => {
    const record = await harness.prisma.batchRecord.create({
      data: { batchId, position, payload: { email: 'a@example.test' } },
      select: { id: true },
    });

    return record.id;
  };

  /**
   * Runs the duplicate insert and returns the error Postgres raised, so each
   * test can assert on the code and the columns rather than on a message.
   */
  const expectUniqueViolation = async (
    duplicate: () => Promise<unknown>,
  ): Promise<Prisma.PrismaClientKnownRequestError> => {
    try {
      await duplicate();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        expect(error.code).toBe(UNIQUE_VIOLATION);
        return error;
      }

      throw error;
    }

    throw new Error(
      'The duplicate was accepted. The unique constraint is missing from the migration.',
    );
  };

  describe('batches.idempotency_key', () => {
    it('refuses a second batch under the same idempotency key', async () => {
      await createBatch('key-1');

      // Different bytes, same key - the misuse the spec answers with 409. The
      // constraint is on the key alone precisely so this collides; a composite
      // UNIQUE (idempotency_key, payload_hash) would let it through, and the
      // client would get a second batch where it expected a conflict.
      const error = await expectUniqueViolation(() =>
        createBatch('key-1', 'b'.repeat(64)),
      );

      expect(JSON.stringify(error.meta)).toContain('idempotency_key');
      expect(await harness.prisma.batch.count()).toBe(1);
    });

    it('accepts identical content under a different key', async () => {
      const sameHash = 'c'.repeat(64);
      await createBatch('key-1', sameHash);

      // The key is the client's statement that this is a separate submission,
      // so the same file uploaded twice deliberately must be two batches.
      await createBatch('key-2', sameHash);

      expect(await harness.prisma.batch.count()).toBe(2);
    });
  });

  describe('batch_records (batch_id, position)', () => {
    it('refuses two records at the same position in one batch', async () => {
      const batchId = await createBatch('key-1');
      await createRecord(batchId, 0);

      const error = await expectUniqueViolation(() => createRecord(batchId, 0));

      expect(JSON.stringify(error.meta)).toContain('position');
      expect(await harness.prisma.batchRecord.count()).toBe(1);
    });

    it('accepts the same position in a different batch', async () => {
      const first = await createBatch('key-1');
      const second = await createBatch('key-2');
      await createRecord(first, 0);

      // Scoped to the batch, not global: every batch has a row 0.
      await createRecord(second, 0);

      expect(await harness.prisma.batchRecord.count()).toBe(2);
    });
  });

  describe('enrichment_results.batch_record_id', () => {
    const resultFor = (
      batchRecordId: string,
      value: string,
    ): Promise<unknown> =>
      harness.prisma.enrichmentResult.create({
        data: { batchRecordId, data: { value } },
      });

    it('refuses a second result for the same record', async () => {
      const batchId = await createBatch('key-1');
      const recordId = await createRecord(batchId, 0);
      await resultFor(recordId, 'first');

      // This is the duplicate that at-least-once execution guarantees will
      // happen: the same job running twice. The constraint is what makes the
      // second run a caught error instead of a second answer for one record.
      const error = await expectUniqueViolation(() =>
        resultFor(recordId, 'second'),
      );

      expect(JSON.stringify(error.meta)).toContain('batch_record_id');
      expect(await harness.prisma.enrichmentResult.count()).toBe(1);
    });

    it('leaves one result when the same job writes twice by upsert', async () => {
      const batchId = await createBatch('key-1');
      const recordId = await createRecord(batchId, 0);

      // How the worker will actually write: upsert against the unique column,
      // so a re-executed job updates the row it already wrote rather than
      // failing. "Re-running a completed job changes nothing" relies on this.
      for (const value of ['first', 'second']) {
        await harness.prisma.enrichmentResult.upsert({
          where: { batchRecordId: recordId },
          create: { batchRecordId: recordId, data: { value } },
          update: { data: { value } },
        });
      }

      const results = await harness.prisma.enrichmentResult.findMany({
        where: { batchRecordId: recordId },
      });

      expect(results).toHaveLength(1);
      expect(results[0]?.data).toEqual({ value: 'second' });
    });
  });
});
