import request from 'supertest';
import { Queue } from 'bullmq';
import {
  ENRICHMENT_QUEUE,
  QUEUE_PREFIX,
  enrichmentJobId,
} from '@conveyor/contracts';
import {
  isDockerAvailable,
  refuseOrWarnAboutMissingDocker,
} from '@conveyor/testing';
import type { StartedPostgres, StartedRedis } from '@conveyor/testing';
import type { Database } from '@conveyor/db';
import {
  connect,
  csv,
  startApi,
  startDatabase,
  startQueue,
  truncate,
} from './api-harness';
import type { StartedApi } from './api-harness';

const dockerUp = isDockerAvailable();
if (!dockerUp) {
  refuseOrWarnAboutMissingDocker('fan-out e2e suite');
}
const describeWithDocker = dockerUp ? describe : describe.skip;

describeWithDocker('fan-out', () => {
  let postgres: StartedPostgres;
  let redis: StartedRedis;
  let prisma: Database;
  let api: StartedApi;
  let queue: Queue;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startDatabase(), startQueue()]);
    prisma = await connect(postgres);
    api = await startApi({ postgres, redis });

    // A queue of our own, pointed at the same keys, so the assertions read
    // Redis directly rather than through the code under test.
    queue = new Queue(ENRICHMENT_QUEUE, {
      connection: { url: redis.url },
      prefix: QUEUE_PREFIX,
    });
  }, 240_000);

  afterAll(async () => {
    await queue?.close();
    await api?.stop();
    await prisma?.$disconnect();
    await postgres?.stop();
    await redis?.stop();
  }, 120_000);

  afterEach(async () => {
    await truncate(prisma);
    await queue.obliterate({ force: true });
  });

  const upload = (rows: readonly string[], key: string): request.Test =>
    request(api.app.getHttpServer())
      .post('/v1/batches')
      .set('Idempotency-Key', key)
      .attach('file', Buffer.from(csv(rows)), {
        filename: 'records.csv',
        contentType: 'text/csv',
      });

  const rowsFor = (count: number): string[] =>
    Array.from(
      { length: count },
      (_, index) => `row${String(index)}@example.test,Name ${String(index)},x.test`,
    );

  it('enqueues exactly one job per record', async () => {
    const response = await upload(rowsFor(25), 'fanout-1');
    expect(response.status).toBe(202);

    const batchId = response.body.id as string;
    expect(await queue.getWaitingCount()).toBe(25);

    const jobs = await queue.getJobs(['waiting']);
    expect(jobs).toHaveLength(25);

    // Every record, exactly once, and identified by the record it belongs to.
    const positions = jobs
      .map((job) => (job.data as { position: number }).position)
      .sort((a, b) => a - b);
    expect(positions).toEqual(Array.from({ length: 25 }, (_, i) => i));

    const ids = new Set(jobs.map((job) => job.id));
    expect(ids.size).toBe(25);
    expect(ids).toContain(enrichmentJobId(batchId, 0));
    expect(ids).toContain(enrichmentJobId(batchId, 24));
  }, 30_000);

  it('carries the record and its ids in the job payload', async () => {
    const response = await upload(
      ['ada@example.test,Ada Lovelace,maths.test'],
      'fanout-2',
    );
    const batchId = response.body.id as string;

    const record = await prisma.batchRecord.findFirstOrThrow({
      where: { batchId },
    });
    const job = await queue.getJob(enrichmentJobId(batchId, 0));

    expect(job?.data).toEqual({
      batchId,
      batchRecordId: record.id,
      position: 0,
      record: {
        email: 'ada@example.test',
        name: 'Ada Lovelace',
        companyDomain: 'maths.test',
      },
    });
  }, 30_000);

  it('gives each job the configured attempt limit and backoff', async () => {
    const response = await upload(rowsFor(1), 'fanout-opts');
    const batchId = response.body.id as string;

    const job = await queue.getJob(enrichmentJobId(batchId, 0));

    // The retry policy is configured on the queue, not at the call site, so
    // this is what proves the environment actually reaches a job. The worker
    // reads these from the job rather than restating them, so if this is wrong
    // every retry in the system is wrong.
    expect(job?.opts.attempts).toBe(5);
    expect(job?.opts.backoff).toEqual({ type: 'exponential', delay: 1_000 });
  }, 30_000);

  it('adds nothing when fan-out runs a second time', async () => {
    const response = await upload(rowsFor(10), 'fanout-3');
    const batchId = response.body.id as string;
    expect(await queue.getWaitingCount()).toBe(10);

    // The property the whole recovery story rests on: the operation is safe to
    // repeat, because each job is named after the work rather than the call.
    const handed = await api.fanOut.fanOut(batchId);

    // All ten records are still pending, so all ten are offered to the queue
    // again - and the queue keeps ten jobs, because an id that already exists
    // is ignored rather than duplicated. That is the no-op, and it happens in
    // Redis rather than in our code.
    expect(handed).toBe(10);
    expect(await queue.getWaitingCount()).toBe(10);
  }, 30_000);

  /**
   * A batch that committed and then lost its process before every job was
   * enqueued. Built directly rather than through HTTP, because the endpoint
   * always finishes its fan-out - the state being tested is one only a crash
   * produces, so it has to be constructed.
   */
  const committedButNotEnqueued = async (
    records: number,
    enqueueUpTo: number,
  ): Promise<string> => {
    const batch = await prisma.batch.create({
      data: {
        idempotencyKey: `crashed-${String(records)}-${String(enqueueUpTo)}`,
        payloadHash: 'a'.repeat(64),
        totalRecords: records,
        records: {
          create: Array.from({ length: records }, (_, position) => ({
            position,
            payload: { email: `row${String(position)}@example.test` },
          })),
        },
      },
      include: { records: true },
    });

    // The jobs the dead process did manage to add.
    const done = batch.records
      .filter((record) => record.position < enqueueUpTo)
      .map((record) => ({
        name: 'enrich',
        data: {
          batchId: batch.id,
          batchRecordId: record.id,
          position: record.position,
          record: record.payload,
        },
        opts: { jobId: enrichmentJobId(batch.id, record.position) },
      }));
    if (done.length > 0) {
      await queue.addBulk(done);
    }

    return batch.id;
  };

  it('queues only the missing jobs after a fan-out that died midway', async () => {
    const batchId = await committedButNotEnqueued(10, 4);
    expect(await queue.getWaitingCount()).toBe(4);

    await api.fanOut.fanOut(batchId);

    // Ten jobs, not fourteen: the four that survived the crash are recognised
    // by their ids and not added again. Note this also proves `addBulk` does
    // not throw on an id that already exists - if it did, recovery would be
    // impossible for any batch that got partway.
    expect(await queue.getWaitingCount()).toBe(10);

    const jobs = await queue.getJobs(['waiting']);
    const positions = jobs
      .map((job) => (job.data as { position: number }).position)
      .sort((a, b) => a - b);
    expect(positions).toEqual(Array.from({ length: 10 }, (_, i) => i));
  }, 30_000);

  it('queues every job when the crash happened before any were enqueued', async () => {
    const batchId = await committedButNotEnqueued(6, 0);
    expect(await queue.getWaitingCount()).toBe(0);

    await api.fanOut.fanOut(batchId);

    expect(await queue.getWaitingCount()).toBe(6);
  }, 30_000);

  describe('the admission gate', () => {
    let gated: StartedApi;

    beforeAll(async () => {
      // A limit of 2 so the queue can be pushed over it with three jobs,
      // rather than the ten thousand the default would need.
      gated = await startApi({ postgres, redis }, { QUEUE_DEPTH_LIMIT: '2' });
    }, 120_000);

    afterAll(async () => {
      await gated?.stop();
    }, 60_000);

    const uploadTo = (api: StartedApi, key: string): request.Test =>
      request(api.app.getHttpServer())
        .post('/v1/batches')
        .set('Idempotency-Key', key)
        .attach('file', Buffer.from(csv(rowsFor(3))), {
          filename: 'records.csv',
          contentType: 'text/csv',
        });

    /** Jobs that are not this test's, just depth for the gate to read. */
    const fillQueue = async (count: number): Promise<void> => {
      await queue.addBulk(
        Array.from({ length: count }, (_, index) => ({
          name: 'enrich',
          data: { filler: index },
          opts: { jobId: `filler_${String(index)}` },
        })),
      );
    };

    it('refuses an upload with 429 and Retry-After when the queue is deep', async () => {
      await fillQueue(3);

      const response = await uploadTo(gated, 'gated-1');

      expect(response.status).toBe(429);
      expect(response.body.code).toBe('queue_at_capacity');
      expect(response.headers['retry-after']).toBe('30');

      // The gate runs before the body is read, so nothing was stored - which
      // is what makes the advice to resend the same file safe.
      await expect(prisma.batch.count()).resolves.toBe(0);
    }, 30_000);

    it('accepts again once the queue has drained, with nothing done to it', async () => {
      await fillQueue(3);
      expect((await uploadTo(gated, 'gated-2')).status).toBe(429);

      // No operator action, no restart: the next reading is simply lower.
      await queue.obliterate({ force: true });

      const response = await uploadTo(gated, 'gated-2');

      expect(response.status).toBe(202);
      await expect(prisma.batch.count()).resolves.toBe(1);
    }, 30_000);

    it('admits an upload while the queue is at the limit but not over it', async () => {
      await fillQueue(2);

      // The check is `waiting > limit`, so exactly at the limit is still
      // admitted. Pinned because an off-by-one here is the difference between
      // a gate that works and one that refuses everything.
      expect((await uploadTo(gated, 'gated-3')).status).toBe(202);
    }, 30_000);
  });

  it('does not re-enqueue a record whose job already finished', async () => {
    const response = await upload(rowsFor(4), 'fanout-4');
    const batchId = response.body.id as string;

    // What a completed job leaves behind: the record is terminal, and the job
    // itself is gone from Redis, so its id is free again. The deterministic id
    // cannot help here - only the status filter can.
    await prisma.batchRecord.updateMany({
      where: { batchId, position: { in: [0, 1] } },
      data: { status: 'enriched' },
    });
    await queue.obliterate({ force: true });

    const added = await api.fanOut.fanOut(batchId);

    expect(added).toBe(2);
    const jobs = await queue.getJobs(['waiting']);
    expect(
      jobs
        .map((job) => (job.data as { position: number }).position)
        .sort((a, b) => a - b),
    ).toEqual([2, 3]);
  }, 30_000);
});
