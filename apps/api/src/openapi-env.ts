/**
 * Placeholder connection strings, for generating `openapi.json` with no
 * infrastructure.
 *
 * A module of its own, imported for its side effect and imported *first*,
 * because `ConfigModule.forRoot` validates the environment while `AppModule` is
 * being defined - which happens when it is imported, before any statement in
 * `openapi.ts` has run. Assigning these inside the generator was too late. It
 * appeared to work only because `envFilePath` includes `../../.env` and a
 * developer's machine has that file; a container build has no `.env`, so
 * generation failed there and, with Nest's logger switched off, failed without
 * printing anything at all.
 *
 * Nothing ever connects to these. The document comes from decorator metadata
 * under `preview: true`, which instantiates no providers.
 */
process.env['DATABASE_URL'] ??=
  'postgresql://openapi:openapi@openapi.invalid:5432/openapi';
process.env['REDIS_URL'] ??= 'redis://openapi.invalid:6379';

export {};
