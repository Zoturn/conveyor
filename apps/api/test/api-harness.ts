import * as path from 'node:path';
import { startPostgres, startRedis } from '@conveyor/testing';
import type { StartedPostgres, StartedRedis } from '@conveyor/testing';
import { Database } from '@conveyor/db';
import type { INestApplication } from '@nestjs/common';
import type { BatchFanOut } from '../src/batches/batch-fanout.service';
import type { ShutdownState } from '../src/health/shutdown-state.service';

/** Where the migrations live, so `migrate deploy` runs this repo's own SQL. */
const DB_PACKAGE = path.resolve(__dirname, '..', '..', '..', 'packages', 'db');

export interface StartedApi {
  app: INestApplication;

  /**
   * The running application's own fan-out service.
   *
   * Handed back rather than fetched by the test, because `app.get()` takes the
   * class object as its token and this file loads the application through a
   * reset module registry. A `BatchFanOut` imported at the top of a spec would
   * be a different class object from the one the container registered, and the
   * lookup would fail for a reason that reads like a missing provider. The
   * value is resolved here, inside the same registry. Same trap as `AppModule`
   * and `Test` below.
   */
  fanOut: BatchFanOut;

  /** The draining flag, for the same registry reason as `fanOut`. */
  shutdown: ShutdownState;

  stop: () => Promise<void>;
}

/**
 * The real dependencies the application needs to boot.
 *
 * Both are passed in rather than started here, because a container takes tens
 * of seconds and a suite that boots three applications wants one of each, not
 * three. Named rather than positional: `startApi(postgres, redis, env)` invites
 * exactly the mix-up that costs an afternoon.
 */
export interface ApiDependencies {
  postgres: StartedPostgres;
  redis: StartedRedis;
}

/**
 * One Postgres for the whole file. Starting a container per suite would turn a
 * minute into five for no extra coverage.
 */
export async function startDatabase(): Promise<StartedPostgres> {
  return await startPostgres({ migrationsFrom: DB_PACKAGE });
}

/**
 * A throwaway Redis for the queue. Renamed on the way through, because what a
 * suite needs is "a queue"; that it is Redis underneath is this package's
 * business. `startDatabase` is a real function because it also applies the
 * migrations - this one would add nothing.
 */
export { startRedis as startQueue };

/** A client of our own for reading back what the endpoint stored. */
export async function connect(postgres: StartedPostgres): Promise<Database> {
  const prisma = new Database({ connectionString: postgres.connectionString });
  await prisma.$connect();

  return prisma;
}

/** Nothing from one test may reach the next. */
export async function truncate(prisma: Database): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "enrichment_results", "batch_records", "batches" CASCADE',
  );
}

/**
 * Boot the real application against a real database.
 *
 * The environment is set *before* the module is loaded, and the module is
 * loaded through `require` inside this function rather than imported at the top
 * of the file, because `ConfigModule.forRoot({ validate })` runs its validation
 * while the module is being defined - at import time, not at `compile()`. A
 * top-level import would freeze whatever the environment held when jest first
 * read the file.
 *
 * `jest.resetModules()` is what lets one test file boot two apps with different
 * limits. It also means `AppModule` and `Test` have to come from the same reset
 * registry: Nest's injection token is the class object itself, so a `Test`
 * loaded before the reset would hand the app a `ConfigService` class that the
 * post-reset module graph has never heard of.
 */
export async function startApi(
  deps: ApiDependencies,
  env: Record<string, string> = {},
): Promise<StartedApi> {
  process.env['DATABASE_URL'] = deps.postgres.connectionString;
  process.env['REDIS_URL'] = deps.redis.url;
  for (const [key, value] of Object.entries(env)) {
    process.env[key] = value;
  }

  jest.resetModules();
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { AppModule } =
    require('../src/app.module') as typeof import('../src/app.module');
  const { configureApp } =
    require('../src/configure-app') as typeof import('../src/configure-app');
  const { Test } =
    require('@nestjs/testing') as typeof import('@nestjs/testing');
  const { BatchFanOut } =
    require('../src/batches/batch-fanout.service') as typeof import('../src/batches/batch-fanout.service');
  const { ShutdownState: ShutdownToken } =
    require('../src/health/shutdown-state.service') as typeof import('../src/health/shutdown-state.service');
  /* eslint-enable @typescript-eslint/no-require-imports */

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();

  return {
    app,
    fanOut: app.get(BatchFanOut),
    shutdown: app.get(ShutdownToken),
    stop: async (): Promise<void> => {
      await app.close();
      for (const key of Object.keys(env)) {
        delete process.env[key];
      }
    },
  };
}

/**
 * A CSV body with the header every suite here uses.
 *
 * Shared because two spec files had written the same header string, and a
 * header that drifts between them would make one of them test a column set the
 * endpoint no longer accepts.
 */
export function csv(rows: readonly string[]): string {
  return ['email,name,companyDomain', ...rows].join('\n');
}

/**
 * `count` valid CSV rows, each with a distinct email.
 *
 * Shared because every suite that needs a batch of a given size wants exactly
 * this and nothing more. The email is derived from the position so a failure
 * names the row it is about.
 */
export function rowsFor(count: number): string[] {
  return Array.from(
    { length: count },
    (_unused, index) =>
      `row${String(index)}@example.test,Name ${String(index)},x.test`,
  );
}
