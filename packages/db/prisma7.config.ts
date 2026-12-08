import { config as loadEnvFile } from 'dotenv';
import { defineConfig } from 'prisma/config';

// Prisma 7 reads no .env file of its own, and the datasource block no longer
// carries a `url`. Both now come from here.
//
// The path is relative to the working directory, and every Prisma command in
// this repository runs through `pnpm -F @conveyor/db`, which puts the working
// directory at this package. So this resolves to the single .env at the
// repository root - the same file the API and worker read, rather than a second
// copy of DATABASE_URL that can drift from it.
//
// dotenv does not overwrite a variable that is already set, so a container, CI
// or a one-off `DATABASE_URL=... pnpm db:migrate` still wins over the file.
loadEnvFile({ path: '../../.env', quiet: true });

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: process.env['DATABASE_URL'],

    // Only the Prisma CLI reads this, and only for two things: replaying the
    // migrations directory to compare it against the schema, and the same
    // replay `migrate dev` does before writing a new migration. `migrate dev`
    // provisions a temporary one itself when this is unset, so it is optional
    // for a developer - but `migrate diff --from-migrations`, the drift check,
    // refuses to run without it. No application reads it, which is why it is
    // absent from the environment schema in @conveyor/contracts.
    shadowDatabaseUrl: process.env['SHADOW_DATABASE_URL'],
  },
});
