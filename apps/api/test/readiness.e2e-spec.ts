import request from 'supertest';
import {
  isDockerAvailable,
  refuseOrWarnAboutMissingDocker,
  until,
} from '@conveyor/testing';
import type { StartedPostgres, StartedRedis } from '@conveyor/testing';
import { startApi, startDatabase, startQueue } from './api-harness';
import type { StartedApi } from './api-harness';
import { tcpGate } from './tcp-gate';
import type { TcpGate } from './tcp-gate';

const dockerUp = isDockerAvailable();
if (!dockerUp) {
  refuseOrWarnAboutMissingDocker('readiness e2e suite');
}
const describeWithDocker = dockerUp ? describe : describe.skip;

describeWithDocker('readiness', () => {
  let postgres: StartedPostgres;
  let redis: StartedRedis;
  let gate: TcpGate;
  let api: StartedApi;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startDatabase(), startQueue()]);

    // The application reaches Redis through a socket this test can shut, so
    // "unreachable, then back" is staged for real rather than mocked.
    gate = await tcpGate(redis.url);
    api = await startApi({ postgres, redis }, { REDIS_URL: gate.url });
  }, 240_000);

  afterAll(async () => {
    await api?.stop();
    await gate?.stop();
    await postgres?.stop();
    await redis?.stop();
  }, 120_000);

  const ready = async (): Promise<request.Response> =>
    await request(api.app.getHttpServer()).get('/health/ready');

  it('is live without checking anything else', async () => {
    const response = await request(api.app.getHttpServer()).get('/health');

    // Liveness deliberately checks nothing: the answer to a failed liveness
    // probe is a restart, and restarting a process does not repair a database.
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
  });

  it('is ready when Postgres and Redis are both reachable', async () => {
    const response = await ready();

    expect(response.status).toBe(200);

    const body = response.body as {
      status: string;
      info: Record<string, { status: string }>;
    };

    expect(body.status).toBe('ok');
    expect(body.info['postgres']?.status).toBe('up');
    expect(body.info['redis']?.status).toBe('up');
    expect(body.info['shutdown']?.status).toBe('up');
  });

  it('fails readiness while Redis is unreachable and recovers when it returns', async () => {
    expect((await ready()).status).toBe(200);

    await gate.close();

    // Polled rather than asserted outright: the client does not learn the
    // connection is gone until it next tries to use it, and the point of the
    // probe's own deadline is that this resolves rather than hanging.
    await until(
      'readiness to fail while Redis is unreachable',
      async () => (await ready()).status === 503,
      30_000,
    );

    const down = await ready();
    const downBody = down.body as {
      status: string;
      error: Record<string, { status: string; message?: string }>;
      info: Record<string, { status: string }>;
    };

    expect(downBody.status).toBe('error');
    expect(downBody.error['redis']?.status).toBe('down');

    // Postgres is untouched, and readiness says so. A probe that collapsed
    // every dependency into one boolean would send whoever is paged looking in
    // the wrong place.
    expect(downBody.info['postgres']?.status).toBe('up');

    await gate.open();

    await until(
      'readiness to recover once Redis is reachable again',
      async () => (await ready()).status === 200,
      60_000,
    );

    expect((await ready()).body).toMatchObject({
      status: 'ok',
      info: { redis: { status: 'up' } },
    });
  }, 120_000);
});
