import * as path from 'node:path';
import { startPostgres, startRedis } from '@conveyor/testing';
import type { StartedPostgres, StartedRedis } from '@conveyor/testing';
import { Database } from '@conveyor/db';
import type { INestApplicationContext } from '@nestjs/common';
import type { RecordWork } from '../src/enrichment/record-work';

/** Where the migrations live, so `migrate deploy` runs this repo's own SQL. */
const DB_PACKAGE = path.resolve(__dirname, '..', '..', '..', 'packages', 'db');

export interface WorkerDependencies {
  postgres: StartedPostgres;
  redis: StartedRedis;
}

export interface StartedWorker {
  context: INestApplicationContext;
  stop: () => Promise<void>;
}

export async function startDatabase(): Promise<StartedPostgres> {
  return await startPostgres({ migrationsFrom: DB_PACKAGE });
}

export { startRedis as startQueue };

/** A client of our own, for arranging rows and reading back what happened. */
export async function connect(postgres: StartedPostgres): Promise<Database> {
  const prisma = new Database({ connectionString: postgres.connectionString });
  await prisma.$connect();

  return prisma;
}

export async function truncate(prisma: Database): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "enrichment_results", "batch_records", "batches" CASCADE',
  );
}

/**
 * Boot the real worker, with the per-record work replaced.
 *
 * The override is the point of this harness. Everything the worker does about
 * *the queue* - counting attempts, deciding whether a failure earns another
 * one, failing a record for good - is what these tests are for, and all of it
 * is driven by whether the work succeeds or throws. A test that controls that
 * one function controls every path, with no provider and no network involved.
 *
 * The environment is set before the module is loaded, and the module is loaded
 * through `require` inside this function, because `ConfigModule.forRoot`
 * validates while the module is being defined. `jest.resetModules()` is what
 * lets one file boot several workers with different settings - and it is why
 * `RecordWork` and `Test` are required here too: Nest's injection token is the
 * class object itself, so a `RecordWork` imported at the top of a spec would be
 * a different object from the one this module graph registered, and the
 * override would silently apply to nothing.
 */
export async function startWorker(
  deps: WorkerDependencies,
  options: { work: RecordWork; env?: Record<string, string> },
): Promise<StartedWorker> {
  const env = options.env ?? {};

  process.env['DATABASE_URL'] = deps.postgres.connectionString;
  process.env['REDIS_URL'] = deps.redis.url;
  for (const [key, value] of Object.entries(env)) {
    process.env[key] = value;
  }

  jest.resetModules();
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { AppModule } =
    require('../src/app.module') as typeof import('../src/app.module');
  const { RecordWork: WorkToken } =
    require('../src/enrichment/record-work') as typeof import('../src/enrichment/record-work');
  const { Test } =
    require('@nestjs/testing') as typeof import('@nestjs/testing');
  /* eslint-enable @typescript-eslint/no-require-imports */

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(WorkToken)
    .useValue(options.work)
    .compile();

  // `init` is what runs the lifecycle hooks, and the workers do not exist
  // until it has: @nestjs/bullmq creates them in an `onModuleInit`.
  await moduleRef.init();

  return {
    context: moduleRef,
    stop: async (): Promise<void> => {
      await moduleRef.close();
      for (const key of Object.keys(env)) {
        delete process.env[key];
      }
    },
  };
}

/**
 * Wait for something the worker does in the background.
 *
 * Polling rather than a fixed sleep: a sleep long enough to be reliable on a
 * loaded CI machine makes every test slow, and one short enough to be quick is
 * a flake waiting to happen. The deadline is what fails the test, and the
 * message is what says which condition never came true.
 */
export async function until(
  what: string,
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (await predicate()) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out after ${String(timeoutMs)}ms waiting for: ${what}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
