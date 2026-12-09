// The end-to-end suite: the real application, over HTTP, against a real
// Postgres in a container.
//
// Separate from the unit config because it needs a Docker daemon, so it must
// never run as part of `pnpm test`. The unit config's `testRegex` requires a
// literal `.spec.ts`, which `*.e2e-spec.ts` does not match, so the two suites
// cannot pick up each other's files.
/** @type {import('jest').Config} */
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testRegex: '[.]e2e-spec[.]ts$',
  transform: {
    '^.+[.](t|j)s$': 'ts-jest',
  },
  // No moduleNameMapper for Prisma's `.js` specifiers here, unlike
  // packages/db's integration config: that suite imports the client's
  // TypeScript source, where the specifier points at a file that was never
  // emitted. This one imports the built `@conveyor/db`, where those `.js`
  // files genuinely exist.
  testEnvironment: 'node',
  // One worker: each would otherwise start its own Postgres container and they
  // would fight over the Docker daemon rather than run in parallel.
  maxWorkers: 1,
};
