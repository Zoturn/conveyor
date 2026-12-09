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
 *   while the module is being defined. Generating documentation must not
 *   require real infrastructure, so the two variables that have no default are
 *   given obviously-fake values when they are absent. They are never connected
 *   to.
 */
async function generate(): Promise<void> {
  process.env['DATABASE_URL'] ??=
    'postgresql://openapi:openapi@openapi.invalid:5432/openapi';
  process.env['REDIS_URL'] ??= 'redis://openapi.invalid:6379';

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

void generate();
