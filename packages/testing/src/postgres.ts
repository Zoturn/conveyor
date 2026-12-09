import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

const run = promisify(execFile);

/**
 * A throwaway Postgres with one package's migrations applied.
 *
 * Deliberately hands back a connection string rather than a client. This
 * package knows about Docker and Postgres and nothing about Prisma models, so
 * `@conveyor/db` can depend on it without it depending back - a cycle that
 * would otherwise show up as a cycle in turbo's build graph.
 */
export interface StartedPostgres {
  connectionString: string;
  stop: () => Promise<void>;
}

export interface StartPostgresOptions {
  /**
   * The package whose `prisma/` directory holds the schema and migrations.
   * Its own `prisma` dependency is the CLI that gets run, so the migrations
   * are applied by the same version that generated them.
   */
  migrationsFrom: string;
}

/**
 * Where the Prisma CLI's entry point is, read from its own `bin` declaration.
 *
 * Running it as `node <entry>` rather than through a shell: `pnpm exec prisma`
 * would need `shell: true` on Windows to find the `.CMD` shim, and Node now
 * deprecates passing arguments alongside a shell, because they are concatenated
 * rather than escaped. Taking the path from the manifest keeps this off any
 * guess about Prisma's internal layout.
 *
 * Resolved from the owning package rather than from here, so this package needs
 * no Prisma dependency of its own and cannot introduce a second version of it.
 */
function prismaCli(from: string): string {
  const manifestPath = require.resolve('prisma/package.json', {
    paths: [from],
  });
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

/**
 * Start Postgres in a container and apply the committed migrations.
 *
 * `migrate deploy` rather than `migrate dev`: deploy applies the migration
 * files and nothing else, which is what a deployment runs. `dev` compares the
 * schema against the database and will invent a migration to close a gap - so a
 * schema change nobody generated a migration for would pass here and fail in
 * production. Testing deploy tests the real thing.
 */
export async function startPostgres(
  options: StartPostgresOptions,
): Promise<StartedPostgres> {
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

  try {
    await run(
      process.execPath,
      [prismaCli(options.migrationsFrom), 'migrate', 'deploy'],
      {
        cwd: options.migrationsFrom,
        // Overriding the variable rather than the config file: prisma7.config.ts
        // reads DATABASE_URL, and dotenv leaves an already-set variable alone,
        // so this points the CLI at the container without touching the repo's
        // .env.
        env: { ...process.env, DATABASE_URL: connectionString },
      },
    );
  } catch (error) {
    // Without this the container outlives a failed migration and the suite
    // reports a migration error while leaking a Postgres until the daemon is
    // restarted.
    await container.stop();
    throw error;
  }

  return {
    connectionString,
    stop: async (): Promise<void> => {
      await container.stop();
    },
  };
}
