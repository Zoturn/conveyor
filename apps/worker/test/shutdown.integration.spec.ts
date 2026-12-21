import { Queue } from 'bullmq';
import {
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
import { RecordWork } from '../src/enrichment/record-work';
import {
  connect,
  startDatabase,
  startQueue,
  enqueueRecord,
  seedBatch,
  startWorker,
  truncate,
  until,
} from './worker-harness';

const dockerUp = isDockerAvailable();
if (!dockerUp) {
  refuseOrWarnAboutMissingDocker('worker shutdown suite');
}
const describeWithDocker = dockerUp ? describe : describe.skip;

/** Work that takes a known amount of time and says when it started. */
class SlowWork extends RecordWork {
  readonly started: string[] = [];
  readonly finished: string[] = [];

  constructor(private readonly durationMs: number) {
    super();
  }

  async run(job: EnrichmentJob): Promise<void> {
    this.started.push(job.batchRecordId);
    await new Promise((resolve) => setTimeout(resolve, this.durationMs));
    this.finished.push(job.batchRecordId);
  }
}

/**
 * Work that never finishes.
 *
 * No timer, deliberately: a pending promise with nothing scheduled behind it
 * holds no handle open, so Jest can still exit while one of these is in flight.
 * That is the whole situation being tested - a job the worker cannot drain.
 */
class StuckWork extends RecordWork {
  readonly started: string[] = [];

  async run(job: EnrichmentJob): Promise<void> {
    this.started.push(job.batchRecordId);

    await new Promise(() => {
      /* never settles */
    });
  }
}

describeWithDocker('a worker that is shutting down', () => {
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

  it('finishes the job it holds and claims no further ones', async () => {
    const { batchId, recordIds } = await seedBatch(prisma, 'drain-finish', 2);
    const work = new SlowWork(600);
    const worker = await startWorker(
      { postgres, redis },
      { work, env: { WORKER_CONCURRENCY: '1', SHUTDOWN_GRACE_MS: '10000' } },
    );

    await enqueueRecord(queue, batchId, recordIds[0] ?? '', 0);
    await enqueueRecord(queue, batchId, recordIds[1] ?? '', 1);

    // Shut down while the first job is mid-flight. Waiting for it to *start*
    // rather than sleeping a fixed time is what makes this test about draining
    // and not about timing.
    await until('the first job to start', () => work.started.length === 1);
    await worker.stop();

    // The held job ran to completion, which is the point: a shutdown that
    // killed it would leave `finished` empty and the record not enriched.
    expect(work.finished).toEqual([recordIds[0]]);
    expect(
      (
        await prisma.batchRecord.findUniqueOrThrow({
          where: { id: recordIds[0] ?? '' },
        })
      ).status,
    ).toBe('enriched');

    // And the second was never claimed. It is still the queue's, so whatever
    // replaces this process picks it up.
    expect(work.started).toHaveLength(1);
    expect(
      (
        await prisma.batchRecord.findUniqueOrThrow({
          where: { id: recordIds[1] ?? '' },
        })
      ).status,
    ).toBe('pending');
    expect(await queue.getWaitingCount()).toBe(1);
  }, 90_000);

  it('gives up on a job it cannot drain instead of waiting for ever', async () => {
    const { batchId, recordIds } = await seedBatch(prisma, 'drain-timeout', 1);
    const work = new StuckWork();
    const worker = await startWorker(
      { postgres, redis },
      { work, env: { WORKER_CONCURRENCY: '1', SHUTDOWN_GRACE_MS: '700' } },
    );

    await enqueueRecord(queue, batchId, recordIds[0] ?? '', 0);
    await until('the job to start', () => work.started.length === 1);

    const startedAt = Date.now();
    await worker.stop();
    const elapsed = Date.now() - startedAt;

    // Bounded by the grace period in both directions: long enough to have
    // actually waited, short enough to prove it did not wait for the job. The
    // unbounded version of this - `worker.close()` with no timer - never
    // returns here, and the pod is killed mid-write instead.
    expect(elapsed).toBeGreaterThanOrEqual(700);
    expect(elapsed).toBeLessThan(15_000);

    // Nothing was lost. The job is still in the queue, holding a lock that is
    // no longer being renewed.
    const job = await queue.getJob(enrichmentJobId(batchId, 0));
    expect(job).toBeDefined();
    expect(await queue.getFailedCount()).toBe(0);
  }, 90_000);

  it('lets another worker pick up the job it could not finish', async () => {
    const { batchId, recordIds } = await seedBatch(prisma, 'drain-handover', 1);
    const stuck = new StuckWork();
    const first = await startWorker(
      { postgres, redis },
      {
        work: stuck,
        env: { WORKER_CONCURRENCY: '1', SHUTDOWN_GRACE_MS: '500' },
      },
    );

    await enqueueRecord(queue, batchId, recordIds[0] ?? '', 0);
    await until('the job to start', () => stuck.started.length === 1);
    await first.stop();

    // The handover is not instant and is not meant to be. The abandoned job
    // keeps its lock until the TTL expires - BullMQ's default `lockDuration` is
    // 30s and a forced close only stops renewing it, it does not delete it -
    // and the replacement worker's stalled-job check then moves it back to the
    // wait list. So this waits on the order of half a minute, which is the real
    // behaviour rather than a slow test: shortening it would mean configuring
    // the lock down purely to make a test quicker.
    const resumed = new SlowWork(0);
    const second = await startWorker(
      { postgres, redis },
      { work: resumed, env: { WORKER_CONCURRENCY: '1' } },
    );

    try {
      await until(
        'the second worker to finish the abandoned job',
        async () => {
          const record = await prisma.batchRecord.findUniqueOrThrow({
            where: { id: recordIds[0] ?? '' },
          });

          return record.status === 'enriched';
        },
        120_000,
      );

      const record = await prisma.batchRecord.findUniqueOrThrow({
        where: { id: recordIds[0] ?? '' },
      });

      // A *different* worker finished it. This is the assertion the scenario is
      // actually about - the status alone could not tell the two workers apart.
      expect(resumed.finished).toEqual([recordIds[0]]);
      expect(record.status).toBe('enriched');

      // And the attempt count is still 1, not 2. A stalled recovery is not a
      // failed attempt: BullMQ's own script increments a separate stalled
      // counter (`stc`) and leaves `attemptsMade` alone, so a worker dying does
      // not spend any of the record's retry budget. That is the behaviour you
      // want - a pod being rescheduled should not push a record closer to being
      // dead-lettered - and it is the opposite of what a reasonable person
      // would guess, which is why it is pinned here.
      expect(record.attempts).toBe(1);

      // The work ran twice and left one row in one state. That is what makes
      // at-least-once survivable rather than merely tolerated.
      expect(await prisma.batchRecord.count({ where: { batchId } })).toBe(1);
    } finally {
      await second.stop();
    }
  }, 240_000);
});
