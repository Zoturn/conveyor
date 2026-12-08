import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Database } from '../src/database';

const run = promisify(execFile);

/** This package's root, so the suite does not depend on where jest was started. */
const packageRoot = path.resolve(__dirname, '..');

/**
 * Where the Prisma CLI's entry point is, read from its own `bin` declaration.
 *
 * Running it as `node <entry>` rather than through a shell: `pnpm exec prisma`
 * would need `shell: true` on Windows to find the `.CMD` shim, and Node now
 * deprecates passing arguments alongside a shell, because they are concatenated
 * rather than escaped. Taking the path from the manifest keeps this off any
 * guess about Prisma's internal layout.
 */
function prismaCli(): string {
  const manifestPath = require.resolve('prisma/package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    bin: Record<string, string>;
  };
  const entry = manifest.bin['prisma'];
  if (entry === undefined) {
    throw new Error(
      `The prisma package at ${manifestPath} declares no prisma bin.`,
    );
  }

  return path.join(path.dirname(manifestPath), entry);
}

/** A throwaway database with this package's migrations already applied. */
export interface Harness {
  prisma: Database;
  /** Deletes every row, so one test's data cannot reach the next. */
  truncate: () => Promise<void>;
  stop: () => Promise<void>;
}

/**
 * Is there a Docker daemon to talk to?
 *
 * Synchronous, because the answer decides whether a `describe` block is
 * declared or skipped, and jest wants that while the file is still loading.
 * Asked before Testcontainers gets a chance to fail, because its own error for
 * a missing daemon buries the one fact the reader needs under a wall of
 * connection detail.
 */
export function isDockerAvailable(): boolean {
  try {
    execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * What to do when Docker is not there.
 *
 * Locally, say so plainly and let the suite skip - a developer without Docker
 * running should still get a green unit run and an obvious reason this suite
 * did nothing. In CI, throw: a suite that silently tests nothing reports the
 * same green as a suite that passed, which makes it worse than a red build.
 */
export function refuseOrWarnAboutMissingDocker(): void {
  const message =
    'Docker is not available, so the Postgres integration suite cannot run.\n' +
    'Start Docker Desktop, or any daemon `docker info` can reach, and try again.';

  if (process.env['CI']) {
    throw new Error(
      `${message}\nFailing because CI is set: skipped does not count as passed.`,
    );
  }

  console.warn(`\n${message}\nSkipping it.\n`);
}

/**
 * Start Postgres in a container, apply the migrations, hand back a client.
 *
 * `migrate deploy` rather than `migrate dev`: deploy applies the committed
 * migration files and nothing else, which is what a deployment runs. `dev`
 * compares the schema against the database and will invent a migration to
 * close a gap - so a schema change nobody generated a migration for would pass
 * here and fail in production. Testing deploy tests the real thing.
 */
export async function startPostgres(): Promise<Harness> {
  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer(
    // The image the compose stack runs, so these tests and local development
    // cannot disagree about what Postgres does.
    'postgres:17-alpine',
  )
    .withDatabase('conveyor_test')
    .withUsername('conveyor')
    .withPassword('conveyor')
    .start();

  const connectionString = container.getConnectionUri();

  await run(process.execPath, [prismaCli(), 'migrate', 'deploy'], {
    cwd: packageRoot,
    // Overriding the variable rather than the config file: prisma7.config.ts
    // reads DATABASE_URL, and dotenv leaves an already-set variable alone, so
    // this points the CLI at the container without touching the repo's .env.
    env: { ...process.env, DATABASE_URL: connectionString },
  });

  // The same class the applications use, so the tests cannot be passing
  // against a differently configured client than production runs.
  const prisma = new Database({ connectionString });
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
      await container.stop();
    },
  };
}
