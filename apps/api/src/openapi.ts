// First, and for its side effect: it must run before AppModule is defined.
import './openapi-env';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { buildOpenApiDocument } from './openapi-document';

/**
 * Write `openapi.json` without starting anything.
 *
 * Two things make this safe to run in a build, where there is no database and
 * no Redis:
 *
 * - `preview: true` tells Nest to map the module graph and instantiate no
 *   providers, so `PrismaService.onModuleInit` never runs and nothing dials
 *   Postgres. The document comes from decorator metadata, which is static.
 * - The environment schema still runs, because `ConfigModule.forRoot` validates
 *   while the module is being defined - so the two variables that have no
 *   default are given obviously-fake values by `./openapi-env`, which has to be
 *   imported before `AppModule` for exactly that reason.
 */
async function generate(): Promise<void> {
  const app = await NestFactory.create(AppModule, {
    preview: true,
    logger: false,
  });
  const document = buildOpenApiDocument(app);
  await app.close();

  const target = path.resolve(__dirname, '..', 'openapi.json');
  writeFileSync(target, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${target}`);
}

// Not `void generate()`: `logger: false` means a failure inside Nest prints
// nothing, and an unhandled rejection on top of that is a build that fails with
// no output at all. Handled here so the reason reaches the build log.
generate().catch((error: unknown) => {
  console.error('Failed to generate openapi.json:', error);
  process.exitCode = 1;
});
