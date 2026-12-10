import { Queue } from 'bullmq';
import {
  ENRICHMENT_JOB_NAME,
  ENRICHMENT_QUEUE,
  QUEUE_PREFIX,
  enrichmentJobId,
} from '@conveyor/contracts';
import type { EnrichmentJob } from '@conveyor/contracts';
import {
  isDockerAvailable,
  refuseOrWarnAboutMissingDocker,
} from '@conveyor/testing';
import type { StartedPostgres, StartedRedis } from '@conveyor/testing';
import type { Database } from '@conveyor/db';
import { EnrichmentFailure, RecordWork } from '../src/enrichment/record-work';
import {
  connect,
  startDatabase,
  startQueue,
  startWorker,
  truncate,
  until,
} from './worker-harness';
import type { StartedWorker } from './worker-harness';

const dockerUp = isDockerAvailable();
if (!dockerUp) {
  refuseOrWarnAboutMissingDocker('worker retry and dead-letter suite');
}
const describeWithDocker = dockerUp ? describe : describe.skip;

/**
 * A handler the test drives, and a log of when it ran.
 *
 * `runs` is what makes "no further attempt is made" observable: the assertion
 * is on how many times the work was actually called, not on a status that might
 * have been reached some other way.
 */
class ScriptedWork extends RecordWork {
  readonly runs: { at: number; recordId: string }[] = [];

  constructor(
    private readonly outcome: (attempt: number, job: EnrichmentJob) => void,
  ) {
    super();
  }

  async run(job: EnrichmentJob): Promise<void> {
    this.runs.push({ at: Date.now(), recordId: job.batchRecordId });
    await Promise.resolve();
    this.outcome(
      this.runs.filter((run) => run.recordId === job.batchRecordId).length,
      job,
    );
  }
}

describeWithDocker('retry, classification and the dead-letter queue', () => {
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

  /** A batch and its records, as the intake endpoint would have left them. */
  const seedBatch = async (
    key: string,
    count: number,
  ): Promise<{ batchId: string; recordIds: string[] }> => {
    const batch = await prisma.batch.create({
      data: {
        idempotencyKey: key,
        payloadHash: 'b'.repeat(64),
        totalRecords: count,
        records: {
          create: Array.from({ length: count }, (_, position) => ({
            position,
            payload: { email: `row${String(position)}@example.test` },
          })),
        },
      },
      include: { records: { orderBy: { position: 'asc' } } },
    });

    return {
      batchId: batch.id,
      recordIds: batch.records.map((record) => record.id),
    };
  };

  const enqueue = async (
    batchId: string,
    recordId: string,
    position: number,
    opts: { attempts: number; backoffMs: number },
  ): Promise<void> => {
    await queue.add(
      ENRICHMENT_JOB_NAME,
      {
        batchId,
        batchRecordId: recordId,
        position,
        // `name` and `companyDomain` are spelled out as undefined because
        // `UploadedRecord`'s inferred type declares both keys as required with
        // a possibly-undefined value, rather than as optional keys - an
        // artefact of the explicit `z.ZodType` annotation on `optionalText` in
        // the contract. Zod itself treats them as optional, so a payload
        // without the keys parses; only the compiler disagrees. JSON drops
        // undefined on the way into Redis either way.
        record: {
          email: `row${String(position)}@example.test`,
          name: undefined,
          companyDomain: undefined,
        },
      },
      {
        jobId: enrichmentJobId(batchId, position),
        attempts: opts.attempts,
        backoff: { type: 'exponential', delay: opts.backoffMs },
        removeOnFail: false,
      },
    );
  };

  it('succeeds on the second attempt and reports two attempts', async () => {
    const { batchId, recordIds } = await seedBatch('retry-ok', 1);
    const work = new ScriptedWork((attempt) => {
      if (attempt === 1) {
        throw new EnrichmentFailure('provider timed out', true);
      }
    });
    let worker: StartedWorker | undefined;

    try {
      worker = await startWorker({ postgres, redis }, { work });
      await enqueue(batchId, recordIds[0] ?? '', 0, {
        attempts: 3,
        backoffMs: 200,
      });

      await until('the record to be enriched', async () => {
        const record = await prisma.batchRecord.findUniqueOrThrow({
          where: { id: recordIds[0] ?? '' },
        });

        return record.status === 'enriched';
      });

      const record = await prisma.batchRecord.findUniqueOrThrow({
        where: { id: recordIds[0] ?? '' },
      });
      expect(record.attempts).toBe(2);
      expect(work.runs).toHaveLength(2);
      // The failure that was survived is still on the record, which is what
      // lets someone see a record took two tries rather than guessing.
      expect(record.lastError).toBe('provider timed out');
      expect(record.lastErrorRetriable).toBe(true);
    } finally {
      await worker?.stop();
    }
  }, 60_000);

  it('waits longer before each successive attempt', async () => {
    const { batchId, recordIds } = await seedBatch('retry-backoff', 1);
    const work = new ScriptedWork(() => {
      throw new EnrichmentFailure('still failing', true);
    });
    let worker: StartedWorker | undefined;

    try {
      worker = await startWorker({ postgres, redis }, { work });
      // A full second of base delay, not a hundred milliseconds. The scheduled
      // delays double - 1s then 2s - but the wall-clock gap also includes the
      // delayed-set polling interval, and at a 100ms base that overhead is
      // larger than the signal: a first measurement of this came back 359ms
      // then 215ms, which would have failed a growth assertion for reasons
      // that had nothing to do with the backoff being wrong.
      await enqueue(batchId, recordIds[0] ?? '', 0, {
        attempts: 3,
        backoffMs: 1_000,
      });

      await until(
        'all three attempts to run',
        async () => Promise.resolve(work.runs.length >= 3),
        30_000,
      );

      const gaps = work.runs
        .slice(1)
        .map((run, index) => run.at - (work.runs[index]?.at ?? 0));

      expect(gaps).toHaveLength(2);
      expect(gaps[1]).toBeGreaterThan(gaps[0] ?? 0);
      // And it is exponential rather than merely increasing: the second wait
      // is about twice the first, not one millisecond more.
      expect(gaps[1] ?? 0).toBeGreaterThan(1_500);
    } finally {
      await worker?.stop();
    }
  }, 90_000);

  it('never retries a failure classified as non-retriable', async () => {
    const { batchId, recordIds } = await seedBatch('retry-never', 1);
    const work = new ScriptedWork(() => {
      throw new EnrichmentFailure('the provider rejected this record', false);
    });
    let worker: StartedWorker | undefined;

    try {
      worker = await startWorker({ postgres, redis }, { work });
      await enqueue(batchId, recordIds[0] ?? '', 0, {
        attempts: 5,
        backoffMs: 200,
      });

      await until('the record to be failed', async () => {
        const record = await prisma.batchRecord.findUniqueOrThrow({
          where: { id: recordIds[0] ?? '' },
        });

        return record.status === 'failed';
      });

      // Five attempts were permitted and one was used. Waiting a little longer
      // here is deliberate: the assertion is that nothing else happens, and
      // that cannot be observed instantly.
      await new Promise((resolve) => setTimeout(resolve, 1_500));

      expect(work.runs).toHaveLength(1);
      const record = await prisma.batchRecord.findUniqueOrThrow({
        where: { id: recordIds[0] ?? '' },
      });
      expect(record.attempts).toBe(1);
      expect(record.status).toBe('failed');
      expect(record.lastErrorRetriable).toBe(false);
    } finally {
      await worker?.stop();
    }
  }, 60_000);

  it('dead-letters an exhausted job with its error and attempt count', async () => {
    const { batchId, recordIds } = await seedBatch('dlq-exhausted', 1);
    const work = new ScriptedWork(() => {
      throw new EnrichmentFailure('provider unavailable', true);
    });
    let worker: StartedWorker | undefined;

    try {
      worker = await startWorker({ postgres, redis }, { work });
      await enqueue(batchId, recordIds[0] ?? '', 0, {
        attempts: 2,
        backoffMs: 200,
      });

      await until(
        'the job to reach the dead-letter queue',
        async () => (await queue.getFailedCount()) === 1,
      );

      // The dead-letter queue is BullMQ's failed set, which the design chose
      // precisely because it already retains the three things a dead-letter
      // record has to carry.
      const [dead] = await queue.getFailed();
      if (dead === undefined) {
        throw new Error('expected a dead-lettered job');
      }

      expect(dead.id).toBe(enrichmentJobId(batchId, 0));
      expect(dead.attemptsMade).toBe(2);
      expect(dead.failedReason).toBe('provider unavailable');
      expect((dead.data as EnrichmentJob).batchRecordId).toBe(recordIds[0]);

      const record = await prisma.batchRecord.findUniqueOrThrow({
        where: { id: recordIds[0] ?? '' },
      });
      expect(record.status).toBe('failed');
      expect(record.attempts).toBe(2);
      expect(record.lastError).toBe('provider unavailable');
    } finally {
      await worker?.stop();
    }
  }, 60_000);

  it('lets the rest of a batch finish around one poisoned record', async () => {
    const { batchId, recordIds } = await seedBatch('dlq-poison', 4);
    const poisoned = recordIds[2];
    const work = new ScriptedWork((_attempt, job) => {
      if (job.batchRecordId === poisoned) {
        throw new EnrichmentFailure('this one will never work', false);
      }
    });
    let worker: StartedWorker | undefined;

    try {
      worker = await startWorker({ postgres, redis }, { work });
      for (const [position, recordId] of recordIds.entries()) {
        await enqueue(batchId, recordId, position, {
          attempts: 2,
          backoffMs: 200,
        });
      }

      // Every record terminal is the property that matters: a poisoned record
      // must not leave its batch permanently mid-flight, which is what would
      // happen if a dead-letter path blocked the queue rather than draining
      // into it.
      await until('every record to reach a terminal status', async () => {
        const pending = await prisma.batchRecord.count({
          where: { batchId, status: { in: ['pending', 'in_flight'] } },
        });

        return pending === 0;
      });

      // The record's status and the job's place in the queue are two separate
      // writes, and the record is marked first - the processor persists the
      // failure before it rethrows, and BullMQ moves the job only once the
      // rethrow reaches it. So "every record is terminal" does not yet mean
      // "the job is dead-lettered", and waiting for the first and asserting
      // the second is a race. It failed exactly that way under load, passing
      // when this suite ran alone.
      await until(
        'the poisoned job to reach the dead-letter queue',
        async () => (await queue.getFailedCount()) === 1,
      );

      const counts = await prisma.batchRecord.groupBy({
        by: ['status'],
        where: { batchId },
        _count: { _all: true },
      });
      const byStatus = Object.fromEntries(
        counts.map((row) => [row.status, row._count._all]),
      );

      expect(byStatus).toEqual({ enriched: 3, failed: 1 });
    } finally {
      await worker?.stop();
    }
  }, 90_000);
});
