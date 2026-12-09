import * as path from 'node:path';
import { startPostgres } from '@conveyor/testing';
import type { StartedPostgres } from '@conveyor/testing';
import { Database } from '@conveyor/db';
import type { INestApplication } from '@nestjs/common';

/** Where the migrations live, so `migrate deploy` runs this repo's own SQL. */
const DB_PACKAGE = path.resolve(__dirname, '..', '..', '..', 'packages', 'db');

export interface StartedApi {
  app: INestApplication;
  stop: () => Promise<void>;
}

/**
 * One Postgres for the whole file. Starting a container per suite would turn a
 * minute into five for no extra coverage.
 */
export async function startDatabase(): Promise<StartedPostgres> {
  return await startPostgres({ migrationsFrom: DB_PACKAGE });
}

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
  postgres: StartedPostgres,
  env: Record<string, string> = {},
): Promise<StartedApi> {
  process.env['DATABASE_URL'] = postgres.connectionString;
  // Nothing in this group talks to Redis; the schema only insists it is a
  // redis:// URL, and task 5.1 is what makes it real.
  process.env['REDIS_URL'] = 'redis://127.0.0.1:6379';
  for (const [key, value] of Object.entries(env)) {
    process.env[key] = value;
  }

  jest.resetModules();
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { AppModule } = require('../src/app.module') as typeof import('../src/app.module');
  const { configureApp } = require('../src/configure-app') as typeof import('../src/configure-app');
  const { Test } = require('@nestjs/testing') as typeof import('@nestjs/testing');
  /* eslint-enable @typescript-eslint/no-require-imports */

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();

  return {
    app,
    stop: async (): Promise<void> => {
      await app.close();
      for (const key of Object.keys(env)) {
        delete process.env[key];
      }
    },
  };
}
