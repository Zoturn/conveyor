import { Queue } from 'bullmq';
import {
  ENRICHMENT_QUEUE,
  QUEUE_PREFIX,
  enrichmentJobId,
} from '@conveyor/contracts';
import type {
  EnrichmentData,
  EnrichmentJob,
  UploadedRecord,
} from '@conveyor/contracts';
import {
  isDockerAvailable,
  refuseOrWarnAboutMissingDocker,
} from '@conveyor/testing';
import type { StartedPostgres, StartedRedis } from '@conveyor/testing';
import type { Database } from '@conveyor/db';
import { EnrichmentProvider } from '../src/enrichment/enrichment-provider';
import { EnrichmentFailure } from '../src/enrichment/record-work';
import {
  connect,
  enqueueRecord,
  recordEmail,
  seedBatch,
  startDatabase,
  startQueue,
  startWorker,
  truncate,
  until,
} from './worker-harness';
import type { StartedWorker } from './worker-harness';

const dockerUp = isDockerAvailable();
if (!dockerUp) {
  refuseOrWarnAboutMissingDocker('worker enrichment suite');
}
const describeWithDocker = dockerUp ? describe : describe.skip;

/**
 * A provider the test writes the script for, and which counts its own calls.
 *
 * The call count is half the point. Several of the guarantees here are about
 * *not* calling the provider - a record that is already enriched must not be
 * enriched again, because a provider call costs money - and a status in the
 * database cannot tell you whether it was reached once or twice.
 */
class ScriptedProvider extends EnrichmentProvider {
  readonly calls: UploadedRecord[] = [];

  constructor(
    private readonly answer: (
      record: UploadedRecord,
      call: number,
    ) => EnrichmentData,
  ) {
    super();
  }

  async enrich(record: UploadedRecord): Promise<EnrichmentData> {
    await Promise.resolve();
    this.calls.push(record);

    return this.answer(record, this.calls.length);
  }
}

/**
 * A provider that always succeeds, numbering its answers.
 *
 * The call number lands in the stored data, so a test can tell a second
 * provider call apart from a second write of the same answer.
 */
function succeedingProvider(): ScriptedProvider {
  return new ScriptedProvider((_record, call) => ({
    call,
    companyName: 'Example',
  }));
}

describeWithDocker('enriching a record', () => {
  let postgres: StartedPostgres;
  let redis: StartedRedis;
  let prisma: Database;
  let queue: Queue<EnrichmentJob>;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startDatabase(), startQueue()]);
    prisma = await connect(postgres);
    queue = new Queue(ENRICHMENT_QUEUE, {
      connection: { url: redis.url },
      prefix: QUEUE_PREFIX,
    });
  }, 300_000);

  afterAll(async () => {
    await queue?.close();
    await prisma?.$disconnect();
    await postgres?.stop();
    await redis?.stop();
  }, 120_000);

  afterEach(async () => {
    await truncate(prisma);
    await queue.obliterate({ force: true });
  });

  /** Wait for the worker to settle a batch as complete. */
  const untilCompleted = async (
    batchId: string,
    what: string,
  ): Promise<void> => {
    await until(what, async () => {
      const batch = await prisma.batch.findUniqueOrThrow({
        where: { id: batchId },
      });

      return batch.state === 'completed';
    });
  };

  const jobFor = (
    batchId: string,
    recordId: string,
    position = 0,
  ): EnrichmentJob => ({
    batchId,
    batchRecordId: recordId,
    position,
    record: {
      email: recordEmail(position),
      name: undefined,
      companyDomain: undefined,
    },
  });

  describe('the success path', () => {
    it("stores the provider's answer and marks the record enriched", async () => {
      const { batchId, recordIds } = await seedBatch(prisma, 'enrich-ok', 1);
      const provider = new ScriptedProvider(() => ({
        companyName: 'Example Industries',
        employees: 42,
        verified: true,
      }));
      let worker: StartedWorker | undefined;

      try {
        worker = await startWorker({ postgres, redis }, { provider });
        await enqueueRecord(queue, batchId, recordIds[0] ?? '', 0);

        await until('the record to be enriched', async () => {
          const record = await prisma.batchRecord.findUniqueOrThrow({
            where: { id: recordIds[0] ?? '' },
          });

          return record.status === 'enriched';
        });

        // Stored as received, which is the contract: the row is the provider's
        // answer, not a reshaping of it.
        const stored = await prisma.enrichmentResult.findUniqueOrThrow({
          where: { batchRecordId: recordIds[0] ?? '' },
        });
        expect(stored.data).toEqual({
          companyName: 'Example Industries',
          employees: 42,
          verified: true,
        });

        const record = await prisma.batchRecord.findUniqueOrThrow({
          where: { id: recordIds[0] ?? '' },
        });
        expect(record.status).toBe('enriched');
        expect(record.attempts).toBe(1);
        expect(record.lastError).toBeNull();

        // Called once, with the record the job carried.
        expect(provider.calls).toHaveLength(1);
        expect(provider.calls[0]?.email).toBe(recordEmail(0));
      } finally {
        await worker?.stop();
      }
    }, 90_000);

    it('finishes the batch once every record is enriched', async () => {
      const { batchId, recordIds } = await seedBatch(prisma, 'enrich-batch', 3);
      const provider = new ScriptedProvider(() => ({ ok: true }));
      let worker: StartedWorker | undefined;

      try {
        worker = await startWorker({ postgres, redis }, { provider });
        for (const [position, recordId] of recordIds.entries()) {
          await enqueueRecord(queue, batchId, recordId, position);
        }

        await untilCompleted(batchId, 'the batch to complete');

        expect(
          await prisma.batchRecord.count({
            where: { batchId, status: 'enriched' },
          }),
        ).toBe(3);
      } finally {
        await worker?.stop();
      }
    }, 120_000);
  });

  describe('a record the provider will not accept', () => {
    it('fails permanently and carries its diagnosis', async () => {
      const { batchId, recordIds } = await seedBatch(
        prisma,
        'enrich-reject',
        1,
      );
      const provider = new ScriptedProvider(() => {
        throw new EnrichmentFailure(
          'Provider rejected this record with 422',
          false,
        );
      });
      let worker: StartedWorker | undefined;

      try {
        worker = await startWorker({ postgres, redis }, { provider });
        await enqueueRecord(queue, batchId, recordIds[0] ?? '', 0);

        await until('the record to fail', async () => {
          const record = await prisma.batchRecord.findUniqueOrThrow({
            where: { id: recordIds[0] ?? '' },
          });

          return record.status === 'failed';
        });

        // The whole of the diagnosis, in the row: what went wrong, how many
        // attempts it took, and whether this code thought it was worth
        // retrying. That last one is the field that catches the bug where a
        // transient error was classified permanent.
        const record = await prisma.batchRecord.findUniqueOrThrow({
          where: { id: recordIds[0] ?? '' },
        });
        expect(record.lastError).toBe('Provider rejected this record with 422');
        expect(record.lastErrorRetriable).toBe(false);
        expect(record.attempts).toBe(1);

        // And no result row, because there was no result.
        expect(
          await prisma.enrichmentResult.count({
            where: { batchRecordId: recordIds[0] ?? '' },
          }),
        ).toBe(0);

        // One call: a non-retriable failure is not tried again.
        expect(provider.calls).toHaveLength(1);
      } finally {
        await worker?.stop();
      }
    }, 90_000);
  });

  describe('running the same work twice', () => {
    it('leaves one result row when two executions race', async () => {
      const { batchId, recordIds } = await seedBatch(prisma, 'enrich-race', 1);
      const provider = succeedingProvider();
      let worker: StartedWorker | undefined;

      try {
        const started = await startWorker({ postgres, redis }, { provider });
        worker = started;

        // Called directly rather than through the queue, because BullMQ will
        // not hand one job to two workers at once - a job lock is exactly what
        // stops that. The situation this guards against is the one the lock
        // cannot: two executions that both believe they hold the record, after
        // a lost acknowledgement or a stalled-job recovery that overlapped the
        // original. The storage layer is the only thing standing between that
        // and two rows.
        // Eight at once rather than two. A check-then-insert has a window
        // between the check and the insert, and two executions may simply miss
        // each other - a test that only ever ran two would go green against an
        // implementation that is not actually atomic, which is the failure mode
        // this whole test exists to rule out.
        const job = jobFor(batchId, recordIds[0] ?? '');
        const outcomes = await Promise.allSettled(
          Array.from({ length: 8 }, () => started.work.run(job)),
        );

        // Neither execution reports an error to the queue. A rejection here
        // would become a retry of work that already succeeded.
        for (const outcome of outcomes) {
          expect(outcome.status).toBe('fulfilled');
        }

        expect(
          await prisma.enrichmentResult.count({
            where: { batchRecordId: recordIds[0] ?? '' },
          }),
        ).toBe(1);
      } finally {
        await worker?.stop();
      }
    }, 90_000);

    it('changes nothing when a job runs for an already-enriched record', async () => {
      const { batchId, recordIds } = await seedBatch(prisma, 'enrich-again', 1);
      const provider = succeedingProvider();
      let worker: StartedWorker | undefined;

      try {
        worker = await startWorker({ postgres, redis }, { provider });
        await enqueueRecord(queue, batchId, recordIds[0] ?? '', 0);

        await until('the first run to finish', async () => {
          const record = await prisma.batchRecord.findUniqueOrThrow({
            where: { id: recordIds[0] ?? '' },
          });

          return record.status === 'enriched';
        });

        const before = await prisma.enrichmentResult.findUniqueOrThrow({
          where: { batchRecordId: recordIds[0] ?? '' },
        });

        // A second job for the same record, as a replayed fan-out or a manual
        // retry would produce. A different job id, because the point is that
        // the *record* is already done - deduplicating on the job id is a
        // separate layer and the queue has already forgotten this one.
        await queue.add('enrich', jobFor(batchId, recordIds[0] ?? ''), {
          jobId: `${enrichmentJobId(batchId, 0)}_replay`,
          attempts: 1,
        });

        await until(
          'the replayed job to be processed',
          async () => (await queue.getCompletedCount()) >= 2,
        );

        const after = await prisma.enrichmentResult.findUniqueOrThrow({
          where: { batchRecordId: recordIds[0] ?? '' },
        });
        const record = await prisma.batchRecord.findUniqueOrThrow({
          where: { id: recordIds[0] ?? '' },
        });

        // Nothing moved - not the data, not the timestamp, not the status.
        expect(after.data).toEqual(before.data);
        expect(after.updatedAt).toEqual(before.updatedAt);
        expect(record.status).toBe('enriched');

        // And most importantly the provider was not called a second time. That
        // call costs money, and nothing would have been learned from it.
        expect(provider.calls).toHaveLength(1);
      } finally {
        await worker?.stop();
      }
    }, 120_000);
  });

  describe('a batch that finishes with failures', () => {
    it('is terminal with 2 permanent failures among 5000 records', async () => {
      // Seeded at their final statuses rather than run through the queue. The
      // rule being tested is how a batch's state is derived from its records'
      // statuses, and that is a counting question - pushing 5 000 jobs through
      // a worker to reach the same two counts would take minutes and test the
      // queue instead. The end-to-end version of this, at a size where it is
      // affordable, is the three-record test above and the poisoned-record test
      // in the retry suite.
      const batch = await prisma.batch.create({
        data: {
          idempotencyKey: 'enrich-5000',
          payloadHash: 'd'.repeat(64),
          totalRecords: 5_000,
          state: 'processing',
        },
      });

      await prisma.batchRecord.createMany({
        data: Array.from({ length: 5_000 }, (_, position) => ({
          batchId: batch.id,
          position,
          payload: { email: recordEmail(position) },
          status: position < 2 ? ('failed' as const) : ('enriched' as const),
          attempts: position < 2 ? 5 : 1,
          lastError: position < 2 ? 'Provider rejected this record' : null,
          lastErrorRetriable: position < 2 ? false : null,
        })),
      });

      let worker: StartedWorker | undefined;

      try {
        worker = await startWorker({ postgres, redis }, {});

        const settled = await worker.batch.settleIfComplete(batch.id);

        expect(settled).toBe('completed_with_failures');

        const after = await prisma.batch.findUniqueOrThrow({
          where: { id: batch.id },
        });
        expect(after.state).toBe('completed_with_failures');

        // The counts the status surface will report, against a total that was
        // stored at intake rather than counted now.
        expect(
          await prisma.batchRecord.count({
            where: { batchId: batch.id, status: 'enriched' },
          }),
        ).toBe(4_998);
        expect(
          await prisma.batchRecord.count({
            where: { batchId: batch.id, status: 'failed' },
          }),
        ).toBe(2);
        expect(after.totalRecords).toBe(5_000);
      } finally {
        await worker?.stop();
      }
    }, 180_000);

    it('does not settle a batch that still has records outstanding', async () => {
      const { batchId, recordIds } = await seedBatch(
        prisma,
        'enrich-partial',
        3,
      );
      await prisma.batchRecord.update({
        where: { id: recordIds[0] ?? '' },
        data: { status: 'enriched' },
      });

      let worker: StartedWorker | undefined;

      try {
        worker = await startWorker({ postgres, redis }, {});

        // Two records are still pending, so there is nothing to settle. The
        // negative case matters: a rule that settled early would report a batch
        // complete while its records were still being enriched.
        expect(await worker.batch.settleIfComplete(batchId)).toBeUndefined();

        const batch = await prisma.batch.findUniqueOrThrow({
          where: { id: batchId },
        });
        expect(batch.state).toBe('pending');
      } finally {
        await worker?.stop();
      }
    }, 90_000);
  });

  describe('a settlement that does not happen when it should', () => {
    it('finishes a batch stranded by a worker that died before settling', async () => {
      const { batchId, recordIds } = await seedBatch(
        prisma,
        'enrich-stranded',
        2,
      );

      // Exactly what a crash between `markEnriched` and `settleIfComplete`
      // leaves behind: every record terminal, the batch still `processing`.
      // Nothing in this system settles a batch except a record finishing, both
      // records here have already finished, and there is no sweeper - so the
      // only thing that can repair this batch is a job arriving for a record
      // that is already enriched.
      await prisma.batchRecord.updateMany({
        where: { batchId },
        data: { status: 'enriched' },
      });
      await prisma.batch.update({
        where: { id: batchId },
        data: { state: 'processing' },
      });

      const provider = succeedingProvider();
      let worker: StartedWorker | undefined;

      try {
        worker = await startWorker({ postgres, redis }, { provider });
        await enqueueRecord(queue, batchId, recordIds[1] ?? '', 1, {
          attempts: 1,
        });

        await untilCompleted(batchId, 'the stranded batch to be settled');

        // Repaired without redoing anything. The record was already enriched,
        // so the provider must not have been called and no result row may have
        // been written - the batch's state was the only thing missing.
        expect(provider.calls).toHaveLength(0);
        expect(
          await prisma.enrichmentResult.count({
            where: { batchRecordId: { in: recordIds } },
          }),
        ).toBe(0);
      } finally {
        await worker?.stop();
      }
    }, 120_000);

    it('leaves an enriched record enriched when settling its batch fails', async () => {
      const { batchId, recordIds } = await seedBatch(
        prisma,
        'enrich-settle-fails',
        1,
      );
      const provider = succeedingProvider();
      let worker: StartedWorker | undefined;

      try {
        const started = await startWorker({ postgres, redis }, { provider });
        worker = started;

        // A database blip during settlement, after the record itself is safely
        // enriched. Staged on the instance the processor holds rather than on
        // the container, because a fault narrow enough to hit the two counting
        // queries and nothing else is not something a real database can be
        // asked for on cue.
        jest
          .spyOn(started.batch, 'settleIfComplete')
          .mockRejectedValue(new Error('settlement query failed'));

        await enqueueRecord(queue, batchId, recordIds[0] ?? '', 0, {
          attempts: 1,
        });

        await until(
          'the job to fail',
          async () => (await queue.getFailedCount()) >= 1,
        );

        const record = await prisma.batchRecord.findUniqueOrThrow({
          where: { id: recordIds[0] ?? '' },
        });

        // The record did its work and has the row to show for it, so it stays
        // `enriched` and carries no error. Something did go wrong, and the
        // failed job says so - but it went wrong to the batch, and charging it
        // to the record would overwrite a stored result with `failed`.
        expect(record.status).toBe('enriched');
        expect(record.lastError).toBeNull();
        expect(record.lastErrorRetriable).toBeNull();
        expect(
          await prisma.enrichmentResult.count({
            where: { batchRecordId: recordIds[0] ?? '' },
          }),
        ).toBe(1);
        expect(provider.calls).toHaveLength(1);
      } finally {
        jest.restoreAllMocks();
        await worker?.stop();
      }
    }, 120_000);

    it('settles the batch on the next attempt after a settlement failure', async () => {
      const { batchId, recordIds } = await seedBatch(
        prisma,
        'enrich-settle-retry',
        1,
      );
      const provider = succeedingProvider();
      let worker: StartedWorker | undefined;

      try {
        const started = await startWorker({ postgres, redis }, { provider });
        worker = started;

        // Fails once, then calls through. This is why a settlement error is
        // allowed to reach BullMQ instead of being swallowed: the failed job
        // comes back, finds the record already enriched, and settles the batch
        // from there. The two fixes are one mechanism, and this is it.
        const settle = jest
          .spyOn(started.batch, 'settleIfComplete')
          .mockImplementationOnce(() =>
            Promise.reject(new Error('settlement query failed')),
          );

        await enqueueRecord(queue, batchId, recordIds[0] ?? '', 0, {
          attempts: 2,
          backoffMs: 50,
        });

        await untilCompleted(batchId, 'the batch to be settled by the retry');

        expect(settle).toHaveBeenCalledTimes(2);

        // The retry went through the already-enriched branch, so it cost
        // nothing but the two counting queries.
        expect(provider.calls).toHaveLength(1);
      } finally {
        jest.restoreAllMocks();
        await worker?.stop();
      }
    }, 120_000);
  });
});
