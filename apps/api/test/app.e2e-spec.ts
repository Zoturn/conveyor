import request from 'supertest';
import {
  isDockerAvailable,
  refuseOrWarnAboutMissingDocker,
} from '@conveyor/testing';
import type { StartedPostgres, StartedRedis } from '@conveyor/testing';
import { startApi, startDatabase, startQueue } from './api-harness';
import type { StartedApi } from './api-harness';

/**
 * The application has to boot before anything else can be tested through it.
 *
 * This needs a database: `AppModule` validates its environment while it is
 * being defined and `PrismaModule` connects during startup, so there is no
 * version of "boot the app" that does not need a real `DATABASE_URL`. The
 * scaffolded version of this file imported `AppModule` at the top and never
 * ran, because jest sets `NODE_ENV=test`, which makes `ConfigModule` ignore the
 * .env file and leaves the required variables unset.
 */
const dockerUp = isDockerAvailable();
if (!dockerUp) {
  refuseOrWarnAboutMissingDocker('application boot e2e suite');
}
const describeWithPostgres = dockerUp ? describe : describe.skip;

describeWithPostgres('the application', () => {
  let postgres: StartedPostgres;
  let redis: StartedRedis;
  let api: StartedApi;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startDatabase(), startQueue()]);
    api = await startApi({ postgres, redis });
  }, 240_000);

  afterAll(async () => {
    await api?.stop();
    await postgres?.stop();
    await redis?.stop();
  }, 60_000);

  it('serves its root route', async () => {
    await request(api.app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Hello World!');
  });

  it('describes the intake endpoint in its OpenAPI document', async () => {
    const response = await request(api.app.getHttpServer()).get(
      '/docs-json',
    );

    expect(response.status).toBe(200);
    expect(Object.keys(response.body.paths as object)).toContain('/v1/batches');
  });
});
