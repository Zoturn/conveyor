// Separate from any unit config on purpose: these tests need a Docker daemon,
// so they must never run as part of `pnpm test`. A developer with Docker down
// still gets a green unit run, and CI runs this as its own job.
/** @type {import('jest').Config} */
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testMatch: ['<rootDir>/test/**/*.integration.spec.ts'],
  transform: {
    '^.+[.](t|j)s$': ['ts-jest', { tsconfig: 'tsconfig.spec.json' }],
  },
  // Prisma's generated client imports its own files as `./internal/class.js`,
  // the extension ESM requires. TypeScript resolves such a specifier to the
  // `.ts` file next to it; jest's resolver takes it literally and looks for a
  // `.js` that was never emitted. Dropping the extension lets jest find the
  // source, which is what every other import here resolves to as well.
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  testEnvironment: 'node',
  // One worker: each would otherwise start its own Postgres container, turning
  // a 30-second suite into a fight over the Docker daemon.
  maxWorkers: 1,
};
