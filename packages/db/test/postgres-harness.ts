import * as path from 'node:path';
import { startPostgres } from '@conveyor/testing';
import { Database } from '../src/database';

export {
  isDockerAvailable,
  refuseOrWarnAboutMissingDocker,
} from '@conveyor/testing';

/** This package's root, so the suite does not depend on where jest was started. */
const packageRoot = path.resolve(__dirname, '..');

/** A throwaway database with this package's migrations already applied. */
export interface Harness {
  prisma: Database;
  /** Deletes every row, so one test's data cannot reach the next. */
  truncate: () => Promise<void>;
  stop: () => Promise<void>;
}

/**
 * Wrap the shared container harness in the client these tests work with.
 *
 * The container, the Docker check and `migrate deploy` live in
 * `@conveyor/testing`, which knows nothing about Prisma - so this is the part
 * that is actually specific to this package: which client to construct, and
 * what "empty" means for these three tables.
 */
export async function startDatabase(): Promise<Harness> {
  const postgres = await startPostgres({ migrationsFrom: packageRoot });

  // The same class the applications use, so the tests cannot be passing
  // against a differently configured client than production runs.
  const prisma = new Database({
    connectionString: postgres.connectionString,
  });
  await prisma.$connect();

  return {
    prisma,
    truncate: async (): Promise<void> => {
      // One statement, so the foreign keys never see an intermediate state.
      await prisma.$executeRawUnsafe(
        'TRUNCATE TABLE "enrichment_results", "batch_records", "batches" CASCADE',
      );
    },
    stop: async (): Promise<void> => {
      await prisma.$disconnect();
      await postgres.stop();
    },
  };
}
