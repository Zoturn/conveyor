// Separate from the unit config on purpose: these tests need a Docker daemon,
// so they must never run as part of `pnpm test`. A developer with Docker down
// still gets a green unit run, and CI runs this as its own job. The unit config
// ignores the same files from its side, because its `testRegex` would otherwise
// match them.
/** @type {import('jest').Config} */
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testMatch: ['<rootDir>/test/**/*.integration.spec.ts'],
  transform: {
    '^.+[.](t|j)s$': 'ts-jest',
  },
  testEnvironment: 'node',
  // One worker: each would otherwise start its own pair of containers, turning
  // a two-minute suite into a fight over the Docker daemon.
  maxWorkers: 1,
};
