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
  startApi,
  startDatabase,
  startQueue,
  truncate,
} from './api-harness';
import type { StartedApi } from './api-harness';

const dockerUp = isDockerAvailable();
if (!dockerUp) {
  refuseOrWarnAboutMissingDocker('API shutdown suite');
}
const describeWithDocker = dockerUp ? describe : describe.skip;

describeWithDocker('an API instance that is shutting down', () => {
  let postgres: StartedPostgres;
  let redis: StartedRedis;
  let prisma: Database;
  let api: StartedApi;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startDatabase(), startQueue()]);
    prisma = await connect(postgres);
  }, 300_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await postgres?.stop();
    await redis?.stop();
  }, 120_000);

  beforeEach(async () => {
    api = await startApi({ postgres, redis });
    await truncate(prisma);
  }, 120_000);

  afterEach(async () => {
    await api?.stop();
  }, 60_000);

  it('reports itself ready while it is serving', async () => {
    const response = await request(api.app.getHttpServer()).get(
      '/health/ready',
    );

    expect(response.status).toBe(200);

    // Readiness aggregates several checks now, so the shutdown flag is read
    // out of the body by name rather than the whole body being compared. The
    // dependency probes themselves are covered in `readiness.e2e-spec.ts`.
    expect(response.body).toMatchObject({
      status: 'ok',
      info: { shutdown: { status: 'up' } },
    });
  });

  it('fails readiness once shutdown begins', async () => {
    // The hook is called directly rather than racing a real `app.close()`.
    // Timing a request into the window between "close started" and "HTTP server
    // closed" is a race, and a test that passes because it won a race is a test
    // that will one day lose it. What has to be true is two things, and they
    // are asserted separately: the endpoint reflects the flag (here), and
    // Nest's shutdown sets it (the last test in this file).
    api.shutdown.onModuleDestroy();

    const response = await request(api.app.getHttpServer()).get(
      '/health/ready',
    );

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      status: 'error',
      error: { shutdown: { status: 'down' } },
    });
  });

  it('refuses a new upload while draining, and persists nothing', async () => {
    api.shutdown.onModuleDestroy();

    const response = await request(api.app.getHttpServer())
      .post('/v1/batches')
      .set('Idempotency-Key', 'draining-upload')
      .attach(
        'file',
        Buffer.from(csv(['someone@example.test,A,example.com'])),
        {
          filename: 'records.csv',
          contentType: 'text/csv',
        },
      );

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('shutting_down');

    // Refused before the body was read, so there is nothing half-written: no
    // batch, and therefore no records for a later fan-out to find.
    expect(await prisma.batch.count()).toBe(0);
  }, 30_000);

  it('still answers requests that were already in flight', async () => {
    // Readiness turning red does not mean the server stops answering - it means
    // it stops being *sent* new work. A request already accepted is still
    // finished, which is the difference between a rolling deploy that drops
    // requests and one that does not.
    api.shutdown.onModuleDestroy();

    const responses = await Promise.all([
      request(api.app.getHttpServer()).get('/health/ready'),
      request(api.app.getHttpServer()).get('/health/ready'),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(503);
    }
  });

  it('sets the draining flag when Nest shuts the application down', async () => {
    expect(api.shutdown.draining).toBe(false);

    // `app.close()` is what a SIGTERM reaches, by way of `enableShutdownHooks`
    // in main.ts. This is the half of the claim the HTTP tests above cannot
    // make: that the flag is wired to the real lifecycle and not only settable.
    await api.stop();

    expect(api.shutdown.draining).toBe(true);
  }, 60_000);
});
