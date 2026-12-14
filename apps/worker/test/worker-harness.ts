import * as path from 'node:path';
import type { Queue } from 'bullmq';
import {
  ENRICHMENT_JOB_NAME,
  enrichmentJobId,
} from '@conveyor/contracts';
import type { EnrichmentJob } from '@conveyor/contracts';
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
  predicate: () => boolean | Promise<boolean>,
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

/** A batch and its records, as the intake endpoint would have left them. */
export async function seedBatch(
  prisma: Database,
  key: string,
  count: number,
): Promise<{ batchId: string; recordIds: string[] }> {
  const batch = await prisma.batch.create({
    data: {
      idempotencyKey: key,
      payloadHash: 'b'.repeat(64),
      totalRecords: count,
      records: {
        create: Array.from({ length: count }, (_, position) => ({
          position,
          payload: { email: recordEmail(position) },
        })),
      },
    },
    include: { records: { orderBy: { position: 'asc' } } },
  });

  return {
    batchId: batch.id,
    recordIds: batch.records.map((record) => record.id),
  };
}

/** The address a seeded record carries, so a job's payload can match its row. */
export function recordEmail(position: number): string {
  return `row${String(position)}@example.test`;
}

/**
 * Add the job the API would have added for one seeded record.
 *
 * The retry policy is per-job here rather than taken from the queue's defaults,
 * because that is exactly what these suites vary: a test about exhausting
 * attempts and a test about draining want different numbers.
 */
export async function enqueueRecord(
  queue: Queue<EnrichmentJob>,
  batchId: string,
  recordId: string,
  position: number,
  opts: { attempts?: number; backoffMs?: number } = {},
): Promise<void> {
  await queue.add(
    ENRICHMENT_JOB_NAME,
    {
      batchId,
      batchRecordId: recordId,
      position,
      // `name` and `companyDomain` are spelled out as undefined because
      // `UploadedRecord`'s inferred type declares both keys as required with a
      // possibly-undefined value rather than as optional keys - an artefact of
      // the explicit `z.ZodType` annotation on `optionalText` in the contract.
      // Zod treats them as optional, so a payload without the keys parses; only
      // the compiler disagrees, and JSON drops undefined on the way into Redis.
      record: {
        email: recordEmail(position),
        name: undefined,
        companyDomain: undefined,
      },
    },
    {
      jobId: enrichmentJobId(batchId, position),
      attempts: opts.attempts ?? 3,
      backoff: { type: 'exponential', delay: opts.backoffMs ?? 200 },
      removeOnFail: false,
    },
  );
}
