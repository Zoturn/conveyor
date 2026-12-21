import request from 'supertest';
import {
  isDockerAvailable,
  refuseOrWarnAboutMissingDocker,
} from '@conveyor/testing';
import type { StartedPostgres, StartedRedis } from '@conveyor/testing';
import type { Database } from '@conveyor/db';
import {
  connect,
  csv,
  rowsFor,
  startApi,
  startDatabase,
  startQueue,
  truncate,
} from './api-harness';
import type { StartedApi } from './api-harness';

const dockerUp = isDockerAvailable();
if (!dockerUp) {
  refuseOrWarnAboutMissingDocker('batch status e2e suite');
}
const describeWithDocker = dockerUp ? describe : describe.skip;

describeWithDocker('batch status surface', () => {
  let postgres: StartedPostgres;
  let redis: StartedRedis;
  let prisma: Database;
  let api: StartedApi;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startDatabase(), startQueue()]);
    prisma = await connect(postgres);
    api = await startApi({ postgres, redis });
  }, 240_000);

  afterAll(async () => {
    await api?.stop();
    await prisma?.$disconnect();
    await postgres?.stop();
    await redis?.stop();
  }, 120_000);

  afterEach(async () => {
    await truncate(prisma);
  });

  /** Uploads `count` records and hands back the new batch's id. */
  const uploadBatch = async (count: number, key: string): Promise<string> => {
    const response = await request(api.app.getHttpServer())
      .post('/v1/batches')
      .set('Idempotency-Key', key)
      .attach('file', Buffer.from(csv(rowsFor(count))), {
        filename: 'records.csv',
        contentType: 'text/csv',
      });

    expect(response.status).toBe(202);

    return (response.body as { id: string }).id;
  };

  /**
   * Moves records into a status, by position.
   *
   * Written straight to the database rather than by running the worker,
   * because what is under test here is the reporting, and a test that had to
   * drive real enrichment to reach a mixed state would be testing the worker
   * again and failing for its reasons.
   */
  const setStatus = async (
    batchId: string,
    status: 'in_flight' | 'enriched' | 'failed',
    positions: readonly number[],
    extra: { lastError?: string; attempts?: number } = {},
  ): Promise<void> => {
    await prisma.batchRecord.updateMany({
      where: { batchId, position: { in: [...positions] } },
      data: { status, ...extra },
    });
  };

  describe('GET /v1/batches/:id', () => {
    it('reports counts that sum to the total mid-run', async () => {
      const batchId = await uploadBatch(10, 'counts-mid-run');

      // A genuinely mixed state: some done, some failed, some in flight, and
      // the rest still pending. The sum is only interesting when all four
      // buckets are non-zero - with everything in one status it would hold for
      // a count query that ignored the status column entirely.
      await setStatus(batchId, 'enriched', [0, 1, 2, 3]);
      await setStatus(batchId, 'failed', [4], {
        lastError: 'provider said no',
      });
      await setStatus(batchId, 'in_flight', [5, 6]);

      const response = await request(api.app.getHttpServer()).get(
        `/v1/batches/${batchId}`,
      );

      expect(response.status).toBe(200);

      const body = response.body as {
        id: string;
        totalRecords: number;
        counts: Record<string, number>;
      };

      expect(body.id).toBe(batchId);
      expect(body.totalRecords).toBe(10);
      expect(body.counts).toEqual({
        pending: 3,
        inFlight: 2,
        enriched: 4,
        failed: 1,
      });

      const summed = Object.values(body.counts).reduce(
        (total, count) => total + count,
        0,
      );
      expect(summed).toBe(body.totalRecords);
    });

    it('reports every status, including the ones with no records', async () => {
      const batchId = await uploadBatch(2, 'zero-filled-counts');

      const response = await request(api.app.getHttpServer()).get(
        `/v1/batches/${batchId}`,
      );

      // A client should not have to tell "absent" from "none": a status with
      // nothing in it reports 0 rather than being left out of the object.
      expect(response.body).toMatchObject({
        counts: { pending: 2, inFlight: 0, enriched: 0, failed: 0 },
      });
    });

    it('reports the state moving pending to processing to completed', async () => {
      const batchId = await uploadBatch(2, 'state-progression');

      const stateNow = async (): Promise<string> => {
        const response = await request(api.app.getHttpServer()).get(
          `/v1/batches/${batchId}`,
        );

        return (response.body as { state: string }).state;
      };

      expect(await stateNow()).toBe('pending');

      // The worker owns these transitions; they are made here directly so the
      // endpoint is tested against each one without a queue in the path.
      await prisma.batch.update({
        where: { id: batchId },
        data: { state: 'processing' },
      });
      expect(await stateNow()).toBe('processing');

      await prisma.batch.update({
        where: { id: batchId },
        data: { state: 'completed' },
      });
      expect(await stateNow()).toBe('completed');
    });

    it('answers 404 for an unknown id', async () => {
      const response = await request(api.app.getHttpServer()).get(
        '/v1/batches/3f2504e0-4f89-41d3-9a0c-0305e82c3301',
      );

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ code: 'batch_not_found' });
    });

    it('answers 404 for an id that is not a uuid at all', async () => {
      // The same answer as an unknown id, deliberately: splitting them would
      // tell an unauthenticated caller what this service's ids look like.
      const response = await request(api.app.getHttpServer()).get(
        '/v1/batches/not-a-uuid',
      );

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ code: 'batch_not_found' });
    });
  });

  describe('GET /v1/batches/:id/jobs', () => {
    it('returns only the failed records when filtered to failed', async () => {
      const batchId = await uploadBatch(6, 'failed-filter');

      await setStatus(batchId, 'failed', [1, 4], {
        lastError: 'provider rejected the record',
        attempts: 5,
      });
      await setStatus(batchId, 'enriched', [0, 2]);

      const response = await request(api.app.getHttpServer())
        .get(`/v1/batches/${batchId}/jobs`)
        .query({ status: 'failed' });

      expect(response.status).toBe(200);

      const { items } = response.body as {
        items: {
          position: number;
          status: string;
          attempts: number;
          lastError: string | null;
        }[];
      };

      expect(items).toHaveLength(2);
      expect(items.map((item) => item.position)).toEqual([1, 4]);
      for (const item of items) {
        expect(item.status).toBe('failed');
        expect(item.attempts).toBe(5);
        expect(item.lastError).toBe('provider rejected the record');
      }
    });

    it('pages through a batch without repeating or dropping a record', async () => {
      const batchId = await uploadBatch(25, 'paged-listing');

      const seen: number[] = [];
      let cursor: string | null = null;
      let pages = 0;

      do {
        const response: request.Response = await request(
          api.app.getHttpServer(),
        )
          .get(`/v1/batches/${batchId}/jobs`)
          .query({ limit: 10, ...(cursor === null ? {} : { after: cursor }) });

        expect(response.status).toBe(200);

        const page = response.body as {
          items: { position: number }[];
          nextCursor: string | null;
        };

        seen.push(...page.items.map((item) => item.position));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 10);

      // Three pages of 10, 10 and 5, and the last one says there is no more.
      expect(pages).toBe(3);
      expect(cursor).toBeNull();

      // Every record exactly once, in order. This is the assertion that would
      // catch an off-by-one at a page boundary, which a length check would not.
      expect(seen).toEqual(Array.from({ length: 25 }, (_unused, i) => i));
    });

    it('answers 400 naming the permitted values on a bad filter', async () => {
      const batchId = await uploadBatch(1, 'bad-filter');

      const response = await request(api.app.getHttpServer())
        .get(`/v1/batches/${batchId}/jobs`)
        .query({ status: 'in-flight' });

      expect(response.status).toBe(400);

      const body = response.body as { code: string; message: string };
      expect(body.code).toBe('invalid_query');

      // The permitted set, named in full. A client given only "invalid" has to
      // guess at a closed set the server already knows.
      for (const permitted of ['pending', 'in_flight', 'enriched', 'failed']) {
        expect(body.message).toContain(permitted);
      }
    });

    it('refuses a limit outside the permitted range', async () => {
      const batchId = await uploadBatch(1, 'bad-limit');

      const response = await request(api.app.getHttpServer())
        .get(`/v1/batches/${batchId}/jobs`)
        .query({ limit: 500 });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'invalid_query' });
    });

    it('answers 404 rather than an empty page for an unknown batch', async () => {
      // "No such batch" and "that batch has no failed records" are different
      // answers, and a client acting on the second when the first is true
      // would wait for ever for work that is not coming.
      const response = await request(api.app.getHttpServer())
        .get('/v1/batches/3f2504e0-4f89-41d3-9a0c-0305e82c3301/jobs')
        .query({ status: 'failed' });

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ code: 'batch_not_found' });
    });
  });
});
